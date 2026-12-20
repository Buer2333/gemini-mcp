/**
 * Gemini Client - Provides access to Google's Generative AI models
 *
 * This module initializes and manages the connection to Google's Gemini API.
 * Supports Gemini 3 Pro, Flash, image generation (Nano Banana Pro), and video generation (Veo).
 *
 * Key Gemini 3 Features:
 * - Thinking Levels: Control reasoning depth (minimal, low, medium, high)
 * - 4K Image Generation: Up to 4K resolution with Google Search grounding
 * - Multi-turn Image Editing: Conversational image refinement
 */

import { GoogleGenAI, Modality } from '@google/genai'
import { logger } from './utils/logger.js'
import { ensureOutputDir } from './utils/output-dir.js'
import { resolveModel } from './utils/models.js'
import { extractInteractionText, mapInteractionStatus } from './utils/interaction-parse.js'
import * as fs from 'fs'
import * as path from 'path'

/**
 * Thinking levels for Gemini 3 models
 * - minimal: Fastest, minimal reasoning (Flash only)
 * - low: Fast responses, basic reasoning
 * - medium: Balanced reasoning (Flash only)
 * - high: Deep reasoning, best for complex tasks (default)
 */
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high'

/**
 * Options for text generation
 */
export interface GenerateOptions {
  thinkingLevel?: ThinkingLevel
  /** Explicit model id (resolved via resolveModel); overrides the configured Pro/Flash model. */
  model?: string
}

/**
 * All supported aspect ratios for Nano Banana Pro
 */
export type AspectRatio = '1:1' | '2:3' | '3:2' | '3:4' | '4:3' | '4:5' | '5:4' | '9:16' | '16:9' | '21:9'

/**
 * Image sizes for Nano Banana Pro (Gemini 3 Pro Image)
 */
export type ImageSize = '1K' | '2K' | '4K'

// Global clients (exported for use by other modules)
export let genAI: GoogleGenAI
let videoGenAI: GoogleGenAI // Separate client for video generation (may use different API key)
let videoFallbackGenAI: GoogleGenAI | null = null // Fallback client for video when primary hits quota
let proModelName: string
let flashModelName: string
let imageModelName: string
let videoModelName: string

// Output directory for generated files
let outputDir: string

/**
 * Initialize the Gemini client with configured models
 */
export async function initGeminiClient(): Promise<void> {
  const apiKey = process.env.GEMINI_API_KEY

  if (!apiKey) {
    throw new Error('GEMINI_API_KEY environment variable is required')
  }

  try {
    // Initialize the API client
    genAI = new GoogleGenAI({ apiKey })

    // Video generation can use a separate paid API key (GEMINI_VIDEO_API_KEY)
    // Falls back to the main key if not set
    const videoApiKey = process.env.GEMINI_VIDEO_API_KEY || apiKey
    videoGenAI = new GoogleGenAI({ apiKey: videoApiKey })
    if (process.env.GEMINI_VIDEO_API_KEY) {
      logger.info('Using separate API key for video generation')
    }

    // Video fallback key for quota exhaustion (doubles daily video quota)
    const videoFallbackKey = process.env.GEMINI_FALLBACK_API_KEY
    if (videoFallbackKey && videoFallbackKey !== videoApiKey) {
      videoFallbackGenAI = new GoogleGenAI({ apiKey: videoFallbackKey })
      logger.info('Video fallback key configured (will activate on quota exhaustion)')
    }

    // Set up models - Gemini 3 defaults (latest preview)
    proModelName = process.env.GEMINI_PRO_MODEL || 'gemini-3-pro-preview'
    flashModelName = process.env.GEMINI_FLASH_MODEL || 'gemini-3-flash-preview'
    imageModelName = process.env.GEMINI_IMAGE_MODEL || 'gemini-3-pro-image-preview'
    videoModelName = process.env.GEMINI_VIDEO_MODEL || 'veo-3.1-generate-preview'

    // Set up output directory for generated files (platform-appropriate location)
    outputDir = ensureOutputDir()
    logger.info(`Output directory: ${outputDir}`)

    // Use the user's preferred model for init test, fallback to flash (higher free tier limits)
    // This fixes issue #7 - init test was always using pro model causing 429 errors on free tier
    const initModel = process.env.GEMINI_MODEL || flashModelName

    // Test connection with timeout and retry
    let connected = false
    let attempts = 0
    const maxAttempts = 3

    while (!connected && attempts < maxAttempts) {
      try {
        attempts++
        logger.info(`Connecting to Gemini API (attempt ${attempts}/${maxAttempts}) using ${initModel}...`)

        // Set up a timeout for the connection test
        const timeoutPromise = new Promise((_, reject) => {
          setTimeout(() => reject(new Error('Connection timeout')), 10000)
        })

        // Test connection with a model metadata lookup (models.get): it checks the key and
        // the model id without generating anything, so it is not billed. The old
        // generateContent('Test connection') billed ~185 output tokens per server start
        // (thinking included), which added up when another tool spawned this server often.
        const connectionPromise = genAI.models.get({ model: initModel })
        const result = await Promise.race([connectionPromise, timeoutPromise])

        if (!result) {
          throw new Error('Failed to connect to Gemini API: empty response')
        }

        connected = true
        logger.info(`Successfully connected to Gemini API`)
        logger.info(`Pro model: ${proModelName}`)
        logger.info(`Flash model: ${flashModelName}`)
        logger.info(`Image model: ${imageModelName}`)
        logger.info(`Video model: ${videoModelName}`)
        logger.info(`Output directory: ${outputDir}`)
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        logger.warn(`Connection attempt ${attempts} failed: ${errorMessage}`)

        if (attempts >= maxAttempts) {
          throw new Error(`Failed to connect to Gemini API after ${maxAttempts} attempts: ${errorMessage}`)
        }

        // Wait before retry
        await new Promise((resolve) => setTimeout(resolve, 2000))
      }
    }
  } catch (error) {
    logger.error('Failed to initialize Gemini client:', error)
    throw error
  }
}

