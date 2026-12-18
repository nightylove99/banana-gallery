import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { BlockedReason, FinishReason, GoogleGenAI, HarmCategory, HarmProbability, type GenerateContentResponse } from '@google/genai'
import { describeImageGenerationFailure, ImageGenerationResponseError } from '../server/ai/generation-failure.ts'
import { createGoogleGenAI } from '../server/genai-auth.ts'
import { configureHttpProxy } from '../server/config/http-proxy.ts'

import {
  DEFAULT_GEMINI_IMAGE_MODEL,
  GoogleGeminiImageGenerationProvider,
  type AppAI,
} from '../server/ai/google-gemini-image-provider.ts'

test('GoogleGeminiImageGenerationProvider 默认使用 GA Gemini image 模型', async () => {
  let requestedModel: string | undefined
  const ai: AppAI = {
    models: {
      generateContent: async (request) => {
        requestedModel = String(request.model)
        return {
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      data: Buffer.from('image-bytes').toString('base64'),
                      mimeType: 'image/png',
                    },
                  },
                ],
              },
            },
          ],
        }
      },
    },
  }

  const provider = new GoogleGeminiImageGenerationProvider(ai)
  await provider.generateImage({
    prompt: 'banana',
    referenceImages: [],
    aspectRatio: '1:1',
    imageSize: '1K',
  })

  assert.equal(requestedModel, DEFAULT_GEMINI_IMAGE_MODEL)
  assert.equal(requestedModel, 'gemini-nano-banana-3')
})

for (const [reason,category] of [['IMAGE_SAFETY','blocked'],['NO_IMAGE','no_image'],['IMAGE_OTHER','no_image']] as const) {
 test(`Google keeps ${reason} distinct from a missing upstream receipt`,async()=>{
  const provider=new GoogleGeminiImageGenerationProvider({models:{generateContent:async()=>({candidates:[{finishReason:reason as never,finishMessage:'upstream explanation'}]})}})
  await assert.rejects(provider.generateImage({prompt:'test',referenceImages:[],aspectRatio:'1:1'}),error=>{
   const e=error as Error & {providerCode?:string};assert.equal(e.providerCode,reason);assert.ok(e.message.includes(category==='blocked'?'IMAGE_SAFETY':reason));return true
  })
 })
}
test('Google captures prompt blocking without candidates',async()=>{
 const provider=new GoogleGeminiImageGenerationProvider({models:{generateContent:async()=>({promptFeedback:{blockReason:'SAFETY' as never}})}})
 await assert.rejects(provider.generateImage({prompt:'test',referenceImages:[],aspectRatio:'1:1'}),error=>{assert.equal((error as {providerCode?:string}).providerCode,'SAFETY');return true})
})
test('Google awaits the submission marker and does not call the model when it fails',async()=>{
 let sent=false;const provider=new GoogleGeminiImageGenerationProvider({models:{generateContent:async()=>{sent=true;return {}}}})
 const input={prompt:'test',referenceImages:[],aspectRatio:'1:1',onRequestStarted:async()=>{throw new Error('cannot persist marker')}}
 await assert.rejects(provider.generateImage(input),/cannot persist marker/);assert.equal(sent,false)
})
test('Google reads an image from a later candidate',async()=>{
 const provider=new GoogleGeminiImageGenerationProvider({models:{generateContent:async()=>({candidates:[{content:{parts:[{text:'no image here'}]}},{content:{parts:[{inlineData:{mimeType:'image/png',data:Buffer.from('second').toString('base64')}}]}}]})}})
 const result=await provider.generateImage({prompt:'test',referenceImages:[],aspectRatio:'1:1'})
 assert.equal(result.buffer.toString(),'second')
})
test('Google empty image preserves bounded structured evidence without image payloads',async()=>{
 const provider=new GoogleGeminiImageGenerationProvider({models:{generateContent:async()=>({responseId:'response-safe',candidates:[{finishReason:'STOP' as never,finishMessage:'x'.repeat(10000),content:{parts:[{text:'hello'}]}}],usageMetadata:{promptTokenCount:12}})}})
 await assert.rejects(provider.generateImage({prompt:'test',referenceImages:[],aspectRatio:'1:1'}),error=>{
  const evidence=(error as Error & {responseEvidence?:{candidateCount:number}}).responseEvidence
  assert.equal(evidence?.candidateCount,1);assert.ok(JSON.stringify(evidence).length<4096);return true
 })
})
test('Google empty candidates with oversized block metadata stays below 4 KiB',async()=>{
 const provider=new GoogleGeminiImageGenerationProvider({models:{generateContent:async()=>({candidates:[],promptFeedback:{blockReason:('x'.repeat(6000)) as never,blockReasonMessage:'界'.repeat(6000)}})}})
 await assert.rejects(provider.generateImage({prompt:'test',referenceImages:[],aspectRatio:'1:1'}),error=>{
  assert.ok(Buffer.byteLength(JSON.stringify((error as {responseEvidence?:unknown}).responseEvidence))<=4096);return true
 })
})

