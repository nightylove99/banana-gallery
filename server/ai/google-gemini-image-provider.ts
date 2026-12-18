import { channel } from 'node:diagnostics_channel'
import { GOOGLE_NANO_BANANA_3_MODEL } from '../../src/lib/image-generation-providers.ts'
import type { GenerationResponseEvidence } from '../../src/types.ts'
import { ImageGenerationResponseError, parseRetryAfter, safeGenerationDetail } from './generation-failure.ts'
import { googleImageRequestContext, isGoogleImagePost, type GoogleImageRequestContext } from './google-request-context.ts'
import type { Blob as GoogleBlob, Candidate, GenerateContentParameters, GenerateContentResponse, Part, SafetyRating } from '@google/genai'

import type {
  GenerateImageProviderInput,
  GeneratedImageBytes,
  ImageGenerationProvider,
} from './image-generation-provider.ts'

export interface AppAI {
  models: {
    generateContent: (request: GenerateContentParameters) => Promise<GenerateContentResponse>
    generateContentStream?: (request: GenerateContentParameters) => Promise<AsyncIterable<GenerateContentResponse>>
  }
}

interface GoogleImageResponse {
  response: Partial<GenerateContentResponse>
  image?: GoogleBlob
}

export const DEFAULT_GEMINI_IMAGE_MODEL = GOOGLE_NANO_BANANA_3_MODEL
const DEFAULT_GOOGLE_REQUEST_TIMEOUT_MS = 360_000

function firstAnswerImage(parts?: Part[]) {
  return parts?.find(part => part.thought !== true && part.inlineData?.data)?.inlineData
}

function mergeSafetyRatings(previous?: SafetyRating[], next?: SafetyRating[]) {
  if (!previous || !next) return next ?? previous
  const ratings = new Map<string | SafetyRating, SafetyRating>()
  for (const rating of [...previous, ...next]) {
    const key = rating.category ?? rating
    ratings.set(key, { ...ratings.get(key), ...rating })
  }
  return [...ratings.values()]
}

// The SDK's ApiError keeps the status and JSON body but discards HTTP headers.
// Pair the native fetch response with its own generation call, without replacing
// global fetch or reading the request's auth headers or body.
const googleRequests = new WeakMap<object, GoogleImageRequestContext>()

channel('undici:request:create').subscribe(message => {
  const hint = googleImageRequestContext.getStore()
  if (!hint) return
  const { request } = message as { request: { method: string; path: string } }
  if (isGoogleImagePost(request.method, request.path)) googleRequests.set(request, hint)
})
channel('undici:request:headers').subscribe(message => {
  const { request, response } = message as { request: object; response: { statusCode: number; headers: Buffer[] } }
  const hint = googleRequests.get(request)
  if (!hint || ![429, 503].includes(response.statusCode)) return
  for (let index = 0; index < response.headers.length; index += 2) {
    if (response.headers[index].toString().toLowerCase() !== 'retry-after') continue
    hint.status = response.statusCode
    hint.delayMs = parseRetryAfter(response.headers[index + 1]?.toString() ?? null)
    break
  }
})

export class GoogleImageGenerationUnavailableError extends Error {
  constructor() {
    super('GOOGLE_IMAGE_PROVIDER_NOT_CONFIGURED')
    this.name = 'GoogleImageGenerationUnavailableError'
  }
}

export class UnavailableGoogleImageGenerationProvider implements ImageGenerationProvider {
  async generateImage(): Promise<GeneratedImageBytes> {
    throw new GoogleImageGenerationUnavailableError()
  }
}

export class GoogleGeminiImageGenerationProvider implements ImageGenerationProvider {
  private readonly ai: AppAI
  private readonly model: string
  private readonly requestTimeoutMs: number

  constructor(ai: AppAI, model = DEFAULT_GEMINI_IMAGE_MODEL, requestTimeoutMs = DEFAULT_GOOGLE_REQUEST_TIMEOUT_MS) {
    this.ai = ai
    this.model = model
    this.requestTimeoutMs = requestTimeoutMs
  }

  private async requestImage(request: GenerateContentParameters, controller: AbortController): Promise<GoogleImageResponse> {
    const size = request.config?.imageConfig?.imageSize
    if (this.model !== GOOGLE_NANO_BANANA_3_MODEL || (size !== '4K' && size !== '8K') || !this.ai.models.generateContentStream) {
      const response = await this.ai.models.generateContent(request)
      for (const candidate of response.candidates ?? []) {
        const image = firstAnswerImage(candidate.content?.parts)
        if (image) return { response, image }
      }
      return { response }
    }

    // Google recommends streaming inline high-resolution images rather than unary responses.
    const response: Partial<GenerateContentResponse> = {}
    const candidates = new Map<number, Candidate>()
    let image: GoogleBlob | undefined
    let completed = false
    try {
      const stream = await this.ai.models.generateContentStream(request)
      for await (const chunk of stream) {
        request.config?.abortSignal?.throwIfAborted()
        for (const [position, candidate] of (chunk.candidates ?? []).entries()) {
          const index = candidate.index ?? position
          image ??= firstAnswerImage(candidate.content?.parts)
          const previous = candidates.get(index)
          const merged = {
            ...previous,
            ...candidate,
            index,
            safetyRatings: mergeSafetyRatings(previous?.safetyRatings, candidate.safetyRatings),
          }
          if (candidate.content) {
            merged.content = previous?.content
              ? {
                  ...previous.content,
                  ...candidate.content,
                  parts: [...(previous.content.parts ?? []), ...(candidate.content.parts ?? [])],
                }
              : candidate.content
          } else {
            merged.content = previous?.content
          }
          candidates.set(index, merged)
        }
        response.responseId = chunk.responseId ?? response.responseId
        response.usageMetadata = chunk.usageMetadata ?? response.usageMetadata
        if (chunk.promptFeedback) {
          response.promptFeedback = {
            ...response.promptFeedback,
            ...chunk.promptFeedback,
            safetyRatings: mergeSafetyRatings(response.promptFeedback?.safetyRatings, chunk.promptFeedback.safetyRatings),
          }
        }
      }
      request.config?.abortSignal?.throwIfAborted()
      completed = true
    } finally {
      if (!completed) controller.abort()
    }
    response.candidates = [...candidates.values()]
    return { response, image }
  }