/**
 * Generate content using the Gemini Pro model
 *
 * @param prompt - The prompt to send to Gemini
 * @param options - Generation options including thinking level
 * @returns The generated text response
 *
 * Gemini 3 Pro supports thinking levels: low, high (default)
 */
export async function generateWithGeminiPro(prompt: string, options: GenerateOptions = {}): Promise<string> {
  try {
    logger.prompt(prompt)

    const { thinkingLevel, model } = options

    // Build config with optional thinking level
    // Note: Gemini 3 Pro only supports 'low' and 'high' thinking levels
    const config: Record<string, unknown> = {}
    if (thinkingLevel && model) {
      // Explicit model override: pass the level through unchanged, the API validates it per model
      config.thinkingConfig = { thinkingLevel }
    } else if (thinkingLevel) {
      // For Pro, only 'low' and 'high' are valid - map 'minimal' and 'medium' appropriately
      const proThinkingLevel = thinkingLevel === 'minimal' || thinkingLevel === 'low' ? 'low' : 'high'
      config.thinkingConfig = { thinkingLevel: proThinkingLevel }
      logger.debug(`Using thinking level: ${proThinkingLevel} (requested: ${thinkingLevel})`)
    }

    const response = await genAI.models.generateContent({
      model: model || proModelName,
      contents: prompt,
      config: Object.keys(config).length > 0 ? config : undefined,
    })

    const responseText = response.text || ''
    logger.response(responseText)
    return responseText
  } catch (error) {
    logger.error('Error generating content with Gemini Pro:', error)
    throw error
  }
}

/**
 * Generate content using the Gemini Flash model
 *
 * @param prompt - The prompt to send to Gemini
 * @param options - Generation options including thinking level
 * @returns The generated text response
 *
 * Gemini 3 Flash supports ALL thinking levels: minimal, low, medium, high (default)
 */
export async function generateWithGeminiFlash(prompt: string, options: GenerateOptions = {}): Promise<string> {
  try {
    logger.prompt(prompt)

    const { thinkingLevel, model } = options

    // Build config with optional thinking level
    // Note: Gemini 3 Flash supports all thinking levels
    const config: Record<string, unknown> = {}
    if (thinkingLevel) {
      config.thinkingConfig = { thinkingLevel }
      logger.debug(`Using thinking level: ${thinkingLevel}`)
    }

    const response = await genAI.models.generateContent({
      model: model || flashModelName,
      contents: prompt,
      config: Object.keys(config).length > 0 ? config : undefined,
    })

    const responseText = response.text || ''
    logger.response(responseText)
    return responseText
  } catch (error) {
    logger.error('Error generating content with Gemini Flash:', error)
    throw error
  }
}