test('Google per-request timeout aborts the installed SDK HTTP response body', async () => {
  let requestCount = 0
  let reportClosed!: (aborted: boolean) => void
  const closed = new Promise<boolean>(resolve => { reportClosed = resolve })
  const server = createServer((_req, res) => {
    requestCount++
    res.once('close', () => reportClosed(!res.writableEnded))
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.write('{"candidates":')
    // End normally if no timeout is wired, so the test fails without leaving a socket open.
    const finish = setTimeout(() => res.end('[]}'), 900)
    res.once('close', () => clearTimeout(finish))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    const sdk = new GoogleGenAI({ apiKey: 'test-key', httpOptions: { baseUrl: `http://127.0.0.1:${port}` } })
    const provider = new GoogleGeminiImageGenerationProvider(sdk, DEFAULT_GEMINI_IMAGE_MODEL, 300)
    await assert.rejects(provider.generateImage({
      prompt: 'timeout', referenceImages: [], aspectRatio: '1:1', noAutomaticRetry: true,
    }), error => {
      assert.match((error as Error).message, /timeout/i)
      const { category, uncertain, retryable } = describeImageGenerationFailure(error)
      assert.deepEqual({ category, uncertain, retryable }, { category: 'network', uncertain: true, retryable: false })
      return true
    })
    assert.equal(requestCount, 1)
    assert.equal(await closed, true)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('Google image requests time out after 360 seconds by default', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let signal: AbortSignal | undefined
  const provider = new GoogleGeminiImageGenerationProvider({ models: {
    generateContent: ({ config }) => new Promise((resolve, reject) => {
      signal = config?.abortSignal
      signal?.addEventListener('abort', () => reject(signal?.reason), { once: true })
      t.after(() => resolve({}))
    }),
  } })
  const pending = provider.generateImage({ prompt: 'timeout', referenceImages: [], aspectRatio: '1:1' })
  const rejected = assert.rejects(pending, /timeout \(360000 ms\)/)
  // Attach a rejection handler before advancing the clock.
  void rejected.catch(() => undefined)
  await Promise.resolve()
  t.mock.timers.tick(359_999)
  assert.equal(signal?.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(signal?.aborted, true)
  await rejected
})

test('Real Google SDK sends one POST per 429/503 and keeps each call’s Retry-After and RetryInfo', async (t) => {
  const submitted: string[] = []
  const server = createServer(async (req, res) => {
    const body = Buffer.concat(await Array.fromAsync(req)).toString()
    const isRateLimit = body.includes('burst')
    const headerOnly = body.includes('header-only')
    submitted.push(`${req.method} ${headerOnly ? 'header-only' : isRateLimit ? 'burst' : 'overloaded'}`)
    const status = isRateLimit ? 429 : 503
    const retryAfter = isRateLimit ? 24 : 28
    res.writeHead(status, { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter) })
    res.end(JSON.stringify({ error: {
      code: status,
      status: isRateLimit ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE',
      message: 'Upstream busy',
      details: headerOnly ? [] : [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: isRateLimit ? '10s' : '33s' }],
    } }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const transport = configureHttpProxy({})
  const previousBaseUrl = process.env.GOOGLE_GEMINI_BASE_URL
  t.after(() => {
    if (previousBaseUrl === undefined) delete process.env.GOOGLE_GEMINI_BASE_URL
    else process.env.GOOGLE_GEMINI_BASE_URL = previousBaseUrl
  })
  try {
    const { port } = server.address() as AddressInfo
    process.env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${port}`
    const { ai } = createGoogleGenAI({ mode: 'apiKey', apiKey: 'test-key' })
    const provider = new GoogleGeminiImageGenerationProvider(ai)
    const requests = ['burst', 'overloaded', 'header-only'].map(async prompt => {
      try {
        await provider.generateImage({
          prompt, referenceImages: [], aspectRatio: '1:1', noAutomaticRetry: true,
          imageSize: prompt === 'burst' ? '2K' : '4K',
        })
      } catch (error) {
        const { httpStatus, retryAfterMs } = describeImageGenerationFailure(error)
        assert.equal((error as { status?: number }).status, httpStatus)
        return { httpStatus, retryAfterMs }
      }
    })
    assert.deepEqual(await Promise.all(requests), [
      { httpStatus: 429, retryAfterMs: 24_000 },
      { httpStatus: 503, retryAfterMs: 33_000 },
      { httpStatus: 503, retryAfterMs: 28_000 },
    ])
    assert.deepEqual(submitted.sort(), ['POST burst', 'POST header-only', 'POST overloaded'])
  } finally {
    await transport.destroy()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

const imageInput = { prompt: 'test', referenceImages: [], aspectRatio: '1:1' }
const imagePart = (text: string, thought = false) => ({
  thought, inlineData: { mimeType: 'image/png', data: Buffer.from(text).toString('base64') },
})

test('Nano Banana 3 uses unary at 2K and skips thought images, including thought-only responses', async () => {
  const thought = imagePart('thought', true)
  let parts = [thought, imagePart('answer')]
  const provider = new GoogleGeminiImageGenerationProvider({ models: {
    generateContent: async () => ({ candidates: [{ content: { parts } }] }),
    generateContentStream: async () => assert.fail('2K must stay unary'),
  } })
  const input = { ...imageInput, imageSize: '2K' as const }
  assert.equal((await provider.generateImage(input)).buffer.toString(), 'answer')
  parts = [thought]
  await assert.rejects(provider.generateImage(input), error => {
    assert.ok(error instanceof ImageGenerationResponseError)
    assert.equal(error.providerCode, 'NO_IMAGE')
    assert.equal(error.responseEvidence?.candidates[0].hasImage, true)
    return true
  })
})

const noUnary = async () => assert.fail('A stream must not fall back to unary')

for (const imageSize of ['4K', '8K'] as const) {
  test(`Google takes the first non-thought image in ${imageSize} stream order and drains terminal chunks`, async () => {
    let completed = false
    let signal: AbortSignal | undefined
    const provider = new GoogleGeminiImageGenerationProvider({ models: {
      generateContent: noUnary,
      generateContentStream: async ({ config }) => {
        signal = config?.abortSignal
        return (async function* () {
          yield { candidates: [{ index: 3, content: { parts: [imagePart('thought', true)] } }] }
          yield { candidates: [{ index: 7, content: { parts: [imagePart('first answer')] } }] }
          yield { candidates: [{ index: 3, content: { parts: [imagePart('later answer')] } }] }
          yield { candidates: [{ index: 7, finishReason: FinishReason.STOP }], usageMetadata: { totalTokenCount: 20 } }
          completed = true
        })()
      },
    } })
    assert.equal((await provider.generateImage({ ...imageInput, imageSize })).buffer.toString(), 'first answer')
    assert.equal(completed, true)
    assert.equal(signal?.aborted, false)
  })
}

test('Google merges thought-only stream evidence by candidate index across terminal chunks', async () => {
  const earlyRating = { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, probability: HarmProbability.LOW }
  const lateRating = { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, probability: HarmProbability.HIGH, blocked: true }
  const provider = new GoogleGeminiImageGenerationProvider({ models: {
    generateContent: noUnary,
    generateContentStream: async () => {
      return (async function* (): AsyncGenerator<GenerateContentResponse> {
        yield { responseId: 'stream-id', candidates: [
          { content: { parts: [{ text: 'early evidence' }] } },
          { index: 7, content: { parts: [imagePart('thought', true)] }, safetyRatings: [earlyRating] },
        ], usageMetadata: { totalTokenCount: 3 } }
        yield { candidates: [{ index: 7, finishReason: FinishReason.IMAGE_SAFETY, safetyRatings: [lateRating] }] }
        yield { candidates: [
          { finishReason: FinishReason.STOP },
          { index: 7, finishMessage: 'candidate blocked' },
        ], promptFeedback: { blockReason: BlockedReason.SAFETY } }
        yield { promptFeedback: { blockReasonMessage: 'prompt blocked' }, usageMetadata: { totalTokenCount: 9 } }
      })()
    },
  } })
  await assert.rejects(provider.generateImage({ ...imageInput, imageSize: '4K' }), error => {
    assert.ok(error instanceof ImageGenerationResponseError)
    assert.equal(error.providerCode, 'SAFETY')
    assert.deepEqual(error.responseEvidence, {
      responseId: 'stream-id', candidateCount: 2,
      blockReason: 'SAFETY', blockMessage: 'prompt blocked', usage: { totalTokenCount: 9 },
      candidates: [
        { finishReason: 'STOP', finishMessage: '', hasText: true, hasImage: false, safetyRatings: undefined },
        {
          finishReason: 'IMAGE_SAFETY', finishMessage: 'candidate blocked', hasText: false, hasImage: true,
          safetyRatings: [{ ...earlyRating, blocked: undefined }, lateRating],
        },
      ],
    })
    return true
  })
})

test('Real Google SDK rejects a truncated SSE event after an image and the provider aborts without resubmitting', async () => {
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [imagePart('partial answer')] } }] })}\n\n`)
    res.end('data: {"candidates":')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    const sdk = new GoogleGenAI({ apiKey: 'test-key', httpOptions: { baseUrl: `http://127.0.0.1:${port}` } })
    let signal: AbortSignal | undefined
    const provider = new GoogleGeminiImageGenerationProvider({ models: {
      generateContent: noUnary,
      generateContentStream: request => {
        signal = request.config?.abortSignal
        return sdk.models.generateContentStream(request)
      },
    } })
    await assert.rejects(provider.generateImage({ ...imageInput, imageSize: '8K' }), /Incomplete JSON segment/)
    assert.equal(signal?.aborted, true)
    assert.equal(requests.length, 1)
    assert.match(requests[0], /^POST .*:streamGenerateContent\?/)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