  async generateImage(input: GenerateImageProviderInput): Promise<GeneratedImageBytes> {
    const contents: Array<
      | { text: string }
      | { inlineData: { mimeType: string; data: string } }
    > = [{ text: input.prompt }]

    for (const reference of input.referenceImages) {
      contents.push({
        inlineData: {
          mimeType: reference.mimeType,
          data: reference.data.toString('base64'),
        },
      })
    }

    await input.onRequestStarted?.()
    input.signal?.throwIfAborted()
    const controller = new AbortController()
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.requestTimeoutMs)
    timeout.unref()
    const retryHint: GoogleImageRequestContext = { timeoutMs: this.requestTimeoutMs }
    let result: GoogleImageResponse
    try {
      // The Node SDK forwards this signal to fetch, including consumption of the response body.
      result = await googleImageRequestContext.run(retryHint, () => this.requestImage({
        model: this.model,
        contents,
        config: {
          abortSignal: input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal,
          responseModalities: ['IMAGE'],
          imageConfig: {
            aspectRatio: input.aspectRatio,
            imageSize: input.imageSize,
          },
        },
      }, controller))
    } catch (cause) {
      input.signal?.throwIfAborted()
      if (!timedOut) {
        if (cause instanceof Error && 'status' in cause && cause.status === retryHint.status && retryHint.delayMs !== undefined) {
          Object.assign(cause, { retryAfterMs: retryHint.delayMs })
        }
        throw cause
      }
      throw new Error(`Google image request timeout (${this.requestTimeoutMs} ms)`, { cause })
    } finally {
      clearTimeout(timeout)
    }

    const { response, image } = result
    if (!image?.data) {
      const short = (value: unknown, max = 100) => typeof value === 'string' ? safeGenerationDetail(value).slice(0,max) : undefined
      const evidence: GenerationResponseEvidence = { candidateCount: response.candidates?.length || 0, candidates: [], responseId: response.responseId ? safeGenerationDetail(response.responseId).slice(0,100) : undefined, blockReason: short(response.promptFeedback?.blockReason), blockMessage: safeGenerationDetail(response.promptFeedback?.blockReasonMessage || '') }
      for (const c of (response.candidates || []).slice(0,8)) {
        // Evidence records upstream image presence, including thought images that cannot be returned.
        evidence.candidates.push({ finishReason: short(c.finishReason), finishMessage: safeGenerationDetail(c.finishMessage || ''), hasText: !!c.content?.parts?.some(p => !!p.text), hasImage: !!c.content?.parts?.some(p => !!p.inlineData?.data), safetyRatings: c.safetyRatings?.slice(0,8).map(r => ({ category: short(r.category), probability: short(r.probability), blocked: typeof r.blocked === 'boolean' ? r.blocked : undefined })) })
      }
      evidence.usage = {}
      for (const key of ['promptTokenCount','candidatesTokenCount','totalTokenCount','thoughtsTokenCount'] as const) {
        const value = response.usageMetadata?.[key]; if (typeof value === 'number' && Number.isFinite(value)) evidence.usage[key] = value
      }
      if ((response.candidates?.length || 0) > evidence.candidates.length) evidence.truncated = true
      while (Buffer.byteLength(JSON.stringify(evidence)) > 4096 && evidence.candidates.length) { evidence.candidates.pop(); evidence.truncated = true }
      if (Buffer.byteLength(JSON.stringify(evidence)) > 4096) { evidence.blockMessage = evidence.blockMessage?.slice(0,100); evidence.truncated = true }
      const candidate = response.candidates?.find(c => /SAFETY|PROHIBITED|BLOCKLIST|SPII/.test(String(c.finishReason))) || response.candidates?.[0]
      const reason = response.promptFeedback?.blockReason || candidate?.finishReason || 'NO_IMAGE'
      const text = candidate?.content?.parts?.map(part => part.text || '').filter(Boolean).join(' ')
      throw new ImageGenerationResponseError(String(reason), response.promptFeedback?.blockReasonMessage || candidate?.finishMessage || text || '', response.responseId, evidence)
    }

    return {
      buffer: Buffer.from(image.data, 'base64'),
      mimeType: image.mimeType || 'image/jpeg',
    }
  }
}