/**
 * Generate content with a structured chat history
 */
export async function generateWithChat(
  messages: { role: 'user' | 'model'; content: string }[],
  useProModel = true
): Promise<string> {
  try {
    const model = useProModel ? proModelName : flashModelName

    // Format messages for the Gemini API
    const formattedContents = messages.map((msg) => ({
      role: msg.role === 'user' ? 'user' : 'model',
      parts: [{ text: msg.content }],
    }))

    logger.debug('Starting chat with messages:', JSON.stringify(messages, null, 2))

    // Handle the conversation based on the last message
    const lastMessage = messages[messages.length - 1]
    if (lastMessage.role === 'user') {
      logger.prompt(lastMessage.content)

      // Generate content with the conversation history
      const response = await genAI.models.generateContent({
        model: model,
        contents: formattedContents,
      })

      const responseText = response.text || ''
      logger.response(responseText)
      return responseText
    } else {
      // If the last message is from the model, we don't need to send anything
      return lastMessage.content
    }
  } catch (error) {
    logger.error('Error generating content with chat:', error)
    throw error
  }
}

/**
 * Image generation result
 */
export interface ImageGenerationResult {
  base64: string
  mimeType: string
  filePath: string
  description?: string
}

/**
 * Options for image generation with Nano Banana Pro
 */
export interface ImageGenerationOptions {
  aspectRatio?: AspectRatio
  imageSize?: ImageSize
  style?: string
  saveToFile?: boolean
  useGoogleSearch?: boolean // Ground generation in real-world info
  thinkingLevel?: ThinkingLevel // Reasoning depth for image generation
  personGeneration?: 'ALLOW_ALL' | 'ALLOW_ADULT' | 'ALLOW_NONE' // Control generation of people
  seed?: number // Seed for reproducible results
}

/**
 * Generate an image using Gemini's Nano Banana Pro model (gemini-3-pro-image-preview)
 *
 * Features:
 * - 4K resolution support (1K, 2K, 4K)
 * - 10 aspect ratios (1:1, 2:3, 3:2, 3:4, 4:3, 4:5, 5:4, 9:16, 16:9, 21:9)
 * - Google Search grounding for real-world accuracy
 * - High-fidelity text rendering
 */
