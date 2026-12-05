import { isDeepStrictEqual } from 'node:util'
import type { GenerationTask, GenerationTaskInput } from '../../src/types'
import {
  generationAspectRatios, IMAGE_GENERATION_MODEL_DEFINITIONS, isRetiredGenerationProvider, isRetiredSeedreamRequest,
  OPENAI_IMAGE_DEFAULT_MODEL, resolveImageGenerationModel, RETIRED_GENERATION_PROVIDER_MESSAGE,
  type ImageGenerationModelDefinition,
} from '../../src/lib/image-generation-providers'
import { TaskError } from './task-queue'

function resolveTaskAspectRatio(model: ImageGenerationModelDefinition, references: number, requested: unknown) {
  if (references > 0 && model.referenceAspectRatioMode === 'source') return 'source'
  return requested ?? (references > 0 && model.referenceAspectRatioMode === 'source-or-preset' ? 'source' : model.defaultAspectRatio)
}

/** A replay is validated against the frozen task, not the current catalog or files. */
export function matchesStoredTaskInput(body: Record<string, unknown>, input: GenerationTask['input']): boolean {
  const modelName = resolveImageGenerationModel(input.provider, input.model)
  if (body.provider !== input.provider ||
    typeof body.model !== 'string' ||
    (body.model !== input.model && resolveImageGenerationModel(input.provider, body.model) !== input.model) ||
    body.prompt !== input.prompt ||
    !isDeepStrictEqual(body.referenceFilenames ?? [], input.referenceFilenames) ||
    !isDeepStrictEqual(body.referenceNotes, input.referenceNotes) ||
    body.sourceTaskId !== input.sourceTaskId || body.sourceAssetId !== input.sourceAssetId) return false

  // All OpenAI-compatible aliases share the same parameter shape, regardless
  // of which model name currently appears in discovery.
  const standardModel = input.provider === 'openai-compatible' ? OPENAI_IMAGE_DEFAULT_MODEL : modelName
  const shape = IMAGE_GENERATION_MODEL_DEFINITIONS.find(model => model.provider === input.provider && model.model === standardModel)
  const aspectRatio = shape
    ? resolveTaskAspectRatio(shape, input.referenceFilenames.length, body.aspectRatio)
    : body.aspectRatio ?? input.aspectRatio
  const imageSize = body.imageSize ?? (shape ? shape.defaultResolution ?? '2K' : input.imageSize)
  const quality = input.imageSize === undefined ? body.quality ?? 'high'
    : body.quality === undefined ? input.quality : body.quality
  return aspectRatio === input.aspectRatio &&
    (input.imageSize === undefined || imageSize === input.imageSize) &&
    (input.quality === undefined || quality === input.quality)
}

export function parseTaskInput(body: Record<string, unknown>, models: ImageGenerationModelDefinition[]): GenerationTaskInput {
  if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 20_000) throw new TaskError('提示词应为 1–20,000 字')
  if (body.provider === 'seedream' && typeof body.model === 'string' && isRetiredSeedreamRequest(body.provider, body.model, typeof body.imageSize === 'string' ? body.imageSize : undefined)) throw new TaskError('Seedream 仅支持 5.5 的 1K 或 2K，请调整后提交')
  if (isRetiredGenerationProvider(body.provider)) throw new TaskError(RETIRED_GENERATION_PROVIDER_MESSAGE)
  const model = models.find(item => item.provider === body.provider && typeof body.model === 'string' && item.model === resolveImageGenerationModel(item.provider, body.model))
  if (!model) throw new TaskError('不支持的生成模型')
  const refs = body.referenceFilenames ?? []
  if (!Array.isArray(refs) || refs.length > model.maxReferenceImages || refs.some(name => typeof name !== 'string' || !name || /[/\\\0]/.test(name) || name.startsWith('.'))) throw new TaskError(`参考图无效，当前模型最多支持 ${model.maxReferenceImages} 张`)
  const aspectRatio = resolveTaskAspectRatio(model, refs.length, body.aspectRatio)
  if (typeof aspectRatio !== 'string' || !generationAspectRatios(model,refs.length).includes(aspectRatio)) throw new TaskError('当前模型不支持该比例')
  const input: GenerationTaskInput = { prompt: body.prompt, referenceFilenames: [...refs], provider: model.provider, model: model.model, aspectRatio }
  if (model.parameterMode === 'resolution') {
    const size = body.imageSize ?? model.defaultResolution ?? '2K'
    if (typeof size !== 'string' || !model.supportedResolutions.includes(size)) throw new TaskError('当前模型不支持该分辨率')
    input.imageSize = size
    if (model.fixedQuality) {
      if (body.quality !== undefined && body.quality !== model.fixedQuality) throw new TaskError(`当前模型仅支持质量 ${model.fixedQuality}`)
      input.quality = model.fixedQuality
    }
  } else {
    const quality = body.quality ?? 'high'
    if ((quality !== 'low' && quality !== 'medium' && quality !== 'high') || !model.supportedQualities.includes(quality)) throw new TaskError('当前模型不支持该质量')
    input.quality = quality
  }
  if (body.sourceAssetId !== undefined) {
    if (typeof body.sourceAssetId !== 'string') throw new TaskError('来源条目无效')
    input.sourceAssetId = body.sourceAssetId
  }
  if (body.sourceTaskId !== undefined) {
    if (typeof body.sourceTaskId !== 'string') throw new TaskError('来源任务无效')
    input.sourceTaskId = body.sourceTaskId
  }
  if (body.referenceNotes !== undefined) {
    if (!Array.isArray(body.referenceNotes) || body.referenceNotes.length !== refs.length || body.referenceNotes.some(note => typeof note !== 'string' || note.length > 500)) throw new TaskError('参考图用途与顺序不匹配')
    input.referenceNotes = [...body.referenceNotes]
  }
  return input
}