export async function generateImage(
  prompt: string,
  options: ImageGenerationOptions = {}
): Promise<ImageGenerationResult> {
  try {
    const {
      aspectRatio = '1:1',
      imageSize = '2K', // Default to 2K for good balance of quality and speed
      style,
      saveToFile = true,
      useGoogleSearch = false,
      thinkingLevel,
      personGeneration,
      seed,
    } = options

    // Build the full prompt with style if provided
    const fullPrompt = style ? `${prompt}, in ${style} style` : prompt
    logger.prompt(`Image generation: ${fullPrompt}`)
    logger.debug(`Image config: ${aspectRatio}, ${imageSize}, search: ${useGoogleSearch}`)

    // Build the config for Nano Banana Pro
    const config: Record<string, unknown> = {
      responseModalities: [Modality.TEXT, Modality.IMAGE],
      imageConfig: {
        aspectRatio,
        imageSize,
      },
    }

    // Add Google Search grounding if requested
    if (useGoogleSearch) {
      config.tools = [{ googleSearch: {} }]
    }

    // Add thinking config only if the model supports it (image-preview models do NOT support thinking)
    if (!imageModelName.includes('image-preview')) {
      const effectiveThinkingLevel =
        thinkingLevel ?? (process.env.GEMINI_IMAGE_THINKING_LEVEL as ThinkingLevel) ?? 'high'
      config.thinkingConfig = { thinkingLevel: effectiveThinkingLevel }
      logger.debug(`Using thinking level: ${effectiveThinkingLevel}`)
    } else {
      logger.debug('Skipping thinking config — image-preview model does not support it')
    }

    // Add person generation control if specified
    if (personGeneration) {
      ;(config.imageConfig as Record<string, unknown>).personGeneration = personGeneration
    }

    // Add seed for reproducibility if specified
    if (seed !== undefined) {
      config.seed = seed
    }

    let response
    try {
      response = await genAI.models.generateContent({
        model: imageModelName,
        contents: fullPrompt,
        config,
      })
    } catch (primaryError: unknown) {
      // Fallback to paid key on quota exhaustion (429)
      const fallbackKey = process.env.GEMINI_FALLBACK_API_KEY
      const errMsg = primaryError instanceof Error ? primaryError.message : String(primaryError)
      if (fallbackKey && (errMsg.includes('429') || errMsg.includes('RESOURCE_EXHAUSTED'))) {
        logger.info('Primary key quota exhausted, falling back to paid key...')
        const { GoogleGenAI: FallbackGenAI } = await import('@google/genai')
        const fallbackGenAI = new FallbackGenAI({ apiKey: fallbackKey })
        response = await fallbackGenAI.models.generateContent({
          model: imageModelName,
          contents: fullPrompt,
          config,
        })
      } else {
        throw primaryError
      }
    }

    // Extract image from response
    const candidates = response.candidates
    if (!candidates || candidates.length === 0) {
      throw new Error('No candidates in image generation response')
    }

    const parts = candidates[0].content?.parts
    if (!parts) {
      throw new Error('No parts in image generation response')
    }

    let imageData: string | undefined
    let mimeType = 'image/png'
    let description: string | undefined

    for (const part of parts) {
      if (part.inlineData) {
        imageData = part.inlineData.data
        mimeType = part.inlineData.mimeType || 'image/png'
      } else if (part.text) {
        description = part.text
      }
    }

    if (!imageData) {
      throw new Error('No image data in response')
    }

    // Save to file if requested
    let filePath = ''
    if (saveToFile) {
      const timestamp = Date.now()
      const extension = mimeType.split('/')[1] || 'png'
      const filename = `image-${timestamp}.${extension}`
      filePath = path.join(outputDir, filename)

      const buffer = Buffer.from(imageData, 'base64')
      fs.writeFileSync(filePath, buffer)
      logger.info(`Image saved to: ${filePath}`)
    }

    logger.response(`Image generated successfully (${mimeType})`)

    return {
      base64: imageData,
      mimeType,
      filePath,
      description,
    }
  } catch (error) {
    logger.error('Error generating image:', error)
    throw error
  }
}

/**
 * Video generation operation result
 */
export interface VideoGenerationResult {
  operationName: string
  status: 'pending' | 'processing' | 'completed' | 'failed'
  videoUri?: string
  filePath?: string
  error?: string
}

// Store active video operations for polling
const activeVideoOperations = new Map<string, unknown>()
// Track which client was used per operation (for fallback key status polling)
const operationClientMap = new Map<string, GoogleGenAI>()

/**
 * Start video generation using Gemini's Veo model
 * Returns an operation that can be polled for completion
 */
export async function startVideoGeneration(
  prompt: string,
  options: {
    modelOverride?: string
    aspectRatio?: '16:9' | '9:16'
    durationSeconds?: number
    negativePrompt?: string
    referenceImagePaths?: string[]
    generateAudio?: boolean
  } = {}
): Promise<VideoGenerationResult> {
  try {
    const {
      modelOverride,
      aspectRatio = '16:9',
      negativePrompt,
      durationSeconds,
      referenceImagePaths,
      generateAudio,
    } = options
    const modelToUse = modelOverride || videoModelName

    logger.prompt(`Video generation: ${prompt}`)

    const config: Record<string, unknown> = {
      aspectRatio,
    }
    if (negativePrompt) {
      config.negativePrompt = negativePrompt
    }
    if (durationSeconds) {
      config.durationSeconds = durationSeconds
    }
    // Veo 3.1 does have native audio (dialogue included) — it was simply never
    // requestable from here, so every clip came back silent and that silence
    // was written up as a model limitation (2026-08-01, corrected in
    // skills/video-gen/references/veo-guide.md). Left undefined = API default.
    if (generateAudio !== undefined) {
      config.generateAudio = generateAudio
    }

    // Build reference images from local file paths (requires Veo 3.1+ or Veo 2.0 exp)
    if (referenceImagePaths && referenceImagePaths.length > 0) {
      config.referenceImages = referenceImagePaths.map((filePath) => {
        const ext = path.extname(filePath).toLowerCase()
        const mimeType = ext === '.png' ? 'image/png' : 'image/jpeg'
        const imageBytes = fs.readFileSync(filePath).toString('base64')
        return {
          referenceType: 'ASSET',
          image: { imageBytes, mimeType },
        }
      })
      config.resolution = '720p'
      logger.info(`Attached ${referenceImagePaths.length} reference image(s) as ASSET (forced 720p)`)
    }

    logger.info(`Using video model: ${modelToUse}`)

    let operation
    let usedClient = videoGenAI
    try {
      operation = await videoGenAI.models.generateVideos({
        model: modelToUse,
        prompt,
        config,
      })
    } catch (primaryError: unknown) {
      // Fallback to second key on quota exhaustion (doubles daily quota)
      const errMsg = primaryError instanceof Error ? primaryError.message : String(primaryError)
      if (videoFallbackGenAI && (errMsg.includes('429') || errMsg.includes('RESOURCE_EXHAUSTED'))) {
        logger.info('Video primary key quota exhausted, falling back to second key...')
        operation = await videoFallbackGenAI.models.generateVideos({
          model: modelToUse,
          prompt,
          config,
        })
        usedClient = videoFallbackGenAI
      } else {
        throw primaryError
      }
    }

    const operationName = operation.name || `video-${Date.now()}`

    // Store the full operation object and which client was used for later polling
    activeVideoOperations.set(operationName, operation)
    operationClientMap.set(operationName, usedClient)

    logger.info(`Video generation started: ${operationName}${usedClient !== videoGenAI ? ' (fallback key)' : ''}`)

    return {
      operationName,
      status: 'pending',
    }
  } catch (error) {
    logger.error('Error starting video generation:', error)
    throw error
  }
}

/**
 * Check the status of a video generation operation
 */
export async function checkVideoStatus(operationName: string): Promise<VideoGenerationResult> {
  try {
    logger.debug(`Checking video status: ${operationName}`)

    // Get the stored operation object
    const operation = activeVideoOperations.get(operationName)

    if (!operation) {
      return {
        operationName,
        status: 'failed',
        error: 'Operation not found. It may have expired or the server was restarted.',
      }
    }

    // Use the same client that started this operation
    const client = operationClientMap.get(operationName) || videoGenAI
    const usedFallback = operationClientMap.get(operationName) === videoFallbackGenAI

    // Poll for updated status
    const status = await client.operations.getVideosOperation({
      operation: operation as never,
    })

    // Update stored operation
    activeVideoOperations.set(operationName, status)

    if (status.done) {
      // Clean up stored operation and client tracking
      activeVideoOperations.delete(operationName)
      operationClientMap.delete(operationName)

      if (status.error) {
        return {
          operationName,
          status: 'failed',
          error:
            typeof status.error === 'object' ? JSON.stringify(status.error) : String(status.error) || 'Unknown error',
        }
      }

      // Check for safety filter rejection (video blocked but operation marked done)
      const filteredCount = status.response?.raiMediaFilteredCount
      if (filteredCount && (!status.response?.generatedVideos || status.response.generatedVideos.length === 0)) {
        const reasons = status.response?.raiMediaFilteredReasons?.join('; ') || 'Content filtered by safety system'
        return {
          operationName,
          status: 'failed',
          error: `Safety filter blocked ${filteredCount} video(s): ${reasons}`,
        }
      }

      // Video is ready - get the URI
      const videoUri = status.response?.generatedVideos?.[0]?.video?.uri
      let filePath: string | undefined

      if (videoUri) {
        // Download and save the video
        const timestamp = Date.now()
        const filename = `video-${timestamp}.mp4`
        filePath = path.join(outputDir, filename)

        try {
          // Fetch the video with the API key that generated it
          const downloadKey = usedFallback
            ? process.env.GEMINI_FALLBACK_API_KEY ||
              process.env.GEMINI_VIDEO_API_KEY ||
              process.env.GEMINI_API_KEY ||
              ''
            : process.env.GEMINI_VIDEO_API_KEY || process.env.GEMINI_API_KEY || ''
          const response = await fetch(videoUri, {
            headers: {
              'x-goog-api-key': downloadKey,
            },
          })

          if (response.ok) {
            const buffer = Buffer.from(await response.arrayBuffer())
            fs.writeFileSync(filePath, buffer)
            logger.info(`Video saved to: ${filePath}`)
          } else {
            logger.warn(`Failed to download video: ${response.status}`)
            filePath = undefined
          }
        } catch (downloadError) {
          logger.warn('Failed to download video:', downloadError)
          filePath = undefined
        }
      }

      return {
        operationName,
        status: 'completed',
        videoUri,
        filePath,
      }
    }

    return {
      operationName,
      status: 'processing',
    }
  } catch (error) {
    logger.error('Error checking video status:', error)
    throw error
  }
}

/**
 * Get the output directory path
 */
export function getOutputDir(): string {
  return outputDir
}

/**
 * Token count result
 */
export interface TokenCountResult {
  totalTokens: number
  modelName: string
}

/**
 * Count tokens for content using specified model
 */
export async function countTokens(content: string, model: string = 'flash'): Promise<TokenCountResult> {
  const modelName = resolveModel(model, 'flash')

  const result = await genAI.models.countTokens({
    model: modelName,
    contents: content,
  })

  return {
    totalTokens: result.totalTokens || 0,
    modelName,
  }
}

/**
 * Deep Research interaction result
 */
export interface DeepResearchResult {
  id: string
  status: 'pending' | 'processing' | 'completed' | 'failed'
  outputs?: { text?: string }[]
  error?: string
  savedPath?: string // Path to full response JSON file
}

// Deep Research agent。2026-11-21 实测旧版 deep-research-pro-preview-12-2025 已被 Google 停用（404 "has been shut down"）。
// 当前文档版本：deep-research-preview-04-2026（快）/ deep-research-max-preview-04-2026（全面）。
// GEMINI_DEEP_RESEARCH_AGENT 可覆盖；模型选择真源见 ~/claude-workspace/data/_shared/references/ai-generation-routing.md
const DEEP_RESEARCH_AGENT = process.env.GEMINI_DEEP_RESEARCH_AGENT || 'deep-research-preview-04-2026'

/**
 * Start a deep research task
 */
export async function startDeepResearch(prompt: string): Promise<DeepResearchResult> {
  try {
    // The Interactions API is properly typed in @google/genai v1.34.0+
    const interaction = await genAI.interactions.create({
      input: prompt,
      agent: DEEP_RESEARCH_AGENT,
      background: true,
      agent_config: {
        type: 'deep-research',
        thinking_summaries: 'auto',
      },
    })

    return {
      id: interaction.id || `research-${Date.now()}`,
      status: 'pending',
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Deep research not available: ${message}`)
  }
}

/**
 * Check deep research status
 */
export async function checkDeepResearch(researchId: string): Promise<DeepResearchResult> {
  try {
    const interaction = await genAI.interactions.get(researchId)

    const status = interaction.status || 'unknown'

    const mappedStatus = mapInteractionStatus(status)

    if (mappedStatus === 'completed') {
      // Save the FULL raw response to the output directory
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
      const outputPath = path.join(getOutputDir(), `deep-research-${timestamp}.json`)
      const fullResponse = {
        id: researchId,
        status: interaction.status,
        created: interaction.created,
        agent: interaction.agent,
        model: interaction.model,
        steps: interaction.steps,
        rawInteraction: interaction,
      }
      fs.writeFileSync(outputPath, JSON.stringify(fullResponse, null, 2))
      logger.info(`Full deep research response saved to: ${outputPath}`)

      // Extract text for the summary (but full data is saved)
      const textOutputs = extractInteractionText(interaction).map((text) => ({ text }))

      return {
        id: researchId,
        status: 'completed',
        outputs: textOutputs,
        savedPath: outputPath,
      }
    } else if (mappedStatus === 'failed') {
      return {
        id: researchId,
        status: 'failed',
        error: `Research task ended with status: ${status}`,
      }
    }

    return {
      id: researchId,
      status: 'processing',
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to check research status: ${message}`)
  }
}

/**
 * Follow up on completed research
 */
export async function followUpResearch(researchId: string, question: string): Promise<string> {
  try {
    const interaction = await genAI.interactions.create({
      input: question,
      model: proModelName,
      previous_interaction_id: researchId,
    })

    // Extract text from the model_output steps
    const textOutputs = extractInteractionText(interaction)

    if (textOutputs.length > 0) {
      return textOutputs[textOutputs.length - 1]
    }

    return 'No text response received'
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Research follow-up failed: ${message}`)
  }
}
