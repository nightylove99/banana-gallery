import { pruneCollectionMembers } from './gallery/collections'
import { WorkArchive } from './gallery/work-archive'
import { isAvailableWork, withWorkCode, workCode } from './gallery/work-code'
import { encodeWorkJpeg, formatWorkJpegFilename } from './gallery/work-download'
import {
  ImageIntakeError, inspectIncomingImage, isSupportedImageMimeType, normalizeIncomingPngFiles,
  rasterExtension, rasterMimeType, validateIncomingImageSize,
} from './gallery/png-intake.js'
import { IMAGE_INPUT_LIMIT_MESSAGE, PNG_INPUT_MAX_BYTES } from '../src/lib/image-intake-policy.js'
import { describeImageGenerationFailure } from './ai/generation-failure.ts'
import { hashGalleryReferences, importCandidates, sha256 } from './gallery/import-duplicates'
import { ReferenceUploadReceipts } from './gallery/reference-upload-receipts.js'
import { boundReferenceUpload } from './gallery/reference-upload-intake.js'
import { readObsidianAttachment } from './gallery/obsidian-import.js'
import { createPreferencesRouter } from './routes/preferences'
import { captureStorageIndex, storageSummary } from './personal/storage-summary'
import { checkForAppUpdate } from './personal/update-check'
import { createReferenceLibraryRouter } from './routes/reference-library'
import { activeGenerationProviderWaits, GenerationTaskQueue, LOCAL_ACTIVE_LIMIT, TaskError } from './generation/task-queue'
import { generationTaskReceipts } from './generation/task-receipts'
import { hasOriginalResult } from '../src/lib/generation-task-actions'
import { matchesStoredTaskInput, parseTaskInput } from './generation/task-input'
import {
  canBulkChangeGenerationTask, generationHistoryTabs, matchesGenerationHistorySearch, matchesGenerationHistoryTab,
  type GenerationBulkPreview,
} from '../src/lib/generation-task-bulk'
import { createGenerationTaskPage, findGenerationTask, GenerationWorkIndex, limitGenerationHistory, generationTaskSummary, publicGenerationFailure } from './generation/task-query'
import { galleryImageCompact, galleryImageSummary } from './gallery/image-summary'
import { resourceFiles } from './gallery/resource-files'
import { createOrganizationRouter } from './routes/organization'
import { ThumbnailCache, thumbnailVersion, type ThumbnailSize } from './storage/thumbnails'
import { createGalleryPage, filterStoredGalleryImages, GalleryPaginationCache, galleryStatistics } from './gallery/pagination'
import express from 'express'
import cors from 'cors'
import multer from 'multer'
import { handleDiskUpload, uploadDiskStorage } from './storage/disk-upload.js'
import { version } from '../package.json' with { type: 'json' }
import fs from 'fs'
import path from 'path'
import { createHash, randomUUID } from 'crypto'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

import { createGoogleGenAI, type GenAIAuthStrategy } from './genai-auth.js'
import type { AppSession, GalleryImage, GenerationTask, GenerationTaskScope, RuntimeSettings } from '../src/types'
import type { GalleryRepository, ReadOnlyGalleryResources } from './gallery/gallery-repository.js'
import { assetNotes, galleryQueryFromParams } from '../src/lib/gallery-query.ts'
import { GalleryBackups, defaultBackupPolicy, type AutomaticBackupPolicy } from './personal/backups.js'
import { GalleryWriteCoordinator } from './gallery/write-coordinator.js'
import { JsonGalleryRepository } from './gallery/json-gallery-repository.js'
import { GenerationTaskIndexError } from './gallery/generation-task-storage.js'
import { createRecipeFromImage, galleryEntryFromGenerateSave } from './gallery-normalize.ts'
import type { AssetStorage } from './storage/asset-storage.js'
import { DiskAssetStorage } from './storage/disk-asset-storage.js'
import type { CloudflareAccessVerifier } from './auth/cloudflare-access-verifier.js'
import { enforceAgentAccess } from './auth/agent-access'
import { createSessionAttacher } from './auth/session-middleware.js'
import { createSessionRouter } from './routes/session.js'
import { createImageReferencesRouter } from './routes/image-references.js'
import type { UserAuthMode } from './config/env.js'
import {
  GoogleGeminiImageGenerationProvider,
  type AppAI,
} from './ai/google-gemini-image-provider.ts'
import type { ImageGenerationProvider, ReferenceImageForGeneration } from './ai/image-generation-provider.ts'
import { createOpenAICompatibleRuntimeProvider } from './ai/openai-compatible-runtime.ts'
import type { ProviderConfig } from './personal/provider-config.ts'
import { createProviderConfigRouter } from './routes/provider-config.ts'
import { DemoImageGenerationProvider } from './ai/demo-image-provider.ts'
import {
  GOOGLE_NANO_BANANA_2_1_MODEL,
  IMAGE_GENERATION_MODEL_DEFINITIONS,
  IMAGE_GENERATION_PROVIDER_DEFINITIONS,
  formatImageGenerationSource,
  defaultModelForProvider,
  findImageGenerationModelDefinition,
  googleImageAspectRatios,
  RETIRED_GENERATION_PROVIDER_MESSAGE,
  imageGenerationModelKey,
  normalizeGenerationPreferences,
  resolveImageGenerationModel,
  isRetiredSeedreamRequest,
  isImageGenerationProviderName,
  type ImageGenerationModelDefinition,
  type ImageGenerationProviderName,
} from '../src/lib/image-generation-providers.ts'

type AppAIAuthStrategy =
  | GenAIAuthStrategy
  | {
      mode: 'seedream'
      model: string
    }
  | {
      mode: 'qwen'
      model: string
    }
  | {
      mode: 'kling'
      model: string
    }
  | {
      mode: 'openai-compatible' | 'demo'
      model: string
    }
  | {
      mode: 'googleUnavailable'
    }

const MAX_PROMPT_LENGTH = 20_000

interface CreateAppOptions {
  ai: AppAI
  strategy: AppAIAuthStrategy
  providerConfig?: ProviderConfig
  dataFile: string
  backupDir?: string
  archiveDir?: string
  archiveRetryBaseDelayMs?: number
  imagesDir: string
  referencesDir: string
  userAuthMode?: UserAuthMode
  agentApiToken?: string
  localAuthSession?: AppSession
  cloudflareAccessVerifier?: Pick<CloudflareAccessVerifier, 'verify'>
  cloudflareAccessSession?: AppSession
  localAccessHost?: string
  localAccessPort?: number
  remoteAccessPort?: number
  galleryRepository?: GalleryRepository
  assetStorage?: AssetStorage
  corsAllowedOrigins?: string[]
  allowServerSideImport?: boolean
  /** false 时 /api/settings/runtime 不返回 Gemini/数据驱动等诊断字段 */
  showDeveloperDiagnostics?: boolean
  defaultImageGenerationProvider?: ImageGenerationProviderName
  defaultImageGenerationModel?: string
  enableDemoProvider?: boolean
  imageGenerationProvider?: ImageGenerationProvider
  imageGenerationProviders?: Partial<Record<ImageGenerationProviderName, ImageGenerationProvider>>
  imageGenerationModelProviders?: Record<string, ImageGenerationProvider>
  imageGenerationProviderAvailability?: Partial<Record<ImageGenerationProviderName, boolean>>
  imageGenerationProviderModels?: Partial<Record<ImageGenerationProviderName, string>>
  securityLimits?: Partial<Record<'generate' | 'upload', {
    windowMs: number
    max: number
  }>>
  thumbnailCache?: Pick<ThumbnailCache, 'get' | 'warm'> & Partial<Pick<ThumbnailCache, 'has' | 'keyFor' | 'pruneOrphans' | 'clear' | 'finishStarted'>>
  /** 本地 GPU 的实时可用状态；不改变其他供应商配置 */
  localQwenStatus?: () => Promise<{ available: boolean; reason?: string }>
  localKreaStatus?: () => Promise<{ available: boolean; reason?: string }>
  /** 生成任务自动重试的基础退避毫秒；默认 30s，测试可缩短 */
  generationRetryBaseDelayMs?: number
}

export function createApp({
  ai,
  strategy: initialStrategy,
  providerConfig,
  dataFile,
  backupDir = path.join(path.dirname(dataFile), 'backups'),
  archiveDir = process.env.BANANA_GALLERY_ARCHIVE_DIR,
  archiveRetryBaseDelayMs,
  imagesDir,
  referencesDir,
  userAuthMode = 'local',
  agentApiToken,
  localAuthSession,
  cloudflareAccessVerifier,
  cloudflareAccessSession,
  localAccessHost = '127.0.0.1',
  localAccessPort = 3333,
  remoteAccessPort = 3334,
  galleryRepository: injectedGalleryRepository,
  assetStorage: injectedAssetStorage,
  corsAllowedOrigins = [],
  allowServerSideImport: serverSideImportRequested = false,
  showDeveloperDiagnostics = false,
  defaultImageGenerationProvider: injectedDefaultImageGenerationProvider,
  defaultImageGenerationModel: injectedDefaultImageGenerationModel,
  enableDemoProvider = true,
  imageGenerationProvider: injectedImageGenerationProvider,
  imageGenerationProviders: injectedImageGenerationProviders,
  imageGenerationModelProviders: injectedImageGenerationModelProviders = {},
  imageGenerationProviderAvailability: initialAvailability = {},
  imageGenerationProviderModels: initialModels = {},
  securityLimits,
  thumbnailCache: injectedThumbnailCache,
  generationRetryBaseDelayMs,
  localQwenStatus,
  localKreaStatus,
}: CreateAppOptions) {
  // 通过注入仓储与存储抽象，把当前 JSON/磁盘行为和路由逻辑解耦。
  const galleryRepository =
    injectedGalleryRepository ?? new JsonGalleryRepository(dataFile)
  const jsonRepository = galleryRepository instanceof JsonGalleryRepository ? galleryRepository : undefined
  const assetStorage =
    injectedAssetStorage ?? new DiskAssetStorage({ imagesDir, referencesDir, backupDataFile: dataFile })
  const configuredProvider = injectedDefaultImageGenerationProvider ?? providerNameForStrategy(initialStrategy)
  function buildGenerationRuntime(config?: ReturnType<ProviderConfig['resolve']>) {
    const providers = { ...injectedImageGenerationProviders }
    const availability = { ...initialAvailability }
    const models = { ...initialModels }
    if (models.google) models.google = resolveImageGenerationModel('google', models.google)
    const modelProviders = { ...injectedImageGenerationModelProviders }
    let strategy = initialStrategy
    let googleAI: AppAI | undefined

    if (config) {
      delete providers.google
      delete providers['openai-compatible']
      for (const key of Object.keys(modelProviders)) {
        if (key.startsWith('google:') || key.startsWith('openai-compatible:')) delete modelProviders[key]
      }
      if (config.google) googleAI = createGoogleGenAI(config.google, config.credentials).ai
      const openai = createOpenAICompatibleRuntimeProvider(config.openai)
      if (openai) providers['openai-compatible'] = openai
      availability.google = Boolean(googleAI)
      availability['openai-compatible'] = Boolean(openai)
      models['openai-compatible'] = config.openai.openaiImageModel
    } else if (injectedImageGenerationProvider) {
      providers[configuredProvider] = injectedImageGenerationProvider
    } else if (!injectedImageGenerationProviders && strategy.mode !== 'googleUnavailable') {
      googleAI = ai
    }

    const definitions = buildGenerationModelDefinitions(models)
      .filter(definition => enableDemoProvider || definition.provider !== 'demo')
    for (const { provider, model } of definitions) {
      if (provider !== 'google') continue
      const key = imageGenerationModelKey(provider, model)
      if (googleAI) modelProviders[key] ??= new GoogleGeminiImageGenerationProvider(googleAI, model)
      else if (providers.google) modelProviders[key] ??= providers.google
    }
    if (googleAI) providers.google = modelProviders[imageGenerationModelKey('google', models.google ?? defaultModelForProvider('google'))]

    if (enableDemoProvider) providers.demo ??= new DemoImageGenerationProvider()
    else delete providers.demo

    const preferredProvider = configuredProvider === 'demo' && !enableDemoProvider ? 'google' : configuredProvider
    const defaultProvider = preferredProvider === 'google' &&
      (availability.google === false || !providers.google) && providers.demo && availability.demo !== false
      ? 'demo' : preferredProvider
    const defaultModel = resolveImageGenerationModel(
      defaultProvider,
      (defaultProvider === configuredProvider && !(config && defaultProvider === 'openai-compatible') ? injectedDefaultImageGenerationModel : undefined) ??
        models[defaultProvider] ?? defaultModelForProvider(defaultProvider),
    )
    if (config && defaultProvider === 'google') strategy = config.google ?? { mode: 'googleUnavailable' }
    if (config && defaultProvider === 'openai-compatible') strategy = { mode: defaultProvider, model: defaultModel }

    for (const [provider, generationProvider] of Object.entries(providers)) {
      if (!generationProvider || !isImageGenerationProviderName(provider)) continue
      const model = models[provider] ?? defaultModelForProvider(provider)
      modelProviders[imageGenerationModelKey(provider, model)] ??= generationProvider
    }
    return { providers, availability, models, modelProviders, defaultProvider, defaultModel, definitions, strategy, providerStatus: config?.status }
  }

  let generation = buildGenerationRuntime(providerConfig?.resolve())

  assetStorage.ensureDirectories()

  const app = express()
  const allowServerSideImport = userAuthMode === 'local' && serverSideImportRequested
  const gallerySession = userAuthMode === 'local' ? localAuthSession : cloudflareAccessSession
  const sessionAttacher = createSessionAttacher({
    agent: agentApiToken && gallerySession ? { token: agentApiToken, session: gallerySession } : undefined,
    localAuthSession: userAuthMode === 'local' ? localAuthSession : undefined,
    cloudflareAccess: userAuthMode === 'cloudflare_access' && cloudflareAccessVerifier && cloudflareAccessSession
      ? {
          verifier: cloudflareAccessVerifier,
          localSession: cloudflareAccessSession,
          localAccessPort,
          remoteAccessPort,
        }
      : undefined,
  })
  function isLocalEntry(req: express.Request) {
    return userAuthMode === 'local' || (userAuthMode === 'cloudflare_access' && req.socket.localPort === localAccessPort)
  }

  function entryRateLimiter(kind: 'generate' | 'upload') {
    const createBucket = (max: number) => createInMemoryRateLimiter({
      windowMs: 60_000, max, ...securityLimits?.[kind],
      key: req => `${req.authSession?.user.id || req.ip}`,
      structuredError: true,
    })
    const local = createBucket(120)
    const remote = createBucket(20)
    const limiter: express.RequestHandler = (req, res, next) => (isLocalEntry(req) ? local : remote)(req, res, next)
    return limiter
  }
  const generateRateLimiter = entryRateLimiter('generate')
  const uploadRateLimiter = entryRateLimiter('upload')
  const writeCoordinator = new GalleryWriteCoordinator(path.resolve(dataFile), `${dataFile}.lock`)
  const archive = new WorkArchive(dataFile, archiveDir, jsonRepository, writeCoordinator, filename => {
    const safeFilename = sanitizeAssetFilename(filename)
    if (!safeFilename) throw new Error('无效的归档原图文件名')
    return assetStorage.getImagePath(safeFilename)
  }, archiveRetryBaseDelayMs)
  app.locals.startWorkArchive = () => archive.start()
  app.locals.stopWorkArchive = () => archive.stop()

  async function saveNewGeneratedEntry(images: GalleryImage[], entry: GalleryImage, scope: GenerationTaskScope, confirmed: boolean) {
    images.unshift(entry)
    const record = confirmed ? archive.recordFor(entry) : undefined
    if (jsonRepository && record) {
      await jsonRepository.saveImages(images, scope, record)
      archive.wake()
    } else await galleryRepository.saveImages(images, scope)
    warmImageThumbnail(entry.filename)
  }

  function withArchiveWrite<T>(operation: () => Promise<T>) {
    return archive.withPublicationGate(() => writeCoordinator.run(operation))
  }

  function archiveDeletion(route: string, handler: express.RequestHandler) {
    app.delete(route, async (req, res, next) => {
      if (!req.authSession) { res.status(401).json({ error: 'UNAUTHORIZED' }); return }
      await withArchiveWrite(async () => handler(req, res, next))
    })
  }

  const mutations = Object.fromEntries(['post', 'patch', 'delete'].map(method => [method, (route: string | string[], ...handlers: express.RequestHandler[]) => {
    const handler = handlers.pop()!
    const wrapped: express.RequestHandler = async (req, res, next) => {
      await writeCoordinator.run(() => handler(req, res, next))
    }
    app[method as 'post' | 'patch' | 'delete'](route, ...handlers, wrapped)
  }])) as Record<'post' | 'patch' | 'delete', (route: string | string[], ...handlers: express.RequestHandler[]) => void>
  const referenceUploadReceipts = new ReferenceUploadReceipts(dataFile, assetStorage)

  app.set('trust proxy', true)
  app.use(cors(createCorsOptions(corsAllowedOrigins)))
  app.get(['/api/health', '/api/v1/health'], (_req, res) => {
    res.json({ status: 'ok', version, authMode: userAuthMode })
  })
  app.use(sessionAttacher)
  app.use(enforceAgentAccess)
  if (providerConfig) {
    app.use('/api/personal/provider-config', createProviderConfigRouter({
      store: providerConfig,
      coordinator: writeCoordinator,
      hasActiveOpenAITasks: async req => {
        if (!req.authSession) return false
        const scope = sessionScope(req.authSession)
        const resources = await galleryRepository.readResources?.(scope)
        return resources?.generationTasks?.some(job => job.input.provider === 'openai-compatible' &&
          (job.status === 'queued' || job.status === 'running')) ?? false
      },
      canManage: isLocalEntry,
      status: () => ({
        ...generation.providerStatus!,
        demoEnabled: enableDemoProvider && generation.availability.demo !== false,
        envProviders: (['seedream', 'qwen', 'kling', 'qwen-local', 'krea-local'] as const)
          .filter(provider => generation.availability[provider] === true),
        apiBaseUrl: `http://${localAccessHost === '::1' ? '[::1]' : localAccessHost}:${localAccessPort}/api/v1`,
        agentTokenConfigured: Boolean(agentApiToken),
        skillPath: 'skills/banana-gallery',
      }),
      refresh: async (providers, req) => {
        generation = buildGenerationRuntime(providerConfig.resolve())
        if (req.authSession) await taskQueue.clearProviderCooldowns(sessionScope(req.authSession), providers)
      },
    }))
  }
  app.use(express.json())
  app.use(createSessionRouter(userAuthMode))
  app.post('/api/generate', (_req, res) => {
    res.status(410).json({
      error: '同步生图接口已停用，请改用异步任务队列 /api/generation-tasks',
      code: 'SYNC_GENERATE_RETIRED',
    })
  })

  function requireSessionScope(req: express.Request, res: express.Response) {
    if (!req.authSession) {
      res.status(401).json({ error: 'UNAUTHORIZED' })
      return null
    }

    return sessionScope(req.authSession)
  }

  function sessionScope(session: AppSession) {
    return {
      workspaceId: session.workspace.id,
      ownerUserId: session.user.id,
      userId: session.user.id,
    }
  }

  app.get('/api/archive/status', (req, res) => {
    if (!requireSessionScope(req, res)) return
    res.setHeader('Cache-Control', 'private, no-store')
    res.json(archive.status())
  })
  app.post('/api/archive/retry', async (req, res) => {
    if (!requireSessionScope(req, res)) return
    const hasUnsupportedBody = req.body === undefined
      ? Number(req.get('content-length')) > 0 || Boolean(req.get('transfer-encoding'))
      : !req.body || Array.isArray(req.body) || Object.keys(req.body).length > 0
    if (Object.keys(req.query).length || hasUnsupportedBody) {
      return res.status(400).json({ error: '归档重试不接受参数' })
    }
    await archive.retry()
    res.status(202).setHeader('Cache-Control', 'private, no-store').json({ accepted: true })
  })

  const backups = new GalleryBackups({ dataFile, imagesDir, referencesDir, backupDir }, writeCoordinator)
  app.use('/api/personal/backups', (req, res, next) => {
    if (!req.authSession) { res.status(401).json({ error: 'UNAUTHORIZED' }); return }
    // Access 的远程会话可看备份状态，变更只能从独立本机入口执行。
    if (req.method !== 'GET' && userAuthMode === 'cloudflare_access' && req.socket.localPort !== localAccessPort) {
      res.status(403).json({ error: '请在本机入口执行备份操作' }); return
    }
    next()
  })
  const personalMetadata = new JsonGalleryRepository(dataFile)
  const backupPolicy = (): AutomaticBackupPolicy => ({ ...defaultBackupPolicy, ...(personalMetadata.readMetadata().backupPolicy as Partial<AutomaticBackupPolicy> || {}) })
  let automaticBackupError: string | null = null
  let automaticBackupRun: Promise<void> | undefined
  const runAutomaticBackup = async (afterCurrent = false, loweredRetention = false) => {
    while (automaticBackupRun) {
      if (!afterCurrent) return
      await automaticBackupRun
    }
    automaticBackupRun = (async () => {
      try {
        const policy = backupPolicy()
        if (!policy.enabled && !loweredRetention) return
        await backups.runAutomatic(policy, loweredRetention)
        automaticBackupError = null
      }
      catch (error) { automaticBackupError = error instanceof Error ? error.message : '自动备份失败' }
    })()
    try { await automaticBackupRun }
    finally { automaticBackupRun = undefined }
  }
  app.locals.startAutomaticBackups = () => {
    void runAutomaticBackup()
    const timer = setInterval(() => { void runAutomaticBackup() }, 60_000); timer.unref()
    return () => clearInterval(timer)
  }
  app.get('/api/personal/backups', (req, res) => res.json({ backups: backups.list(), policy: backupPolicy(), automaticBackupError, automaticBackupBusy: !!automaticBackupRun, canManage: userAuthMode === 'local' || req.socket.localPort === localAccessPort }))
  app.patch('/api/personal/backups/policy', async (req, res) => {
    const policy = req.body as AutomaticBackupPolicy
    if (typeof policy.enabled !== 'boolean' || !Number.isFinite(policy.intervalHours) || policy.intervalHours < 1 || policy.intervalHours > 168 || !Number.isInteger(policy.maxCount) || policy.maxCount < 1 || policy.maxCount > 100 || !Number.isSafeInteger(policy.maxBytes) || policy.maxBytes < 1024 ** 2 || policy.maxBytes > 1024 ** 4) return res.status(400).json({ error: '备份间隔须为 1–168 小时，数量 1–100，容量 1 MB–1 TB' })
    const normalized = { enabled: policy.enabled, intervalHours: policy.intervalHours, maxCount: policy.maxCount, maxBytes: policy.maxBytes }
    const loweredRetention = await writeCoordinator.run(() => {
      const previous = backupPolicy()
      personalMetadata.saveMetadata({ backupPolicy: normalized })
      return normalized.maxCount < previous.maxCount || normalized.maxBytes < previous.maxBytes
    })
    // 先持久化偏好再启动基线；失败可在设置中查看，保留之前的有效快照。
    await runAutomaticBackup(true, loweredRetention)
    res.json({ policy: normalized, automaticBackupError })
  })
  app.post('/api/personal/backups', async (_req, res) => {
    try { res.status(201).json(await backups.create()) }
    catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : '备份失败' }) }
  })
  app.get('/api/personal/update-check', async (req, res) => {
    if (!req.authSession) { res.status(401).json({ error: 'UNAUTHORIZED' }); return }
    res.setHeader('Cache-Control', 'no-store')
    res.json(await checkForAppUpdate({ currentVersion: version }))
  })
  app.post('/api/personal/backups/:id/verify', async (req, res) => {
    try { res.json(await backups.verify(String(req.params.id))) }
    catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : '备份校验失败' }) }
  })

  const storageRefreshes = new Map<string, ReturnType<typeof storageSummary>>()
  app.get('/api/personal/storage', async (req, res) => {
    const scope = requireSessionScope(req, res); if (!scope) return
    const key = jsonRepository ? '' : scope.workspaceId
    let refresh = storageRefreshes.get(key)
    if (!refresh) {
      refresh = writeCoordinator.run(async () => {
        const snapshot = jsonRepository?.readOnlySnapshot()
        return snapshot
          ? captureStorageIndex(snapshot.images, snapshot.resources)
          : captureStorageIndex(await galleryRepository.listImages(scope), await galleryRepository.readResources?.(scope) || {})
      }).then(index => storageSummary({
        imagesDir, referencesDir, cacheDir: path.join(path.dirname(dataFile), 'cache', 'thumbnails'), backupDir,
      }, index)).finally(() => storageRefreshes.delete(key))
      storageRefreshes.set(key, refresh)
    }
    res.json(await refresh)
  })
  mutations.post('/api/personal/storage/clear-cache', async (req, res) => {
    const scope = requireSessionScope(req, res); if (!scope) return
    if (req.body?.confirm !== true) return res.status(400).json({error:'请确认清理缩略图缓存'})
    thumbnailWarmup?.abort()
    if (thumbnailCache.clear) await thumbnailCache.clear()
    else await fs.promises.rm(thumbnailDirectory, { recursive: true, force: true })
    if (!thumbnailWarmupStopped) startThumbnailWarmup()
    res.json({ok:true})
  })

  app.get('/api/settings/runtime', (_req, res) => {
    const scope = requireSessionScope(_req, res)
    if (!scope) return

    const downloadSettings: Pick<RuntimeSettings, 'serverArchiveEnabled'> = { serverArchiveEnabled: archive.enabled }

    if (!showDeveloperDiagnostics) {
      res.json({
        ...downloadSettings,
        showDeveloperDiagnostics: false,
        allowServerSideImport,
      })
      return
    }

    const { strategy, defaultProvider: defaultImageGenerationProvider, defaultModel: defaultImageGenerationModel } = generation
    if (strategy.mode === 'seedream') {
      res.json({
        ...downloadSettings,
        showDeveloperDiagnostics: true,
        userAuthMode,
        userAuthLabel: userAuthModeLabel(userAuthMode),
        dataDriver: 'json',
        assetStorageDriver: 'disk',
        allowServerSideImport,
        aiAuthMode: 'seedream',
        aiAuthLabel: `Seedream API（${strategy.model}）`,
      })
      return
    }

    if (strategy.mode === 'qwen' || strategy.mode === 'kling') {
      const providerLabel = strategy.mode === 'qwen' ? 'Qwen' : 'Kling'
      res.json({
        ...downloadSettings,
        showDeveloperDiagnostics: true,
        userAuthMode,
        userAuthLabel: userAuthModeLabel(userAuthMode),
        dataDriver: 'json',
        assetStorageDriver: 'disk',
        allowServerSideImport,
        aiAuthMode: strategy.mode,
        aiAuthLabel: `${providerLabel} API（${strategy.model}）`,
      })
      return
    }

    if (defaultImageGenerationProvider === 'demo' || strategy.mode === 'openai-compatible') {
      res.json({
        ...downloadSettings,
        showDeveloperDiagnostics: true,
        userAuthMode,
        userAuthLabel: userAuthModeLabel(userAuthMode),
        dataDriver: 'json',
        assetStorageDriver: 'disk',
        allowServerSideImport,
        aiAuthMode: defaultImageGenerationProvider,
        aiAuthLabel: defaultImageGenerationProvider === 'demo'
          ? '免费演示（本地离线）'
          : `OpenAI 兼容 API（${defaultImageGenerationModel}）`,
      })
      return
    }

    if (strategy.mode === 'googleUnavailable') {
      res.json({
        ...downloadSettings,
        showDeveloperDiagnostics: true,
        userAuthMode,
        userAuthLabel: userAuthModeLabel(userAuthMode),
        dataDriver: 'json',
        assetStorageDriver: 'disk',
        allowServerSideImport,
        aiAuthMode: 'googleUnavailable',
        aiAuthLabel: 'Google Gemini（未配置）',
      })
      return
    }

    if (strategy.mode === 'vertex') {
      res.json({
        ...downloadSettings,
        showDeveloperDiagnostics: true,
        userAuthMode,
        userAuthLabel: userAuthModeLabel(userAuthMode),
        dataDriver: 'json',
        assetStorageDriver: 'disk',
        allowServerSideImport,
        aiAuthMode: 'vertex',
        aiAuthLabel: '服务账号（Vertex AI）',
        project: strategy.project,
        location: strategy.location,
      })
      return
    }

    res.json({
      ...downloadSettings,
      showDeveloperDiagnostics: true,
      userAuthMode,
      userAuthLabel: userAuthModeLabel(userAuthMode),
      dataDriver: 'json',
      assetStorageDriver: 'disk',
      allowServerSideImport,
      aiAuthMode: 'apiKey',
      aiAuthLabel: 'API Key（Gemini Developer API）',
    })
  })

  app.get('/api/generation/providers', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return

    res.json({
      defaultProvider: generation.defaultProvider,
      providers: Object.values(IMAGE_GENERATION_PROVIDER_DEFINITIONS).filter(definition => enableDemoProvider || definition.id !== 'demo').map(
        (definition) => {
          const model = generation.models[definition.id] ?? defaultModelForProvider(definition.id)
          const googleModel = definition.id === 'google'
            ? generation.definitions.find(entry => entry.provider === 'google' && entry.model === model)
            : undefined
          return {
            ...definition,
            model,
            ...(googleModel && {
              supportedAspectRatios: googleModel.supportedAspectRatios,
              supportedResolutions: googleModel.supportedResolutions,
            }),
            available: generation.availability[definition.id] ??
              Boolean(generation.providers[definition.id]),
          }
        },
      ),
    })
  })

  async function getGenerationModelStatuses(provider?: ImageGenerationProviderName) {
    const [localStatus, kreaStatus] = await Promise.all([
      (!provider || provider === 'qwen-local') ? localQwenStatus?.() : undefined,
      (!provider || provider === 'krea-local') ? localKreaStatus?.() : undefined,
    ])
    const definitions = provider
      ? generation.definitions.filter(definition => definition.provider === provider)
      : generation.definitions
    return definitions.map(definition => ({
      ...definition,
      ...(definition.provider === 'krea-local' && kreaStatus?.reason ? { unavailableReason: kreaStatus.reason } :
        definition.provider === 'qwen-local' && localStatus?.reason ? { unavailableReason: localStatus.reason } : {}),
      available: definition.provider === 'krea-local' && kreaStatus ? kreaStatus.available :
        definition.provider === 'qwen-local' && localStatus ? localStatus.available :
        generation.availability[definition.provider] !== false &&
        Boolean(generation.modelProviders[imageGenerationModelKey(definition.provider, definition.model)]),
    }))
  }

  app.get(['/api/generation/models', '/api/v1/models'], async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return

    const storedPreferences = (await galleryRepository.readResources?.(scope))?.preferences
    const preferences = storedPreferences && normalizeGenerationPreferences(storedPreferences)
    const savedDefault = preferences?.defaultGeneration
    const order = preferences?.favoriteModels || []
    const models = await getGenerationModelStatuses()
    let defaultSettings = savedDefault?.provider === 'demo' && !enableDemoProvider ? undefined : savedDefault
    if (providerConfig && defaultSettings?.provider === 'openai-compatible') {
      // This channel exposes one configured model. Keep the user's choice of
      // provider and parameters rather than switching them to another service.
      defaultSettings = { ...defaultSettings, model: generation.models['openai-compatible'] ?? defaultSettings.model }
    }
    res.json({
      defaultSettings,
      defaultModel: defaultSettings ? { provider: defaultSettings.provider, model: defaultSettings.model } : {
        provider: generation.defaultProvider,
        model: generation.defaultModel,
      },
      models: models.sort((a,b) => { const rank=(model:ImageGenerationModelDefinition) => { const index=order.indexOf(imageGenerationModelKey(model.provider,model.model));return index<0?order.length:index };return rank(a)-rank(b) }),
    })
  })

  app.get('/api/account/summary', (req, res) => {
    if (!req.authSession) {
      res.status(401).json({ error: 'UNAUTHORIZED' })
      return
    }
    res.json({
      ...req.authSession,
      runtimeMode: isLocalEntry(req) ? 'personal-local' : 'personal-remote',
      // The CLI's ensure probe uses this marker to recognize a Gallery listener.
      plan: { id: 'personal' },
    })
  })

  function uniqueFilenames(filenames: string[]) {
    return Array.from(new Set(filenames))
  }

  function isImageFilenameReferenced(images: GalleryImage[], filename: string) {
    return images.some((image) => image.filename === filename)
  }

  function isReferenceFilenameReferenced(images: GalleryImage[], filename: string) {
    return images.some((image) => image.referenceImages.includes(filename))
  }

  async function verifyAssetOwnership(
    scope: NonNullable<ReturnType<typeof requireSessionScope>>,
    kind: 'images' | 'references',
    filename: string,
  ) {
    if (galleryRepository.hasAssetAccess) return galleryRepository.hasAssetAccess(scope, kind, filename)
    const resources = resourceFiles(await galleryRepository.readResources?.(scope))
    if (resources[kind].has(filename)) return true
    const images = await galleryRepository.listImages(scope)
    return kind === 'images'
      ? images.some((image) => image.filename === filename)
      : images.some((image) => image.referenceImages.includes(filename))
  }

  const thumbnailDirectory = path.join(path.dirname(dataFile), 'cache', 'thumbnails')
  const thumbnailCache = injectedThumbnailCache ?? new ThumbnailCache(thumbnailDirectory)
  const warmImageThumbnail = (filename: string) => {
    void thumbnailCache.warm(assetStorage.getImagePath(filename), 'standard', undefined, `images/${filename}`).catch(() => {})
  }
  async function withThumbnailVersions(images: readonly GalleryImage[], markMissing = false): Promise<GalleryImage[]> {
    const result: GalleryImage[] = []
    for (let start=0; start<images.length; start+=16) {
      result.push(...await Promise.all(images.slice(start,start+16).map(async image => {
        const { thumbnailVersion: _version, ...entry } = withWorkCode(image)
        void _version
        if (image.purgePending) return entry
        try {
          return { ...entry, thumbnailVersion: await thumbnailVersion(assetStorage.getImagePath(image.filename)) }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          return markMissing && (code === 'ENOENT' || code === 'ENOTDIR') ? { ...entry, originalMissing: true } : entry
        }
      })))
    }
    return result
  }
  let thumbnailWarmup: AbortController | undefined
  let thumbnailWarmupStopped = false

  async function pruneThumbnailOrphans(signal: AbortSignal) {
    if (!thumbnailCache.pruneOrphans || !thumbnailCache.keyFor) return
    const scannedAt = Date.now()
    const validKeys = new Set<string>()
    for (const [kind, root] of [['images', imagesDir], ['references', referencesDir]] as const) {
      signal.throwIfAborted()
      const directory = await fs.promises.opendir(root).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
      if (!directory) continue
      for await (const entry of directory) {
        signal.throwIfAborted()
        if (!entry.isFile() && !entry.isSymbolicLink()) continue
        const source = path.join(root, entry.name)
        try {
          const version = await thumbnailVersion(source)
          const key = `${kind}/${entry.name}`
          validKeys.add(thumbnailCache.keyFor(source, version, key))
          validKeys.add(thumbnailCache.keyFor(source, version, key, 'preview'))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    }
    await thumbnailCache.pruneOrphans(validKeys, signal, scannedAt)
  }

  const isThumbnailQueueBusy = (error: unknown) => error instanceof Error && /^Thumbnail (queue busy|background job superseded)$/.test(error.message)

  function startThumbnailWarmup() {
    thumbnailWarmup?.abort()
    const controller = new AbortController()
    thumbnailWarmup = controller
    const { signal } = controller
    const pause = (ms: number) => delay(ms, undefined, { signal, ref: false })
    void (async () => {
      // Give startup and the first foreground page a head start.
      await pause(400)
      const images = (await galleryRepository.listImages()).filter(image => !image.deletedAt)
      images.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      const filenames = new Set(images.map(image => sanitizeAssetFilename(image.filename)))
      for (const filename of filenames) {
        signal.throwIfAborted()
        if (!filename) continue
        const source = assetStorage.getImagePath(filename)
        const key = `images/${filename}`
        try {
          const version = await thumbnailVersion(source)
          if (await thumbnailCache.has?.(source, version, key)) continue
          // The cache only starts background encodes when no foreground job is running or queued.
          for (;;) {
            try {
              await thumbnailCache.warm(source, 'standard', signal, key, version)
              break
            } catch (error) {
              if (!isThumbnailQueueBusy(error)) throw error
              await pause(35)
            }
          }
          await pause(35)
        } catch {
          // Missing or undecodable originals do not prevent the rest of the library from warming.
          signal.throwIfAborted()
        }
      }
      if (thumbnailCache.pruneOrphans) {
        await writeCoordinator.run(() => pruneThumbnailOrphans(signal))
      }
    })().catch(error => {
      if (!signal.aborted) console.warn('[thumbnails] 启动预热失败', error)
    }).finally(() => {
      if (thumbnailWarmup === controller) thumbnailWarmup = undefined
    })
  }

  app.locals.startThumbnailWarmup = () => {
    thumbnailWarmupStopped = false
    startThumbnailWarmup()
    return () => {
      thumbnailWarmupStopped = true
      thumbnailWarmup?.abort()
    }
  }
  app.locals.finishStartedThumbnails = () => thumbnailCache.finishStarted?.()

  async function sendThumbnail(req: express.Request, res: express.Response, filePath: string, originalMediaType: string, key: string, size: ThumbnailSize = 'standard', version?: string) {
    const controller = new AbortController()
    const abort = () => {
      if (!res.writableEnded) controller.abort()
    }
    // IncomingMessage can close after a normally consumed request, before its response is sent.
    const onRequestClose = () => {
      if (!req.complete || req.socket.destroyed) abort()
    }
    req.once('close', onRequestClose)
    res.once('close', abort)
    try {
      if (res.destroyed) return
      const cached = await thumbnailCache.get(filePath, size, version, controller.signal, key)
      if (controller.signal.aborted) return
      // Private HTTP caches must also distinguish different credentials in the same browser.
      const mediaType = cached === filePath ? originalMediaType : rasterMimeType(cached)
      if (!mediaType) throw new Error('Unsupported thumbnail format')
      const headers = { 'Content-Type': mediaType }
      if (version !== undefined) res.vary('Cookie, Cf-Access-Jwt-Assertion, Authorization')
      await new Promise<void>((resolve, reject) => {
        res.sendFile(cached, {
          headers: version === undefined ? headers : { ...headers, 'Cache-Control': 'private, max-age=86400' },
        }, error => error ? reject(error) : resolve())
      })
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      req.off('close', onRequestClose)
      res.off('close', abort)
    }
  }

  async function sendProtectedAsset(
    req: express.Request,
    res: express.Response,
    kind: 'images' | 'references',
  ) {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const scope = requireSessionScope(req, res)
    if (!scope) return

    const filename = sanitizeAssetFilename(String(req.params.filename))
    if (!filename) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    const hasAccess = await verifyAssetOwnership(scope, kind, filename)
    if (!hasAccess) {
      res.status(404).json({ error: 'Not found' })
      return
    }

    const filePath = kind === 'images'
      ? assetStorage.getImagePath(filename)
      : assetStorage.getReferencePath(filename)

    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Not found' })
      return
    }

    let mediaType = rasterMimeType(filename)
    if (!mediaType) {
      // Legacy uploads sometimes used arbitrary client suffixes; serve them
      // only when the actual contents have been verified as a raster image.
      try {
        await validateIncomingImageSize(filePath)
        const { format } = await inspectIncomingImage(filePath)
        mediaType = `image/${format}`
      } catch {
        return res.status(404).json({ error: 'Not found' })
      }
    }

    if (req.query.thumbnail === 'true') {
      const key = `${kind}/${filename}`
      if (req.query.size !== undefined) {
        const size = req.query.size
        if (size !== 'preview' && size !== 'standard') return res.status(400).json({ error: '缩略图尺寸无效' })
        try {
          const version = req.query.v === undefined ? undefined : await thumbnailVersion(filePath)
          if (res.destroyed) return
          if (version !== undefined && req.query.v !== version) return res.status(409).json({ error: '图片版本已变化，请刷新图库' })
          return await sendThumbnail(req, res, filePath, mediaType, key, size, version)
        }
        catch (error) {
          if (res.headersSent || res.destroyed) throw error
          res.setHeader('Cache-Control', 'private, no-store')
          const busy = (error as NodeJS.ErrnoException).code === 'ENOENT'
            || isThumbnailQueueBusy(error)
          if (busy) res.setHeader('Retry-After', '1')
          return res.status(busy ? 503 : 422).json({ error: busy ? '缩略图正在准备，请重试' : '图片无法生成缩略图' })
        }
      }
      try { return await sendThumbnail(req, res, filePath, mediaType, key) } catch (error) {
        if (res.headersSent || res.destroyed) throw error
        // Original remains available when generation or cache delivery fails.
      }
    }
    res.sendFile(filePath, { headers: { 'Content-Type': mediaType } })
  }

  function cleanupUploadedFiles(files: Array<string | undefined>) {
    for (const filePath of files) {
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath)
      }
    }
  }

  app.get('/api/assets/images/:filename', async (req, res) => {
    await sendProtectedAsset(req, res, 'images')
  })

  app.get('/api/assets/references/:filename', async (req, res) => {
    await sendProtectedAsset(req, res, 'references')
  })

  app.use('/api/preferences', createPreferencesRouter(galleryRepository, writeCoordinator,
    () => generation.definitions,
    async (provider, model) => (await getGenerationModelStatuses(provider)).some(definition => definition.model === model && definition.available),
  ))
  app.use('/api/reference-library', createReferenceLibraryRouter({ repository: galleryRepository, storage: assetStorage, coordinator: writeCoordinator, canAccess: async (scope, kind, filename) => {
    return (kind === 'references' && referenceUploadReceipts.canClaim(scope, filename)) || await verifyAssetOwnership({ ...scope, ownerUserId: scope.ownerUserId || scope.userId }, kind, filename)
  } }))
  app.use('/api', createOrganizationRouter(galleryRepository, writeCoordinator, assetStorage, withArchiveWrite))

  async function computeGalleryState(images: readonly GalleryImage[]) {
    const versioned = await withThumbnailVersions(images)
    const trashCount = images.filter(image => image.deletedAt).length
    return {
      revision: createHash('sha256').update(JSON.stringify(versioned)).digest('hex'),
      count: images.length - trashCount,
      trashCount,
    }
  }
  type GalleryStateRefresh = {
    indexRevision: string
    directoryRevision: string
    expiresAt: number
    state: ReturnType<typeof computeGalleryState>
  }
  let galleryState: GalleryStateRefresh | undefined
  const galleryStateTtlMs = 60_000
  async function readDiskGalleryState(repository: JsonGalleryRepository) {
    const originalDirectory = path.dirname(assetStorage.getImagePath('gallery-state.png'))
    const directoryRevision = await fs.promises.stat(originalDirectory, { bigint: true })
      .then(stat => `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`)
      .catch(() => 'unavailable')
    const indexRevision = repository.galleryRevision()
    if (galleryState?.indexRevision === indexRevision && galleryState.directoryRevision === directoryRevision &&
        Date.now() < galleryState.expiresAt) return galleryState.state

    const snapshot = repository.readOnlyGallerySnapshot()
    const refresh: GalleryStateRefresh = {
      indexRevision: snapshot.galleryRevision,
      directoryRevision,
      expiresAt: Infinity,
      state: computeGalleryState(snapshot.images),
    }
    galleryState = refresh
    try {
      const state = await refresh.state
      // An in-place original edit doesn't change the parent directory's mtime.
      refresh.expiresAt = Date.now() + galleryStateTtlMs
      return state
    } catch (error) {
      if (galleryState === refresh) galleryState = undefined
      throw error
    }
  }

  app.get('/api/gallery/state', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const state = jsonRepository && assetStorage instanceof DiskAssetStorage
      ? await readDiskGalleryState(jsonRepository)
      : await computeGalleryState(await galleryRepository.listImages(scope))
    res.setHeader('Cache-Control', 'no-store')
    res.json(state)
  })

  app.get('/api/gallery/stats', async (req, res) => {
    const scope = requireSessionScope(req, res); if (!scope) return
    res.setHeader('Cache-Control', 'no-store')
    let images = await galleryRepository.listImages(scope)
    if (typeof req.query.group === 'string' && req.query.group) {
      const group = (await galleryRepository.readResources?.(scope))?.groups?.find(group => group.id === req.query.group)
      const ids = new Set(group?.imageIds)
      images = images.filter(image => ids.has(image.id))
    }
    const params = new URL(req.originalUrl, 'http://local').searchParams
    params.delete('assetType')
    res.json(galleryStatistics(filterStoredGalleryImages(images, galleryQueryFromParams(params))))
  })
  const galleryPages = new GalleryPaginationCache()
  app.get(['/api/images', '/api/v1/works', '/api/v1/recipes'], async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return

    const groupParam = typeof req.query.group === 'string' ? req.query.group.trim() : ''
    const resolveGroupFilter = (groups?: ReadOnlyGalleryResources['groups']) => {
      if (!groupParam) return { group: undefined, ambiguous: false }
      const byId = groups?.find(group => group.id === groupParam)
      if (byId) return { group: byId, ambiguous: false }
      const byNameMatches = (groups ?? []).filter(group => group.name === groupParam)
      if (byNameMatches.length > 1) return { group: undefined, ambiguous: true }
      return { group: byNameMatches[0], ambiguous: false }
    }
    if (groupParam) {
      const snapshotForGroup = jsonRepository?.readOnlyGallerySnapshot()
      const groupsForCheck = snapshotForGroup ? snapshotForGroup.resources.groups : (await galleryRepository.readResources?.(scope))?.groups
      if (resolveGroupFilter(groupsForCheck).ambiguous) {
        return res.status(409).json({ error: `存在多个同名收藏夹「${groupParam}」，请改用收藏夹 ID`, code: 'GROUP_AMBIGUOUS' })
      }
    }
    const activeImages = (images: readonly GalleryImage[], groups?: ReadOnlyGalleryResources['groups']) => {
      if (!groupParam) return images.filter(isAvailableWork)
      const { group } = resolveGroupFilter(groups)
      const ids = new Set(group?.imageIds)
      return images.filter(image => isAvailableWork(image) && ids.has(image.id))
    }
    const listActiveImages = async () => activeImages(await galleryRepository.listImages(scope),
      groupParam ? (await galleryRepository.readResources?.(scope))?.groups : undefined)
    const params = new URL(req.originalUrl, 'http://local').searchParams
    const v1 = isAgentApiV1(req)
    if (v1 && !params.has('pinFirst')) params.set('pinFirst', '0')
    if (!v1) params.delete('assetType')
    const fieldsParam = params.get('fields')
    const project = fieldsParam === 'compact'
      ? (items: GalleryImage[]) => items.map(galleryImageCompact)
      : v1
        ? (items: GalleryImage[]) => items.map(image => ({
            ...galleryImageSummary(image),
            ...(fieldsParam === 'full' ? { prompt: image.prompt } : {}),
          }))
        : fieldsParam === 'summary'
          ? (items: GalleryImage[]) => items.map(galleryImageSummary)
          : withThumbnailVersions
    if (v1 || req.query.limit !== undefined || req.query.cursor !== undefined) {
      const snapshot = jsonRepository?.readOnlyGallerySnapshot()
      const fallbackImages = snapshot ? [] : await listActiveImages()
      try {
        const page = snapshot
          ? galleryPages.page(snapshot.galleryRevision, JSON.stringify([scope.workspaceId, groupParam]),
            () => activeImages(snapshot.images, snapshot.resources.groups), params)
          : createGalleryPage(fallbackImages, params)
        return res.json({ ...page, items: await project(page.items) })
      } catch (error) {
        const message = error instanceof Error ? error.message : '分页请求无效'
        return res.status(message.includes('图库已变化') ? 409 : 400).json({ error: message })
      }
    }
    let images = await listActiveImages()
    if (params.get('pinFirst') === '0' || ['q', 'assetType', 'sort', 'model', 'source', 'from', 'to', 'pinned', 'inbox', 'group'].some(key => req.query[key] !== undefined)) {
      return res.json(await project(filterStoredGalleryImages(images, galleryQueryFromParams(params))))
    }
    const { tag, favorites } = req.query
    if (favorites === 'true') images = images.filter((image) => image.favorited)
    if (tag) images = images.filter((image) => image.tags.includes(tag as string))
    res.json(await project(images))
  })

  function assetUrl(kind: 'images' | 'references', filename: string) {
    return `/api/assets/${kind}/${encodeURIComponent(filename)}`
  }

  function matchWorkCode(works: GalleryImage[], reference: string) {
    const code = '#' + reference.replace(/^#/, '').toUpperCase()
    return { code, matches: works.filter(image => workCode(image.id) === code) }
  }

  async function resolveAvailableWork(req: express.Request<{ code: string }>, res: express.Response) {
    res.setHeader('Cache-Control', 'private, no-store')
    const scope = requireSessionScope(req, res)
    if (!scope) return

    const works = (await galleryRepository.listImages(scope)).filter(isAvailableWork)
    const { code, matches } = matchWorkCode(works, req.params.code)
    if (!matches.length) { res.status(404).json({ error: '找不到该图片编号' }); return }
    if (matches.length > 1) { res.status(409).json({ error: '该图片编号对应多个图库条目' }); return }
    return { scope, image: matches[0], code, works }
  }

  app.get('/api/gallery/works/by-code/:code', async (req, res) => {
    const found = await resolveAvailableWork(req, res)
    if (found) res.json({ id: found.image.id, prompt: found.image.prompt })
  })

  app.get<{ code: string }>(['/api/gallery/works/by-code/:code/context', '/api/v1/works/:code/context'], async (req, res) => {
    const found = await resolveAvailableWork(req, res)
    if (!found) return
    const { scope, image, code, works } = found
    const jobs = (await taskQueue.list(scope)).filter(job => job.result)
    const linked = jobs.filter(job => job.workAssetId === image.id)
    const legacy = linked.length ? [] : jobs.filter(job => !job.workAssetId && job.result?.filename === image.filename)
    const matches = linked.length ? linked : legacy
    const ambiguous = matches.length > 1 || (legacy.length > 0 && works.some(work => work.id !== image.id && work.filename === image.filename))
    const job = !ambiguous && matches.length === 1 && !matches[0].purgePending ? matches[0] : undefined
    const input = job?.input
    res.json({
      id: image.id,
      workCode: code,
      prompt: image.prompt,
      notes: assetNotes(image),
      imageUrl: assetUrl('images', image.filename),
      generationTask: job && input ? { id: job.id, input: publicGenerationInput(input) } : null,
      generationTaskIssue: job ? undefined : ambiguous ? 'ambiguous' : 'unavailable',
      references: image.referenceImages.map((filename, index) => ({
        filename,
        url: assetUrl('references', filename),
        note: image.referenceNotes?.[index],
      })),
    })
  })

  app.get('/api/images/:id/download', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return

    const image = (await galleryRepository.listImages(scope)).find(image => image.id === req.params.id && isAvailableWork(image))
    const filename = image && sanitizeAssetFilename(image.filename)
    const notFound = () => res.status(404).json({ error: '条目或原图不存在' })
    if (!image || !filename) return notFound()

    const sourcePath = assetStorage.getImagePath(filename)
    try {
      if (!(await fs.promises.stat(sourcePath)).isFile()) return notFound()
      // Automatic downloads probe the protected URL without encoding the same image twice.
      const jpeg = req.method === 'HEAD' ? undefined : await encodeWorkJpeg(sourcePath, { workCode: workCode(image.id) })
      res.set({
        'Content-Type': 'image/jpeg',
        'Content-Disposition': `attachment; filename="${formatWorkJpegFilename(image)}"`,
        'Cache-Control': 'private, no-store',
      })
      return jpeg ? res.send(jpeg) : res.end()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || !fs.existsSync(sourcePath)) return notFound()
      throw error
    }
  })

  app.get('/api/images/:id', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const image = (await galleryRepository.listImages(scope)).find(image => image.id === req.params.id && isAvailableWork(image))
    if (!image) return res.status(404).json({ error: '条目不存在或已移入回收站' })
    res.json((await withThumbnailVersions([image]))[0])
  })

  mutations.patch('/api/images/:id', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return

    const images = await galleryRepository.listImages(scope)
    const index = images.findIndex((image) => image.id === req.params.id && isAvailableWork(image))
    if (index === -1) return res.status(404).json({ error: 'Not found' })

    if (req.body?.expectedVersion !== undefined && (!Number.isInteger(req.body.expectedVersion) || req.body.expectedVersion < 0)) return res.status(400).json({ error: '版本号无效' })
    if (req.body?.expectedVersion !== undefined && req.body.expectedVersion !== (images[index].version || 0)) return res.status(409).json({ error: '条目已在其他窗口更新。你的草稿仍保留，请刷新条目后再决定如何保存。', current: images[index] })
    const pickedUpdates = pickGalleryImageUpdates(req.body)
    if (pickedUpdates.error) {
      return res.status(400).json({ error: pickedUpdates.error })
    }

    const nextImages = [...images]
    nextImages[index] = {
      ...nextImages[index],
      ...pickedUpdates.updates,
      version: (images[index].version || 0) + 1,
      updatedAt: new Date().toISOString(),
    }
    await galleryRepository.saveImages(nextImages, scope)
    res.json((await withThumbnailVersions([nextImages[index]]))[0])
  })

  archiveDeletion('/api/images/:id', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const images = await galleryRepository.listImages(scope)
    const image = images.find(item => item.id === req.params.id)
    if (!image) return res.status(404).json({ error: 'Not found' })
    if (image.deletedAt) return res.json({ ok: true, version: image.version ?? 0, moved: false })
    const now = new Date().toISOString()
    const version = (image.version ?? 0) + 1
    await galleryRepository.saveImages(images.map(item => item.id === image.id ? { ...item, deletedAt: now, updatedAt: now, version } : item), scope)
    res.json({ ok: true, version, moved: true })
  })

  app.get('/api/trash', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const items = (await galleryRepository.listImages(scope)).flatMap(image => {
      if (!image.deletedAt) return []
      const time = Date.parse(image.deletedAt)
      return [{ item: { ...image, deletedAt: image.deletedAt, version: image.version ?? 0 }, time: Number.isFinite(time) ? time : -Infinity }]
    })
    items.sort((a, b) => {
      if (a.time !== b.time) return b.time - a.time
      return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0
    })
    res.setHeader('Cache-Control', 'no-store')
    res.json(await withThumbnailVersions(items.map(({ item }) => item), true))
  })

  function trashPrecondition(image: GalleryImage | undefined, expectedVersion: unknown) {
    if (expectedVersion === undefined) return
    if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
      return { status: 400, error: '版本号无效' }
    }
    if (!image) return { status: 404, error: '条目不存在', code: 'TRASH_NOT_FOUND' }
    if (!image.deletedAt) return { status: 409, error: '条目已不在回收站', code: 'TRASH_NOT_DELETED' }
    if ((image.version ?? 0) !== expectedVersion) return { status: 409, error: '回收站条目已变化，请重新确认后再操作', code: 'TRASH_VERSION_CONFLICT' }
  }

  mutations.post('/api/trash/:id/restore', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const images = await galleryRepository.listImages(scope)
    const image = images.find(item => item.id === req.params.id)
    const conflict = trashPrecondition(image, req.body?.expectedVersion)
    if (conflict) {
      const { status, ...body } = conflict
      return res.status(status).json(body)
    }
    if (!image) return res.status(404).json({ error: '条目不存在' })
    if (image.purgePending) return res.status(409).json({ error: '已开始永久清理，请重试清理；如需恢复请使用备份', code: 'TRASH_PURGE_PENDING' })
    if (!image.deletedAt) return res.json((await withThumbnailVersions([image]))[0])
    const restored = { ...image, version: (image.version ?? 0) + 1, updatedAt: new Date().toISOString() }
    delete restored.deletedAt
    await galleryRepository.saveImages(images.map(item => item.id === image.id ? restored : item), scope)
    archive.wake()
    res.json((await withThumbnailVersions([restored]))[0])
  })

  archiveDeletion('/api/trash/:id', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    if (req.body?.confirm !== true) return res.status(400).json({ error: '请明确确认永久删除' })
    const images = await galleryRepository.listImages(scope)
    const image = images.find(item => item.id === req.params.id)
    const conflict = trashPrecondition(image, req.body?.expectedVersion)
    if (conflict) {
      const { status, ...body } = conflict
      return res.status(status).json(body)
    }
    if (!image) return res.json({ ok: true })
    if (!image.deletedAt) return res.status(409).json({ error: '请先将条目移入回收站' })
    const remainingImages = images.filter(item => item.id !== image.id)
    const resources = await galleryRepository.readResources?.(scope)
    const resourceReferences = resourceFiles(resources)
    const groups = resources?.groups || []
    const cleanedGroups = pruneCollectionMembers(groups, new Set(remainingImages.map(item => item.id)), new Date().toISOString())
    const groupsChanged = cleanedGroups.some((group, index) => group !== groups[index])
    if (groupsChanged && !galleryRepository.saveImagesAndGroups) {
      return res.status(503).json({ error: '当前存储不支持同时清理图库与收藏夹' })
    }
    // 持久化不可恢复状态后才开始清文件；失败保留条目，让用户看到并重试清理。
    if (!image.purgePending) {
      await galleryRepository.saveImages(images.map(item => item.id === image.id ? { ...item, purgePending: true, version: (item.version ?? 0) + 1, updatedAt: new Date().toISOString() } : item), scope)
    }
    if (!isImageFilenameReferenced(remainingImages, image.filename) && !resourceReferences.images.has(image.filename)) {
      await assetStorage.deleteImage(image.filename)
    }
    for (const filename of uniqueFilenames(image.referenceImages).filter(filename => !isReferenceFilenameReferenced(remainingImages, filename) && !resourceReferences.references.has(filename))) {
      await assetStorage.deleteReferences([filename])
    }
    if (groupsChanged) await galleryRepository.saveImagesAndGroups!(remainingImages, cleanedGroups, scope)
    else await galleryRepository.saveImages(remainingImages, scope)
    res.json({ ok: true })
  })

  async function saveGalleryCopy(
    res: express.Response, scope: GenerationTaskScope, sourceReference: string,
    { legacyRecipe = false, v1Copy = false, updates }: {
      legacyRecipe?: boolean
      v1Copy?: boolean
      updates?: Partial<GalleryImage>
    } = {},
  ) {
    const images = await galleryRepository.listImages(scope)
    const byId = images.find(image => image.id === sourceReference && isAvailableWork(image))
    const matches = !byId && v1Copy ? matchWorkCode(images.filter(isAvailableWork), sourceReference).matches : []
    if (matches.length > 1) return res.status(409).json({ error: '该图片编号对应多个图库条目' })
    const source = byId ?? matches[0]
    if (!source) return res.status(404).json({ error: '来源条目不存在或已移入回收站' })

    const copy = { ...createRecipeFromImage(source, legacyRecipe ? 'recipe' : 'work'), ...updates }
    if (v1Copy && source.sourceAssetId !== undefined) copy.sourceAssetId = source.sourceAssetId
    await galleryRepository.saveImages([copy, ...images], scope)
    warmImageThumbnail(copy.filename)
    res.json(legacyRecipe && updates ? publicRecipe(copy) : withWorkCode(copy))
  }

  mutations.post(['/api/images/:id/copy', '/api/images/:id/recipe'], async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (scope) await saveGalleryCopy(res, scope, String(req.params.id), { legacyRecipe: /\/recipe\/?$/i.test(req.path) })
  })

  app.post<{ code: string }>('/api/v1/works/:code/copy', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    if (req.is('application/json') === false ||
        (req.body !== undefined && (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body)))) {
      return res.status(400).json({ error: 'Copy metadata must be a JSON object' })
    }
    const { title, tags, sourceType } = req.body ?? {}
    const metadata = galleryEntryMetadata(title, tags, sourceType)
    if (metadata.error) return res.status(400).json({ error: metadata.error })
    await writeCoordinator.run(() => saveGalleryCopy(res, scope, req.params.code, { v1Copy: true, updates: metadata.updates }))
  })

  // Legacy name: JSON copies a gallery entry; multipart uploads one directly.
  app.post('/api/v1/recipes', async (req, res, next) => {
    if (req.is('multipart/form-data')) return next()
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const { workId, title, tags, sourceType } = req.body ?? {}
    if (typeof workId !== 'string' || !workId) return res.status(400).json({ error: 'workId is required' })
    const metadata = galleryEntryMetadata(title, tags, sourceType)
    if (metadata.error) return res.status(400).json({ error: metadata.error })
    await writeCoordinator.run(() => saveGalleryCopy(res, scope, workId, { legacyRecipe: true, updates: metadata.updates }))
  })

  const uploadOptions = {
    // Busboy rejects at equality; the actual inclusive limit is checked after intake.
    limits: { fileSize: PNG_INPUT_MAX_BYTES + 1 },
    fileFilter: (_req: express.Request, file: Express.Multer.File, callback: multer.FileFilterCallback) => {
      if (!isSupportedImageMimeType(file.mimetype)) {
        callback(new ImageIntakeError('仅支持 JPG、PNG、WebP 图片'))
        return
      }

      callback(null, true)
    },
  }

  const stageImageFilename = () => `${randomUUID()}.tmp`
  const stageReferenceFilename = () => `ref_${stageImageFilename()}`
  const uploadImage = multer({
    storage: uploadDiskStorage(assetStorage.getImagesDir(), stageImageFilename),
    ...uploadOptions,
  })
  const uploadReferences = multer({
    storage: uploadDiskStorage(assetStorage.getReferencesDir(), stageReferenceFilename),
    ...uploadOptions,
    limits: { ...uploadOptions.limits, fields: 2, fieldSize: 256, fieldNameSize: 32, parts: 19 },
  })
  const stageReferenceAppend = multer({
    storage: uploadDiskStorage(assetStorage.getReferencesDir(), stageReferenceFilename),
    ...uploadOptions,
  })
  const uploadGeminiImport = multer({
    storage: uploadDiskStorage(
      file => file.fieldname === 'references' ? assetStorage.getReferencesDir() : assetStorage.getImagesDir(),
      file => file.fieldname === 'references' ? stageReferenceFilename() : stageImageFilename(),
    ),
    ...uploadOptions,
  })

  function postUpload(
    route: string | string[],
    parse: express.RequestHandler,
    handle: (
      req: express.Request,
      res: express.Response,
      scope: ReturnType<typeof sessionScope>,
      keepFiles: () => void,
    ) => Promise<unknown>,
    localOnly = false,
  ) {
    app.post(route, (req, res, next) => {
      if (!requireSessionScope(req, res)) return
      if (localOnly && !isLocalEntry(req)) {
        res.status(401).json({ error: 'Gemini 网页扩展导入第一版仅支持 personal 本地入口' })
        return
      }
      next()
    }, uploadRateLimiter, handleDiskUpload(parse, (req, res, keepFiles) =>
      handle(req, res, sessionScope(req.authSession!), keepFiles),
    ))
  }

  postUpload(['/api/images', '/api/v1/recipes', '/api/v1/works/import'], uploadImage.single('image'), async (req, res, scope, keepFiles) => {
    if (!req.file) return res.status(400).json({ error: 'No image file' })
    const recipe = /^\/api\/v1\/recipes\/?$/i.test(req.path)
    const importing = /^\/api\/v1\/works\/import\/?$/i.test(req.path)
    const directImport = recipe || importing
    const body = req.body ?? {}
    if (importing && Object.keys(body).some(field => !['prompt', 'title', 'tags', 'sourceType'].includes(field))) {
      return res.status(400).json({ error: 'Only prompt, title, tags and sourceType are accepted alongside the image upload' })
    }
    if (directImport && (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > MAX_PROMPT_LENGTH)) {
      return res.status(400).json({ error: 'A nonempty prompt of at most 20000 characters is required' })
    }
    const invalidField = ['prompt', 'title', 'category', 'tags', 'createdAt']
      .find(field => body[field] !== undefined && typeof body[field] !== 'string')
    if (invalidField) {
      return res.status(400).json({ error: `${invalidField} 必须是单个文本字段` })
    }
    const { prompt = '', tags: rawTags = '[]', createdAt } = body
    const uploadRequestId: unknown = directImport ? undefined : body.uploadRequestId
    if (uploadRequestId !== undefined && (typeof uploadRequestId !== 'string' || !/^[!-~]{1,128}$/.test(uploadRequestId))) {
      return res.status(400).json({ error: '上传请求标识无效' })
    }
    let tags: unknown
    try { tags = JSON.parse(rawTags) } catch { /* Invalid tags are rejected below. */ }
    if (!Array.isArray(tags) || !tags.every(tag => typeof tag === 'string')) {
      return res.status(400).json({ error: 'tags 必须是 JSON 字符串数组' })
    }
    const metadata = directImport ? galleryEntryMetadata(body.title, tags, body.sourceType) : undefined
    if (metadata?.error) return res.status(400).json({ error: metadata.error })

    const [{ width, height }] = await normalizeIncomingPngFiles([req.file])

    const entry: GalleryImage = {
      id: randomUUID(),
      filename: req.file.filename,
      prompt,
      referenceImages: [],
      tags,
      favorited: false,
      createdAt: (!directImport && createdAt) || new Date().toISOString(),
      width,
      height,
      assetType: recipe ? 'recipe' : 'work',
      ...(uploadRequestId ? { uploadRequestId } : {}),
      ...metadata?.updates,
    }

    const saved = await writeCoordinator.run(async () => {
      const images = await galleryRepository.listImages(scope)
      const previous = uploadRequestId && images.find(image => image.uploadRequestId === uploadRequestId)
      if (previous) return previous
      await assetStorage.finalizeImage(entry.filename)
      images.unshift(entry)
      await galleryRepository.saveImages(images, scope)
      keepFiles()
      return entry
    })
    if (saved === entry) warmImageThumbnail(saved.filename)
    res.json(recipe ? publicRecipe(saved) : withWorkCode(saved))
  })

  postUpload(
    '/api/external/gemini-web/import',
    uploadGeminiImport.fields([
      { name: 'image', maxCount: 1 },
      { name: 'references', maxCount: 14 },
    ]),
    async (req, res, scope, keepFiles) => {
      const files = req.files as Record<string, Express.Multer.File[]> | undefined
      const imageFile = files?.image?.[0]
      const referenceFiles = files?.references ?? []
      if (!imageFile) {
        return res.status(400).json({ error: 'No image file' })
      }

      const rawMetadata = req.body?.metadata
      if (rawMetadata !== undefined && typeof rawMetadata !== 'string') {
        return res.status(400).json({ error: 'metadata 必须是单个文本字段' })
      }
      const metadata = parseGeminiImportMetadata(rawMetadata)
      if (!metadata.prompt) {
        return res.status(400).json({ error: '请提供提示词' })
      }

      if ((metadata.sourceUrl && !isSafeSourceUrl(metadata.sourceUrl))
        || (metadata.capturedAt && !Number.isFinite(Date.parse(metadata.capturedAt)))) {
        return res.status(400).json({ error: '来源网址或采集时间无效' })
      }
      if (metadata.requestId && !/^[\w-]{1,128}$/.test(metadata.requestId)) {
        return res.status(400).json({ error: '导入请求标识无效' })
      }
      const originalContentHash = sha256(await fs.promises.readFile(imageFile.path))
      const originalReferenceHashes = await Promise.all(referenceFiles.map(async file => sha256(await fs.promises.readFile(file.path))))
      const importFingerprint = createHash('sha256').update(JSON.stringify({contentHash:originalContentHash,referenceHashes:originalReferenceHashes,prompt:metadata.prompt,assetType:metadata.assetType,tags:metadata.tags,sourceUrl:metadata.sourceUrl,capturedAt:metadata.capturedAt})).digest('hex')
      const prepare = async () => {
        const imageType = imageFile.mimetype
        const referenceTypes = referenceFiles.map(file => file.mimetype)
        const [{ width, height }] = await normalizeIncomingPngFiles([imageFile, ...referenceFiles])
        // Renaming a staged file leaves the hash unchanged; only PNG conversion changes its bytes.
        const contentHash = imageFile.mimetype === imageType ? originalContentHash : sha256(await fs.promises.readFile(imageFile.path))
        const referenceHashes = await Promise.all(referenceFiles.map(async (file, index) => file.mimetype === referenceTypes[index]
          ? originalReferenceHashes[index] : sha256(await fs.promises.readFile(file.path))))
        return { width, height, contentHash, referenceHashes }
      }
      // A competing request may have committed while this one was preparing;
      // an existing receipt/conflict still takes precedence over validation.
      const prepared = await prepare().then(value => ({ value }), (error: unknown) => ({ error }))
      const entry = await writeCoordinator.run(async () => {
        const images = await galleryRepository.listImages(scope)
        const previous = metadata.requestId ? images.find(image=>image.importRequestId===metadata.requestId) : metadata.capturedAt ? images.find(image=>image.importFingerprint===importFingerprint) : undefined
        if (previous) {
          if(previous.importFingerprint!==importFingerprint) res.status(409).json({error:'同一导入标识对应不同内容，请重新打开保存面板'})
          else if(previous.deletedAt) res.status(409).json({error:'这次导入的记录已在回收站，请先恢复或重新打开面板另存'})
          else res.json(previous)
          return
        }
        if ('error' in prepared) throw prepared.error
        const { width, height, contentHash, referenceHashes } = prepared.value
        if (metadata.checkDuplicates && !metadata.allowDuplicate) {
          const candidates = await importCandidates(images, { imageHash: contentHash, referenceHashes, prompt: metadata.prompt, sourceUrl: metadata.sourceUrl }, assetStorage)
          if (candidates.length) {
            res.json({ requiresConfirmation: true, candidates })
            return
          }
        }

        const referenceFilenames = referenceFiles.map((file) => file.filename)

        const entry: GalleryImage = {
          id: randomUUID(),
          filename: imageFile.filename,
          prompt: metadata.prompt,
          referenceImages: referenceFilenames,
          tags: metadata.tags,
          favorited: false,
          createdAt: metadata.capturedAt ? new Date(metadata.capturedAt).toISOString() : new Date().toISOString(),
          width,
          height,
          assetType: metadata.assetType,
          contentHash, referenceHashes, importFingerprint, ...(metadata.requestId ? {importRequestId:metadata.requestId} : {}),
          sourceFile: 'gemini-web', sourceType: 'gemini-web',
          ...(metadata.sourceUrl ? { sourceUrl: metadata.sourceUrl } : {}),
          capturedAt: metadata.capturedAt ? new Date(metadata.capturedAt).toISOString() : new Date().toISOString(),
        }

        await assetStorage.finalizeImage(entry.filename)
        await assetStorage.finalizeReferences(referenceFilenames)
        images.unshift(entry)
        await galleryRepository.saveImages(images, scope)
        keepFiles()
        return entry
      })
      if (entry) {
        warmImageThumbnail(entry.filename)
        res.json(withWorkCode(entry))
      }
    },
    true,
  )

  app.use('/api/images', (req, res, next) => {
    if (req.method === 'PUT' && /^\/[^/]+\/references$/.test(req.path)) uploadRateLimiter(req, res, next)
    else next()
  }, createImageReferencesRouter({ galleryRepository, assetStorage, writeCoordinator }))

  postUpload('/api/images/:id/references', stageReferenceAppend.array('references', 10), async (req, res, scope, keepFiles) => {
    const uploadedFiles = (req.files ?? []) as Express.Multer.File[]
    const headerKey = req.get('x-idempotency-key')
    const formKey: unknown = req.body?.idempotencyKey
    const key = headerKey ?? formKey
    if ((key !== undefined && (typeof key !== 'string' || !/^[!-~]{1,128}$/.test(key)))
      || (headerKey !== undefined && formKey !== undefined && headerKey !== formKey)) {
      return res.status(400).json({ error: '幂等请求标识无效或不一致' })
    }

    const prepared = await normalizeIncomingPngFiles(uploadedFiles).then(() => undefined, (error: unknown) => ({ error }))
    return writeCoordinator.run(async () => {
      type ReferenceAppendEntry = GalleryImage & { referenceAppendReceipts?: string[] }
      const images: ReferenceAppendEntry[] = await galleryRepository.listImages(scope)
      const index = images.findIndex(item => item.id === req.params.id && isAvailableWork(item))
      if (index === -1) {
        return res.status(404).json({ error: 'Not found' })
      }

      const { referenceAppendReceipts = [], ...image } = images[index]
      const receipt = typeof key === 'string' ? sha256(Buffer.from(JSON.stringify([image.id, key]))) : undefined
      // This handler runs under the write coordinator. Persist the receipt with the
      // append so a concurrent retry or a restart cannot publish the files again.
      if (receipt && referenceAppendReceipts.includes(receipt)) {
        return res.json(withWorkCode(image))
      }

      if (uploadedFiles.length === 0) return res.status(400).json({ error: 'No files' })
      if (prepared) throw prepared.error
      const filenames = uploadedFiles.map(file => file.filename)
      await assetStorage.finalizeReferences(filenames)
      const referenceImages = [...image.referenceImages, ...filenames]
      const updated = {
        ...image, referenceImages, referenceHashes: await hashGalleryReferences(referenceImages, assetStorage),
        ...(image.referenceNotes ? { referenceNotes: referenceImages.map((_, index) => image.referenceNotes?.[index] ?? '') } : {}),
        version: (image.version ?? 0) + 1, updatedAt: new Date().toISOString(),
      }
      images[index] = { ...images[index], ...updated }
      if (receipt) images[index].referenceAppendReceipts = [...referenceAppendReceipts, receipt]
      await galleryRepository.saveImages(images, scope)
      keepFiles()
      res.json(withWorkCode(updated))
    })
  })

  app.post('/api/import', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return

    if (!allowServerSideImport) {
      return res.status(403).json({ error: '当前运行模式不允许读取服务器本机路径' })
    }

    const { markdownPath, vaultImagesPath } = req.body ?? {}
    if (typeof markdownPath !== 'string' || !markdownPath || typeof vaultImagesPath !== 'string' || !vaultImagesPath) {
      return res.status(400).json({ error: 'markdownPath and vaultImagesPath required' })
    }

    let note: string
    try {
      note = fs.realpathSync(markdownPath)
      if (!fs.statSync(note).isFile()) throw new Error('Not a file')
    } catch {
      return res.status(404).json({ error: `File not found: ${markdownPath}` })
    }
    let root: string
    try {
      root = fs.realpathSync(vaultImagesPath)
      if (!fs.statSync(root).isDirectory()) throw new Error('Not a directory')
    } catch {
      return res.status(400).json({ error: '附件目录不存在或不可用' })
    }

    const entries = parseObsidianMarkdown(fs.readFileSync(note, 'utf-8'))
    const sourceFile = path.basename(note)
    type StagedFile = { path: string; filename: string; mimetype: string; size: number }
    type StagedEntry = GalleryImage & { contentHash: string }
    const staged: StagedFile[] = []
    const published = new Set<string>()
    const missingImages: Array<{ line: number; prompt: string; imageFilename?: string }> = []
    const candidates = new Map<string, {
      prompt: string
      originalHash: string
      prepared: { entry: StagedEntry } | { error: unknown }
    }>()

    try {
      for (const { prompt, imageFilename, line } of entries) {
        const attachment = imageFilename ? await readObsidianAttachment(root, imageFilename) : undefined
        if (!attachment) {
          missingImages.push({ line, prompt: prompt.slice(0, 100), imageFilename })
          continue
        }
        const { buffer, width, height, format } = attachment
        const originalHash = sha256(buffer)
        const importFingerprint = sha256(Buffer.from(JSON.stringify(['obsidian', note, prompt, originalHash])))
        if (candidates.has(importFingerprint)) continue

        const filename = randomUUID() + rasterExtension(format)
        const file = { filename, path: assetStorage.getImagePath(filename), mimetype: `image/${format}`, size: buffer.length }
        const prepare = async (): Promise<StagedEntry> => {
          staged.push(file)
          await fs.promises.writeFile(file.path, buffer, { flag: 'wx' })
          await normalizeIncomingPngFiles([file])
          const contentHash = file.filename === filename ? originalHash : sha256(await fs.promises.readFile(file.path))
          return {
            id: randomUUID(), filename: file.filename, prompt, referenceImages: [], tags: [], favorited: false,
            createdAt: new Date().toISOString(), width, height, assetType: 'recipe', sourceFile, contentHash, importFingerprint,
          }
        }
        // A legacy duplicate can be skipped even if its new copy cannot be normalized.
        const prepared = await prepare().then(entry => ({ entry }), (error: unknown) => ({ error }))
        candidates.set(importFingerprint, { prompt, originalHash, prepared })
      }

      const importedImages = await writeCoordinator.run(async () => {
        const images = await galleryRepository.listImages(scope)
        const known = new Set(images.map(image => image.importFingerprint))
        const legacyImages = images.filter(image => image.sourceFile === sourceFile && !image.importFingerprint)
        const legacyHashes = new Map<string, Set<string>>()
        const imported: GalleryImage[] = []
        for (const [fingerprint, { prompt, originalHash, prepared }] of candidates) {
          if (known.has(fingerprint)) continue

          // Old imports recorded only the note's basename. Require the
          // complete prompt and matching stored bytes before skipping a duplicate.
          let hashes = legacyHashes.get(prompt)
          if (!hashes) {
            hashes = new Set()
            for (const image of legacyImages.filter(image => image.prompt === prompt)) {
              const bytes = await fs.promises.readFile(assetStorage.getImagePath(image.filename)).catch(() => undefined)
              if (bytes) hashes.add(sha256(bytes))
            }
            legacyHashes.set(prompt, hashes)
          }
          if (hashes.has(originalHash)) continue
          if ('error' in prepared) throw prepared.error
          if (!hashes.has(prepared.entry.contentHash)) imported.push(prepared.entry)
        }

        if (imported.length) {
          try {
            for (const entry of imported) await assetStorage.finalizeImage(entry.filename)
            await galleryRepository.saveImages([...images, ...imported], scope)
          } catch (error) {
            await Promise.allSettled(imported.map(entry => assetStorage.deleteImage(entry.filename)))
            throw error
          }
          for (const entry of imported) published.add(entry.filename)
        }
        return imported
      })

      for (const entry of importedImages) warmImageThumbnail(entry.filename)
      const skipped = entries.length - importedImages.length
      res.json({ imported: importedImages.length, skipped, total: entries.length, duplicateSkipped: skipped - missingImages.length, missingImages })
    } finally {
      cleanupUploadedFiles(staged.filter(file => !published.has(file.filename)).map(file => file.path))
    }
  })

  async function collectExpiredReferenceUploads() {
    try {
      await referenceUploadReceipts.collectExpired(writeCoordinator, (scope, filename) =>
        verifyAssetOwnership({ ...scope, ownerUserId: scope.ownerUserId || scope.userId }, 'references', filename))
    } catch {
      console.warn('[reference-upload] 未能清理过期上传回执，将稍后重试')
    }
  }

  app.post(['/api/references/upload', '/api/v1/references/upload'], (req, res, next) => {
    if (requireSessionScope(req, res)) next()
  }, uploadRateLimiter, boundReferenceUpload(uploadReferences.array('references', 16)), async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const uploadedFiles = (req.files ?? []) as Express.Multer.File[]
    const header = req.get('Idempotency-Key')
    const field: unknown = req.body?.uploadKey
    const key = header ?? field
    if ((key !== undefined && (typeof key !== 'string' || !/^[!-~]{1,128}$/.test(key))) ||
        (header !== undefined && field !== undefined && header !== field)) {
      cleanupUploadedFiles(uploadedFiles.map(file => file.path))
      return res.status(400).json({ error: '幂等请求标识无效或不一致' })
    }

    let filenames: string[] | undefined
    let published = false
    let finalizing = false
    try {
      filenames = referenceUploadReceipts.filenamesFor(scope, key)
      if (!filenames && uploadedFiles.length) {
        await normalizeIncomingPngFiles(uploadedFiles)
        const prepared = uploadedFiles.map(file => file.filename)
        finalizing = true
        await assetStorage.finalizeReferences(prepared)

        filenames = await writeCoordinator.run(async () => {
          // Concurrent retries can both finish intake; only one may publish.
          const previous = referenceUploadReceipts.filenamesFor(scope, key)
          if (previous) return previous
          referenceUploadReceipts.record(scope, key, prepared)
          published = true
          return prepared
        })
      }
    } finally {
      if (!published) {
        if (finalizing) await assetStorage.deleteReferences(uploadedFiles.map(file => file.filename))
        else cleanupUploadedFiles(uploadedFiles.map(file => file.path))
      }
    }
    await collectExpiredReferenceUploads()
    if (!filenames) return res.status(400).json({ error: 'No files' })
    res.json({ filenames })
  })

  app.post('/api/v1/references/from-work', uploadRateLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const rawCode = typeof req.body?.workCode === 'string' ? req.body.workCode.trim() : ''
    const source = req.body?.source === undefined ? 'image' : req.body.source
    if (!rawCode || (source !== 'image' && source !== 'reference')) {
      return res.status(400).json({ error: '请提供有效的 workCode 和 source（image 或 reference）', code: 'INVALID_REFERENCE_SOURCE' })
    }
    const code = '#' + rawCode.replace(/^#/, '').toUpperCase()
    const works = (await galleryRepository.listImages(scope)).filter(isAvailableWork)
    const matches = works.filter(image => workCode(image.id) === code)
    if (!matches.length) return res.status(404).json({ error: '找不到该图片编号', code: 'WORK_NOT_FOUND' })
    if (matches.length > 1) return res.status(409).json({ error: '该图片编号对应多个图库条目', code: 'WORK_AMBIGUOUS' })
    const image = matches[0]

    if (source === 'reference') {
      const refIndex = Number(req.body?.referenceIndex)
      if (!Number.isInteger(refIndex) || refIndex < 1 || refIndex > image.referenceImages.length) {
        return res.status(400).json({
          error: `参考图序号无效（该作品共有 ${image.referenceImages.length} 张参考图）`,
          code: 'INVALID_REFERENCE_INDEX',
        })
      }
      const refFilename = image.referenceImages[refIndex - 1]
      if (!sanitizeAssetFilename(refFilename) || !fs.existsSync(assetStorage.getReferencePath(refFilename))) {
        return res.status(404).json({ error: '参考图文件不存在', code: 'REFERENCE_UNAVAILABLE' })
      }
      return res.json({
        filename: refFilename,
        workCode: code,
        source: 'reference',
        referenceIndex: refIndex,
        ...(image.referenceNotes?.[refIndex - 1] !== undefined ? { note: image.referenceNotes[refIndex - 1] } : {}),
      })
    }

    const imageFilename = sanitizeAssetFilename(image.filename)
    if (!imageFilename) return res.status(404).json({ error: '作品原图不存在', code: 'IMAGE_UNAVAILABLE' })
    const sourcePath = assetStorage.getImagePath(imageFilename)
    if (!fs.existsSync(sourcePath)) return res.status(404).json({ error: '作品原图不存在', code: 'IMAGE_UNAVAILABLE' })

    const ext = path.extname(imageFilename).toLowerCase() || '.png'
    const h = createHash('sha256').update(`${scope.workspaceId}:${imageFilename}`).digest('hex')
    const deterministicUuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
    const destFilename = `ref_${deterministicUuid}${ext}`
    const destPath = assetStorage.getReferencePath(destFilename)
    let created = false
    let published = false
    try {
      await fs.promises.mkdir(path.dirname(destPath), { recursive: true })
      if (!fs.existsSync(destPath)) {
        await fs.promises.copyFile(sourcePath, destPath)
        created = true
        await assetStorage.finalizeReferences([destFilename])
      }
      await writeCoordinator.run(async () => {
        if (!referenceUploadReceipts.canClaim(scope, destFilename)) {
          referenceUploadReceipts.record(scope, undefined, [destFilename])
        }
        published = true
      })
    } catch (error) {
      if (created && !published) await Promise.resolve(assetStorage.deleteReferences([destFilename])).catch(() => {})
      throw error
    }
    await collectExpiredReferenceUploads()
    return res.json({ filename: destFilename, workCode: code, source: 'image' })
  })

  const receipts = generationTaskReceipts(dataFile, assetStorage)
  const taskQueue = new GenerationTaskQueue({
    repository: galleryRepository, coordinator: writeCoordinator,
    readReceipt: receipts.read, removeReceipt: receipts.remove,
    maxConcurrentByProvider: { google: 1, demo: 1, 'qwen-local': 1, 'krea-local': 1 },
    resumable: hasOriginalResult,
    retryDelayMs: generationRetryBaseDelayMs === undefined ? undefined
      : retryCount => Math.min(generationRetryBaseDelayMs * 2 ** Math.max(0, retryCount - 1), 10 * 60_000),
    execute: async (job, control) => {
      const { input } = job
      if (isRetiredSeedreamRequest(input.provider, input.model, input.imageSize)) {
        throw new TaskError('此任务使用已下线的 Seedream 模型或分辨率，可另开草稿后提交 5.5')
      }
      if (!isImageGenerationProviderName(input.provider)) throw new TaskError(RETIRED_GENERATION_PROVIDER_MESSAGE)
      const { model, provider: providerName } = input
      const provider = providerName === 'demo' && !enableDemoProvider
        ? undefined
        : generation.modelProviders[imageGenerationModelKey(providerName, model)]
      if (!provider) throw new TaskError('服务器未配置该模型，请调整草稿后重新提交', 503, false, false, { category: 'auth', message: '服务器未配置该模型，请调整草稿后重新提交', retryable: false, uncertain: false })
      const references: ReferenceImageForGeneration[] = []
      // Legacy v1 source-size verification still needs its original reference; v2 has a frozen canvas.
      const recoveringOriginalResult = hasOriginalResult(job) && (input.provider !== 'qwen-local' || input.execution?.workflowVersion === 'qwen21-v2')
      for (const filename of recoveringOriginalResult ? [] : input.referenceFilenames) {
        try {
          const data = await fs.promises.readFile(assetStorage.getReferencePath(filename))
          const mimeType = rasterMimeType(filename) ?? `image/${(await inspectIncomingImage(data)).format}`
          references.push({ data, mimeType })
        } catch { throw new TaskError('任务参考图文件不可读，未提交新的生成请求', 404) }
      }
      try {
        const generated = await provider.generateImage({
          ...input, requestId: job.id, signal: control.signal, noAutomaticRetry: true, referenceImages: references, resumeTaskId: job.upstreamTaskId,
          onTaskSubmitted: control.onUpstreamTask, onRequestStarted: control.onRequestStarted,
          onRequestStartedWithUpstream: control.onRequestStarted,
        })
        control.signal.throwIfAborted()
        const temporary = assetStorage.getImagePath(`.gen_${job.id}.${randomUUID()}.tmp`)
        let receiptWritten = false
        let published = false
        try {
          await fs.promises.writeFile(temporary, generated.buffer, { flag: 'wx', signal: control.signal, flush: true })
          const { width, height, format } = await inspectIncomingImage(temporary)
          const filename = `gen_${job.id}${rasterExtension(format)}`
          const filePath = assetStorage.getImagePath(filename)
          const result = { filename, width, height, ...(generated.execution ? { execution: generated.execution } : {}), prompt: input.prompt, provider: input.provider, model, aspectRatio: input.aspectRatio, imageSize: input.imageSize, quality: input.quality }
          const completedAt = new Date().toISOString()
          control.signal.throwIfAborted()
          receipts.write(job.id, { result, outputBytes: generated.buffer.length, completedAt })
          receiptWritten = true
          fs.renameSync(temporary, filePath)
          published = true
          await assetStorage.finalizeImage(filename)
          const onSaved = generated.onSaved
          return { ...result, completedAt, afterReceiptSaved: onSaved && (() => onSaved(filePath)) }
        } catch (error) {
          control.signal.throwIfAborted()
          const message = error instanceof ImageIntakeError
            ? '上游返回的图片已损坏或尺寸无效，未保存；未重新生成'
            : '图片已生成但未能保存，请检查存储空间和权限；未重新生成'
          throw new TaskError(message, 500, true, false, { category: 'storage', message, retryable: false, uncertain: true })
        } finally {
          if (!published) {
            if (receiptWritten) await receipts.remove(job.id).catch(() => {})
            await fs.promises.rm(temporary, { force: true }).catch(() => {})
          }
        }
      } catch (error) {
        if (error instanceof TaskError) throw error
        const failure = describeImageGenerationFailure(error)
        throw new TaskError(failure.message, failure.httpStatus || 500, failure.uncertain, failure.retryable, failure)
      }
    },
    saveWork: async job => {
      if (!job.result) throw new TaskError('生成结果尚未保存', 409)
      const images = await galleryRepository.listImages(job.scope)
      const existing = images.find(image => image.filename === job.result!.filename && image.assetType === 'work')
      if (existing) return existing.id
      const entry = galleryEntryFromGenerateSave({
        ...job.result, assetType: 'work', referenceFilenames: job.input.referenceFilenames,
        generation: { provider: job.input.provider, model: job.result.model, aspectRatio: job.input.aspectRatio, imageSize: job.input.imageSize, quality: job.input.quality, execution: job.result.execution ?? job.input.execution },
      })
      entry.sourceAssetId = job.input.sourceAssetId
      entry.sourceTaskId = job.input.sourceTaskId
      entry.referenceNotes = job.input.referenceNotes
      entry.createdAt = job.completedAt || job.createdAt
      await saveNewGeneratedEntry(images, entry, job.scope, true)
      return entry.id
    },
  })
  app.locals.startTaskQueue = async () => {
    await collectExpiredReferenceUploads()
    await taskQueue.start()
  }
  app.locals.stopTaskQueue = () => taskQueue.stop()
  function publicGenerationInput(input: GenerationTask['input']) {
    const { prompt, provider, model, aspectRatio, imageSize, quality, execution, referenceFilenames, referenceNotes, sourceAssetId, sourceTaskId } = input
    return { prompt, provider, model, aspectRatio, imageSize, quality, execution, referenceFilenames, referenceNotes, sourceAssetId, sourceTaskId }
  }

  const generationWorkCodes = (images: readonly GalleryImage[]) => new GenerationWorkIndex(images).codeFor
  type GenerationSnapshot = ReturnType<JsonGalleryRepository['readOnlySnapshot']>
  let generationWorkMapping: { galleryRevision: string; index: GenerationWorkIndex } | undefined
  function readGenerationWorkMapping({ galleryRevision, images }: GenerationSnapshot) {
    const previous = generationWorkMapping
    if (previous?.galleryRevision === galleryRevision) return previous.index
    const candidate = new GenerationWorkIndex(images)
    const index = previous?.index.hasSameMapping(candidate) ? previous.index : candidate
    generationWorkMapping = { galleryRevision, index }
    return index
  }

  function taskQueueContext(jobs: readonly Readonly<GenerationTask>[] | undefined, workspaceId: string, job: GenerationTask) {
    let running = 0
    const queued: Readonly<GenerationTask>[] = []
    for (const item of jobs ?? []) {
      if (item.scope.workspaceId !== workspaceId || item.deletedAt || item.purgePending) continue
      if (item.status === 'running') running++
      else if (item.status === 'queued') queued.push(item)
    }
    queued.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))
    const positionIndex = job.status === 'queued' ? queued.findIndex(item => item.id === job.id) : -1
    return {
      ...(positionIndex >= 0 ? { queuePosition: positionIndex + 1 } : {}),
      queueSummary: { running, queued: queued.length },
    }
  }

  async function readGenerationTask(scope: GenerationTaskScope, selector: { id: string } | { key: string }) {
    const snapshot = jsonRepository?.readOnlySnapshot()
    const jobs = snapshot ? snapshot.resources.generationTasks : await taskQueue.list(scope)
    const job = findGenerationTask(jobs, scope.workspaceId, selector)
    if (!job) return undefined
    const code = job.result && (snapshot
      ? readGenerationWorkMapping(snapshot).codeFor(job)
      : generationWorkCodes(await galleryRepository.listImages(scope))(job))
    return { job, code, queue: taskQueueContext(jobs, scope.workspaceId, job) }
  }

  const publicTaskResponse = (req: express.Request) => req.authKind === 'agent' || isAgentApiV1(req)

  function taskProviderWait(job: Pick<GenerationTask, 'input' | 'retryNowRequested'>, waits: ReturnType<typeof activeGenerationProviderWaits>) {
    const provider = job.input.provider
    const wait = isImageGenerationProviderName(provider) ? waits[provider] : undefined
    if (!wait || (job.retryNowRequested && wait.reason !== 'upstream_retry')) return {}
    return { providerCooldownUntil: wait.until, providerWaitReason: wait.reason }
  }

  function agentTask(job: GenerationTask, code?: string, queue?: ReturnType<typeof taskQueueContext>) {
    const summary = generationTaskSummary(job, code)
    return {
      ...summary,
      ...(queue ?? {}),
      failure: agentGenerationFailure(job.failure),
      input: publicGenerationInput(job.input),
      deleted: job.deletedAt || job.purgePending ? true : undefined,
      workSavePending: job.workSavePending,
      workSaveError: job.workSaveError ? 'The generated image could not be saved as a work' : undefined,
      nextRetryAt: job.nextRetryAt,
      result: job.result && !job.deletedAt && !job.purgePending ? {
        imageUrl: assetUrl('images', job.result.filename), width: job.result.width, height: job.result.height,
      } : undefined,
    }
  }

  async function readTaskReceipts(scope: GenerationTaskScope, ids: readonly string[]) {
    const snapshot = jsonRepository?.readOnlySnapshot()
    const jobs = snapshot ? snapshot.resources.generationTasks : await taskQueue.list(scope)
    const waits = snapshot
      ? activeGenerationProviderWaits(snapshot.resources.generationProviderStates)
      : await taskQueue.providerWaits(scope)
    const codeFor = snapshot
      ? readGenerationWorkMapping(snapshot).codeFor
      : generationWorkCodes(await galleryRepository.listImages(scope))
    return ids.map(id => {
      const job = findGenerationTask(jobs, scope.workspaceId, { id })
      if (!job) return { id, status: 'not_found' as const, missing: true }
      const code = job.result ? codeFor(job) : undefined
      const queue = taskQueueContext(jobs, scope.workspaceId, job)
      return { ...agentTask(job, code, queue), ...taskProviderWait(job, waits) }
    })
  }

  app.post('/api/v1/tasks/query', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    res.set('Cache-Control', 'private, no-store')
    const ids: unknown = req.body?.ids
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 ||
        !ids.every((id): id is string => typeof id === 'string' && !!id.trim())) {
      return res.status(400).json({ error: '请提供 1–100 个要查询的任务 ID', code: 'INVALID_TASK_IDS' })
    }
    return res.json({ tasks: await readTaskReceipts(scope, [...new Set(ids.map(id => id.trim()))]) })
  })

  app.get(['/api/generation-tasks/events', '/api/v1/tasks/events'], async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const rawIds: string[] = []
    for (const field of [req.query.ids, req.query.id]) {
      if (typeof field === 'string') rawIds.push(...field.split(','))
      else if (Array.isArray(field)) {
        for (const item of field) if (typeof item === 'string') rawIds.push(...item.split(','))
      }
    }
    const ids = [...new Set(rawIds.map(id => id.trim()).filter(Boolean))]
    if (!ids.length || ids.length > 100) {
      return res.status(400).json({ error: '请提供 1–100 个要监听的任务 ID', code: 'INVALID_TASK_IDS' })
    }

    const readReceipts = () => readTaskReceipts(scope, ids)

    const isSettledReceipt = (receipt: Record<string, unknown>) => {
      if (receipt.missing) return true
      const status = receipt.status
      if (status === 'failed' || status === 'cancelled' || status === 'uncertain') return true
      return status === 'completed' && !receipt.workSavePending
    }

    res.status(200)
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders?.()

    let closed = false
    let checking = false
    let checkAgain = false
    const fingerprints = new Map<string, string>()

    const sendEvent = (event: string, payload: unknown) => {
      if (closed || res.writableEnded) return
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
    }

    let unsubscribe: (() => void) | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined
    const cleanup = () => {
      if (closed) return
      closed = true
      unsubscribe?.()
      unsubscribe = undefined
      if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined }
    }
    req.on('close', cleanup)
    res.on('close', cleanup)

    const emitState = async (eventName: 'snapshot' | 'update') => {
      if (closed) return
      const receipts = await readReceipts()
      if (closed) return
      let changed = eventName === 'snapshot'
      for (const receipt of receipts) {
        const fp = JSON.stringify(receipt)
        if (fingerprints.get(receipt.id) !== fp) {
          fingerprints.set(receipt.id, fp)
          changed = true
        }
      }
      const settled = receipts.every(receipt => isSettledReceipt(receipt as Record<string, unknown>))
      if (changed) sendEvent(eventName, { tasks: receipts, settled })
      if (settled) {
        sendEvent('done', { tasks: receipts, settled: true })
        cleanup()
        if (!res.writableEnded) res.end()
      }
    }

    const triggerCheck = () => {
      if (closed) return
      if (checking) { checkAgain = true; return }
      checking = true
      void (async () => {
        try {
          do {
            checkAgain = false
            await emitState('update')
          } while (checkAgain && !closed)
        } catch {
          cleanup()
          if (!res.writableEnded) res.end()
        } finally {
          checking = false
        }
      })()
    }

    unsubscribe = taskQueue.onTasksChanged(workspaceId => {
      if (workspaceId === scope.workspaceId) triggerCheck()
    })
    heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded) {
        res.write(': keepalive\n\n')
        triggerCheck()
      }
    }, 15_000)
    heartbeat.unref?.()

    try {
      await emitState('snapshot')
    } catch {
      sendEvent('error', { error: 'Failed to read task state' })
      cleanup()
      if (!res.writableEnded) res.end()
    }
  })

  app.get<{ key: string }>(['/api/generation-tasks/by-key/:key', '/api/v1/tasks/by-key/:key'], async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    res.set('Cache-Control', 'private, no-store')
    const entry = await readGenerationTask(scope, { key: req.params.key })
    if (!entry) return res.status(404).json({ error: '未找到该提交标识对应的任务', code: 'TASK_KEY_NOT_FOUND' })
    const { job, code, queue } = entry
    if (publicTaskResponse(req)) return res.json({
      ...agentTask(job, code, queue),
      ...taskProviderWait(job, await taskQueue.providerWaits(scope)),
    })
    res.json({
      id: job.id,
      key: job.key,
      status: job.status,
      input: publicGenerationInput(job.input),
      deleted: job.deletedAt || job.purgePending ? true : undefined,
      workCode: code,
      workSavePending: job.workSavePending,
      failure: publicGenerationFailure(job.failure),
    })
  })

  app.get<{ id: string }>(['/api/generation-tasks/:id', '/api/v1/tasks/:id'], async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    res.set('Cache-Control', 'private, no-store')
    const entry = await readGenerationTask(scope, { id: req.params.id })
    if (!entry) return res.status(404).json({ error: '任务不存在或已移入回收站' })
    const { job, code, queue } = entry
    const result = job.result
    const wait = taskProviderWait(job, await taskQueue.providerWaits(scope))
    if (publicTaskResponse(req)) return res.json({ ...agentTask(job, code, queue), ...wait })
    res.json({
      id: job.id,
      status: job.status,
      ...queue,
      error: job.error,
      maxRetries: job.maxRetries,
      nextRetryAt: job.nextRetryAt,
      ...wait,
      workSavePending: job.workSavePending,
      workSaveError: job.workSaveError,
      workCode: code,
      failure: publicGenerationFailure(job.failure),
      result: result && { imageUrl: assetUrl('images', result.filename), width: result.width, height: result.height },
    })
  })

  function selectGenerationList(jobs: readonly Readonly<GenerationTask>[], limit: number | undefined) {
    const page = limit === undefined ? undefined : limitGenerationHistory(jobs, limit)
    return {
      jobs: page?.jobs ?? jobs,
      summary: page && { total: page.total, hasMore: page.hasMore },
    }
  }

  function prepareGenerationListView(
    { jobs, summary }: ReturnType<typeof selectGenerationList>,
    codeFor: GenerationWorkIndex['codeFor'],
    workspaceId: string,
    limit: number | undefined,
  ) {
    const tasks = jobs.map(job => ({ ...job, executing: undefined, providerCooldownUntil: undefined, providerWaitReason: undefined, workCode: codeFor(job) }))
    const providers = new Set(tasks.map(job => job.input.provider))
    const digest = createHash('sha256').update(JSON.stringify([workspaceId, limit, tasks, summary])).digest('hex')
    return { tasks, summary, providers, digest }
  }

  type GenerationListView = ReturnType<typeof prepareGenerationListView>
  type GenerationListSelection = ReturnType<typeof selectGenerationList> & {
    projection?: { workMapping: GenerationWorkIndex; view: GenerationListView }
  }
  type GenerationListCache = {
    jobs: readonly Readonly<GenerationTask>[]
    views: Map<number | undefined, GenerationListSelection>
  }
  let generationListSource: {
    galleryRevision: string
    taskRevision: string
    legacyTasks?: ReadOnlyGalleryResources['generationTasks']
  } | undefined
  const generationListCache = new Map<string, GenerationListCache>()
  const generationCacheEntries = 8

  function cachedGenerationListView(snapshot: GenerationSnapshot, workspaceId: string, limit: number | undefined) {
    const { galleryRevision, taskRevision, resources } = snapshot
    const workMapping = readGenerationWorkMapping(snapshot)
    const previous = generationListSource
    // Inline queues have no independent revision. Check their contents only
    // when the main index changes so upgrades and external edits stay visible.
    if (!previous || previous.taskRevision !== taskRevision || previous.galleryRevision !== galleryRevision) {
      const legacyTasks = taskRevision === 'missing' ? resources.generationTasks : undefined
      if (previous?.taskRevision !== taskRevision || !isDeepStrictEqual(previous.legacyTasks, legacyTasks)) {
        generationListCache.clear()
      }
      generationListSource = { galleryRevision, taskRevision, legacyTasks }
    }
    let cache = generationListCache.get(workspaceId)
    if (!cache) {
      const jobs = (resources.generationTasks ?? []).filter(job => job.scope.workspaceId === workspaceId)
      cache = { jobs, views: new Map() }
    }
    generationListCache.delete(workspaceId)
    generationListCache.set(workspaceId, cache)
    if (generationListCache.size > generationCacheEntries) generationListCache.delete(generationListCache.keys().next().value!)

    const views = cache.views
    const selection: GenerationListSelection = views.get(limit) ?? selectGenerationList(cache.jobs, limit)
    views.delete(limit)
    views.set(limit, selection)
    if (views.size > generationCacheEntries) views.delete(views.keys().next().value)
    if (selection.projection?.workMapping !== workMapping) {
      selection.projection = {
        workMapping,
        view: prepareGenerationListView(selection, workMapping.codeFor, workspaceId, limit),
      }
    }
    return selection.projection.view
  }

  app.get(['/api/generation-tasks', '/api/v1/tasks'], async (req, res) => {
    const scope = requireSessionScope(req, res); if (!scope) return
    const publicResponse = publicTaskResponse(req)
    res.set('Cache-Control', publicResponse ? 'private, no-store' : 'private, no-cache')
    if (publicResponse || req.query.view === 'summary') {
      const jobs = await taskQueue.list(scope)
      const params = new URL(req.originalUrl, 'http://local').searchParams
      let page
      try {
        page = createGenerationTaskPage(jobs, params, scope.workspaceId)
      } catch (error) {
        return res.status(400).json({ error: error instanceof Error ? error.message : '分页请求无效' })
      }
      const codeFor = generationWorkCodes(page.items.some(job => job.result) ? await galleryRepository.listImages(scope) : [])
      const waits = await taskQueue.providerWaits(scope)
      return res.json({ ...page, items: page.items.map(job => ({
        ...generationTaskSummary(job, codeFor(job)),
        ...taskProviderWait(job, waits),
        ...(publicResponse ? { failure: agentGenerationFailure(job.failure) } : {}),
      })) })
    }
    const rawLimit = req.query.limit
    let limit: number | undefined
    if (rawLimit !== undefined) {
      if (typeof rawLimit !== 'string' || !/^\d+$/.test(rawLimit) ||
          !Number.isSafeInteger(Number(rawLimit))) {
        return res.status(400).json({ error: 'limit 必须为非负整数' })
      }
      limit = Number(rawLimit)
    }
    const error = taskQueue.lastError
    let view: GenerationListView
    let waits: ReturnType<typeof activeGenerationProviderWaits>
    if (jsonRepository) {
      const snapshot = jsonRepository.readOnlySnapshot()
      view = cachedGenerationListView(snapshot, scope.workspaceId, limit)
      waits = activeGenerationProviderWaits(snapshot.resources.generationProviderStates)
    } else {
      waits = await taskQueue.providerWaits(scope)
      const scoped = await taskQueue.list(scope)
      const codeFor = generationWorkCodes(scoped.some(job => job.result) ? await galleryRepository.listImages(scope) : [])
      view = prepareGenerationListView(selectGenerationList(scoped, limit), codeFor, scope.workspaceId, limit)
    }
    const executing = new Set<string>()
    for (const job of view.tasks) if (taskQueue.isExecuting(job.id)) executing.add(job.id)
    if (jsonRepository || view.summary) {
      const visibleWaits = view.summary ? Object.entries(waits).filter(([provider]) => view.providers.has(provider)) : waits
      const state = createHash('sha256').update(JSON.stringify([error, visibleWaits, [...executing]])).digest('hex')
      const prefix = view.summary ? 'tasks-limited' : 'tasks'
      const etag = `"${prefix}-${view.digest}-${state}"`
      res.set('ETag', etag)
      // The polling client sends its validator explicitly, even when bypassing the browser cache.
      if (req.get('If-None-Match') === etag || req.fresh) return res.status(304).end()
    }
    const tasks = view.tasks.map(job => ({
      ...job,
      executing: executing.has(job.id) || undefined,
      ...taskProviderWait(job, waits),
    }))
    return res.json({ tasks, error, canPurge: true, ...view.summary })
  })
  app.post(['/api/generation-tasks', '/api/v1/tasks'], generateRateLimiter, async (req, res) => {
    const scope = requireSessionScope(req, res); if (!scope) return
    try {
      const body = req.body || {}
      const job = await taskQueue.submit(scope, body.key, () => parseTaskInput(body, generation.definitions), {
        maxActive: isLocalEntry(req) ? LOCAL_ACTIVE_LIMIT : undefined,
        matchesExisting: input => matchesStoredTaskInput(body, input),
        validateNew: async (resources, input) => {
          if (input.provider === 'openai-compatible' && !generation.modelProviders[imageGenerationModelKey(input.provider, input.model)]) {
            throw new TaskError('OpenAI 兼容渠道未配置，请在设置中填写 API Key，或配置 OPENAI_IMAGE_API_KEY。', 503)
          }
          if (providerConfig && input.provider === 'google' && !generation.availability.google) {
            throw new TaskError('Google Gemini 未配置，请在设置中配置 API Key 或服务账号。', 503)
          }
          const images = await galleryRepository.listImages(scope)
          const sourceTask = input.sourceTaskId ? resources.generationTasks?.find(job =>
            job.id === input.sourceTaskId && job.scope.workspaceId === scope.workspaceId && job.result,
          ) : undefined
          if (input.sourceTaskId && !sourceTask) throw new TaskError('来源历史不存在', 404, false, false, undefined, 'SOURCE_TASK_UNAVAILABLE')
          if (input.sourceAssetId && !images.some(image => image.id === input.sourceAssetId) && sourceTask?.input.sourceAssetId !== input.sourceAssetId) throw new TaskError('来源条目不存在', 404, false, false, undefined, 'SOURCE_TASK_UNAVAILABLE')
          const known = resourceFiles(resources).references
          for (const image of images) for (const filename of image.referenceImages) known.add(filename)
          const unavailable = input.referenceFilenames.filter(filename =>
            (!known.has(filename) && !referenceUploadReceipts.canClaim(scope, filename)) ||
            !fs.existsSync(assetStorage.getReferencePath(filename)),
          )
          if (unavailable.length) throw new TaskError('参考图缺失、已过期或无权访问，请重新上传', 404, false, false, undefined, 'REFERENCE_UNAVAILABLE', unavailable)
        },
      })
      const code = publicTaskResponse(req) && job.result ? generationWorkCodes(await galleryRepository.listImages(scope))(job) : undefined
      res.status(202).json(publicTaskResponse(req) ? agentTask(job, code) : job)
    } catch (error) {
      if (error instanceof TaskError) return res.status(error.status).json({ error: error.message, code: error.code, referenceFilenames: error.referenceFilenames })
      if (error instanceof GenerationTaskIndexError) return res.status(503).json({ error: error.message })
      res.status(500).json({ error: '任务未能确认提交，请使用相同提交标识重试' })
    }
  })
  mutations.post('/api/generation-tasks/trash-all', async (req, res) => {
    const scope = requireSessionScope(req, res); if (!scope) return
    if (req.body?.confirm !== true) return res.status(400).json({error:'请确认将已结束的历史移入回收站，作品保持不变'})
    const resources = await galleryRepository.readResources?.(scope) || {}
    let moved = 0, skipped = 0
    const now = new Date().toISOString()
    for (const job of resources.generationTasks || []) {
      if (job.scope.workspaceId !== scope.workspaceId || job.deletedAt) continue
      if (['running','queued'].includes(job.status) || taskQueue.isExecuting(job.id) || job.purgePending) { skipped++; continue }
      job.deletedAt = now; job.updatedAt = now; moved++
    }
    if (moved) await galleryRepository.saveResources!({...resources}, scope)
    res.json({moved,skipped})
  })
  const purgeGenerationTask = async (scope: GenerationTaskScope, id: string) => {
    const resources = await galleryRepository.readResources?.(scope) || {}, jobs = resources.generationTasks || [], job = jobs.find(job => job.id === id && job.scope.workspaceId === scope.workspaceId)
    if (!job) return false
    if (!job.deletedAt || ['running','queued'].includes(job.status) || taskQueue.isExecuting(job.id) || job.workSavePending) throw new TaskError('请先完成或核对任务，并移入历史回收站',409)
    if (!job.purgePending) {
      job.purgePending = true
      await galleryRepository.saveResources!({ ...resources, generationTasks: jobs }, scope)
    }
    const remaining={...resources,generationTasks:jobs.filter(item=>item!==job)},protectedFiles=resourceFiles(remaining),images=await galleryRepository.listImages(scope)
    for (const image of images) {protectedFiles.images.add(image.filename);for(const ref of image.referenceImages)protectedFiles.references.add(ref)}
    if(job.result&&!protectedFiles.images.has(job.result.filename))await assetStorage.deleteImage(job.result.filename)
    for(const filename of new Set(job.input.referenceFilenames))if(!protectedFiles.references.has(filename))await assetStorage.deleteReferences([filename])
    await galleryRepository.saveResources!(remaining,scope)
    return true
  }
  const bulkPreviewLifetimeMs = 10 * 60_000
  const maxBulkPreviews = 128
  const bulkPreviews = new Map<string, {
    workspaceId: string
    preview: GenerationBulkPreview
    expiresAt: number
    targets: Map<string, string>
  }>()
  const bulkTargetState = (job: GenerationTask) => JSON.stringify([
    job.key, job.createdAt, job.updatedAt, job.status, job.deletedAt, job.acknowledgedAt,
    job.purgePending, job.workSavePending,
  ])

  app.post('/api/generation-tasks/bulk/preview', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const { operation, tab, search: rawSearch } = req.body || {}
    if (!generationHistoryTabs.includes(tab) ||
      (operation !== 'trash' && operation !== 'purge-failed') ||
      (operation === 'purge-failed') !== (tab === 'trash') ||
      (rawSearch !== undefined && typeof rawSearch !== 'string')) {
      return res.status(400).json({ error: '批量操作、标签或搜索词无效' })
    }
    const search: string = rawSearch?.trim() ?? ''
    const query = search.toLowerCase()
    const jobs = (await taskQueue.list(scope)).filter(job => matchesGenerationHistoryTab(job, tab))
    const codeFor = generationWorkCodes(query && jobs.some(job => job.result) ? await galleryRepository.listImages(scope) : [])
    const matched = jobs.filter(job => matchesGenerationHistorySearch(job, query, codeFor(job)))
    const eligible = matched.filter(job => canBulkChangeGenerationTask(job, operation, taskQueue.isExecuting(job.id)))
    const preview: GenerationBulkPreview = {
      token: eligible.length ? randomUUID() : null,
      operation, tab, search,
      matchedCount: matched.length,
      eligibleCount: eligible.length,
      skippedCount: matched.length - eligible.length,
      retryPurgeCount: eligible.filter(job => job.purgePending).length,
    }
    if (preview.token) {
      const now = Date.now()
      for (const [token, data] of bulkPreviews) {
        if (data.expiresAt <= now) bulkPreviews.delete(token)
      }
      if (bulkPreviews.size >= maxBulkPreviews) bulkPreviews.delete(bulkPreviews.keys().next().value!)
      bulkPreviews.set(preview.token, {
        workspaceId: scope.workspaceId, preview, expiresAt: now + bulkPreviewLifetimeMs,
        targets: new Map(eligible.map(job => [job.id, bulkTargetState(job)])),
      })
    }
    res.set('Cache-Control', 'private, no-store')
    res.json(preview)
  })

  mutations.post('/api/generation-tasks/bulk/commit', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const { token, confirm } = req.body || {}
    if (typeof token !== 'string' || !token || confirm !== true) {
      return res.status(400).json({ error: '请先预览并确认批量操作' })
    }
    const conflict = () => res.status(409).json({ error: '任务状态已变化，请刷新后重新确认' })
    const entry = bulkPreviews.get(token)
    if (!entry || entry.workspaceId !== scope.workspaceId) return conflict()
    if (entry.expiresAt <= Date.now()) {
      bulkPreviews.delete(token)
      return conflict()
    }

    const { operation, tab, search, skippedCount: skipped } = entry.preview
    const resources = await galleryRepository.readResources?.(scope) || {}
    const jobs = new Map((resources.generationTasks || [])
      .filter(job => job.scope.workspaceId === scope.workspaceId && entry.targets.has(job.id))
      .map(job => [job.id, job]))
    const codeFor = generationWorkCodes(search && [...jobs.values()].some(job => job.result)
      ? await galleryRepository.listImages(scope)
      : [])
    const query = search.toLowerCase()
    const targets: GenerationTask[] = []
    for (const [id, state] of entry.targets) {
      const job = jobs.get(id)
      if (!job || bulkTargetState(job) !== state || !matchesGenerationHistoryTab(job, tab) ||
        !canBulkChangeGenerationTask(job, operation, taskQueue.isExecuting(id)) ||
        !matchesGenerationHistorySearch(job, query, codeFor(job))) {
        bulkPreviews.delete(token)
        return conflict()
      }
      targets.push(job)
    }

    if (operation === 'trash') {
      const now = new Date().toISOString()
      for (const job of targets) {
        if (job.status === 'uncertain' && !job.acknowledgedAt) job.acknowledgedAt = now
        job.deletedAt = now
        job.updatedAt = now
      }
      await galleryRepository.saveResources!({ ...resources }, scope)
      bulkPreviews.delete(token)
      return res.json({ moved: targets.length, skipped })
    }

    let deleted = 0
    try {
      for (const job of targets) {
        if (!await purgeGenerationTask(scope, job.id)) throw new Error('任务记录已不存在')
        deleted++
      }
    } catch {
      bulkPreviews.delete(token)
      return res.status(500).json({
        deleted, skipped, remaining: targets.length - deleted,
        error: '清理中断，已保留尚未清理的记录，请重新确认后重试',
      })
    }
    bulkPreviews.delete(token)
    res.json({ deleted, skipped })
  })

  mutations.delete('/api/generation-tasks/failed', async (req, res) => {
    const scope = requireSessionScope(req, res); if (!scope) return
    if (req.body?.confirm !== true) return res.status(400).json({error:'请确认永久删除历史回收站中所有生成失败记录'})
    const failed = (await taskQueue.list(scope)).filter(job => job.deletedAt && job.status === 'failed')
    let deleted = 0, skipped = 0
    for (const job of failed) {
      if (taskQueue.isExecuting(job.id) || job.workSavePending) { skipped++; continue }
      try { if (await purgeGenerationTask(scope, job.id)) deleted++ }
      catch { return res.status(500).json({deleted,skipped,error:'清理中断，已保留尚未清理的记录，请重试'}) }
    }
    res.json({deleted,skipped})
  })
  mutations.delete('/api/generation-tasks/:id', async (req, res) => {
    const scope = requireSessionScope(req, res); if (!scope) return
    if (req.body?.confirm !== true) return res.status(400).json({error:'请确认永久清理这一项历史'})
    try { await purgeGenerationTask(scope, String(req.params.id)); res.json({ok:true}) }
    catch (error) { res.status(error instanceof TaskError ? error.status : 500).json({error:error instanceof TaskError ? error.message : '清理中断，请重试'}) }
  })
  app.post('/api/v1/tasks/:id/cancel', async (req, res) => {
    const scope = requireSessionScope(req, res); if (!scope) return
    res.set('Cache-Control', 'private, no-store')
    try {
      const job = await taskQueue.cancel(scope, String(req.params.id))
      res.json(agentTask(job))
    } catch (error) { res.status(error instanceof TaskError ? error.status : 500).json({ error: error instanceof TaskError ? error.message : '任务更新失败' }) }
  })
  app.post('/api/generation-tasks/:id/:action', async (req, res) => {
    const scope = requireSessionScope(req, res); if (!scope) return
    try {
      const id = String(req.params.id), action = req.params.action
      const job = action === 'resume-query' ? await taskQueue.resumeQuery(scope, id, req.body?.key, req.body?.expectedVersion)
        : action === 'retry-now' ? await taskQueue.retryNow(scope, id)
        : action === 'cancel' ? await taskQueue.cancel(scope, id)
        : action === 'acknowledge' && req.body?.confirm === true ? await taskQueue.acknowledge(scope, id)
        : action === 'trash' ? await taskQueue.trash(scope, id, true)
        : action === 'restore' ? await taskQueue.trash(scope, id, false) : null
      if (!job) throw new TaskError('无效任务操作')
      res.json(action === 'cancel' && publicTaskResponse(req) ? agentTask(job) : job)
    } catch (error) { res.status(error instanceof TaskError ? error.status : 500).json({ error: error instanceof TaskError ? error.message : '任务更新失败' }) }
  })

  mutations.post('/api/generate/save', express.json(), async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return

    const fromTask = !!req.body.taskId
    let savedTaskId: string | undefined
    if (fromTask) {
      const job = (await taskQueue.list(scope)).find(item => item.id === req.body.taskId)
      if (!job?.result || job.status !== 'completed') return res.status(404).json({ error: '已完成任务不存在' })
      savedTaskId = job.id
      req.body = { ...job.result, sourceTaskId: job.input.sourceTaskId, referenceNotes: job.input.referenceNotes, generation: { provider: job.input.provider, model: job.input.model, aspectRatio: job.input.aspectRatio, imageSize: job.input.imageSize, quality: job.input.quality, execution: job.result.execution ?? job.input.execution }, referenceImages: job.input.referenceFilenames, referenceFilenames: job.input.referenceFilenames, sourceAssetId: job.input.sourceAssetId, assetType: req.body.assetType }
    }
    let entry: GalleryImage
    try {
      entry = galleryEntryFromGenerateSave(req.body as Record<string, unknown>)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid body'
      return res.status(400).json({ error: message })
    }

    const images = await galleryRepository.listImages(scope)
    if (req.body.sourceAssetId !== undefined) {
      if (typeof req.body.sourceAssetId !== 'string' || (!fromTask && !images.some(image => image.id === req.body.sourceAssetId))) return res.status(404).json({ error: '来源条目不存在或无权访问' })
      entry.sourceAssetId = req.body.sourceAssetId
    }
    if (fromTask) { entry.sourceTaskId = req.body.sourceTaskId; entry.referenceNotes = req.body.referenceNotes }
    const confirmWorkSave = async (saved: GalleryImage) => {
      if (!savedTaskId || saved.assetType !== 'work') return
      const resources = await galleryRepository.readResources?.(scope) || {}
      const task = resources.generationTasks?.find(job => job.id === savedTaskId && job.scope.workspaceId === scope.workspaceId)
      if (task?.status === 'completed' && task.result?.filename === saved.filename) {
        task.workAssetId = saved.id; task.workSavePending = false; delete task.workSaveError
        await galleryRepository.saveResources!(resources, scope)
      }
    }
    const existing = images.find(image => !image.deletedAt && image.filename === entry.filename && image.assetType === entry.assetType)
    if (existing) { await confirmWorkSave(existing); return res.json(withWorkCode(existing)) }

    if (!sanitizeAssetFilename(entry.filename) || !await verifyAssetOwnership(scope, 'images', entry.filename)) return res.status(404).json({ error: '生成结果不存在或无权访问' })
    for (const filename of entry.referenceImages) {
      if (!sanitizeAssetFilename(filename) || (!await verifyAssetOwnership(scope, 'references', filename) && !referenceUploadReceipts.canClaim(scope, filename))) return res.status(404).json({ error: '参考图不存在或无权访问' })
    }
    const imagePath = assetStorage.getImagePath(entry.filename)
    if (!fs.existsSync(imagePath)) return res.status(404).json({ error: '图片文件不存在' })

    await saveNewGeneratedEntry(images, entry, scope, fromTask)
    await confirmWorkSave(entry)
    res.json(withWorkCode(entry))
  })

  app.get('/api/tags', async (_req, res) => {
    const scope = requireSessionScope(_req, res)
    if (!scope) return

    const tagSet = new Set<string>()

    for (const image of await galleryRepository.listImages(scope)) {
      if (image.deletedAt || image.purgePending) continue
      for (const tag of image.tags) tagSet.add(tag)
    }

    res.json([...tagSet].sort())
  })

  app.get('/api/v1/tags', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const counts = new Map<string, number>()
    for (const image of await galleryRepository.listImages(scope)) {
      if (!isAvailableWork(image)) continue
      for (const tag of new Set(image.tags)) {
        const clean = tag.trim()
        if (clean) counts.set(clean, (counts.get(clean) ?? 0) + 1)
      }
    }
    if (req.query.counts === 'true') {
      const items = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([tag, count]) => ({ tag, count }))
      return res.json({ items })
    }
    res.json({ items: [...counts.keys()].sort() })
  })

  app.get('/api/v1/groups', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const assetType = typeof req.query.assetType === 'string' ? req.query.assetType : undefined
    if (assetType && assetType !== 'work' && assetType !== 'recipe') {
      return res.status(400).json({ error: 'assetType 必须为 work 或 recipe', code: 'INVALID_ASSET_TYPE' })
    }
    const resources = await galleryRepository.readResources?.(scope)
    let groups = resources?.groups ?? []
    if (assetType) groups = groups.filter(group => group.assetType === assetType)
    res.json({ items: groups })
  })

  app.post('/api/v1/groups', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
    const assetType = req.body?.assetType === undefined ? 'work' : req.body.assetType
    if (!name || name.length > 80) return res.status(400).json({ error: '收藏夹名称无效（1–80 字符）', code: 'INVALID_GROUP_NAME' })
    if (assetType !== 'work' && assetType !== 'recipe') {
      return res.status(400).json({ error: 'assetType 必须为 work 或 recipe', code: 'INVALID_ASSET_TYPE' })
    }
    const rawRefs: unknown[] = Array.isArray(req.body?.workCodes) ? req.body.workCodes
      : Array.isArray(req.body?.imageIds) ? req.body.imageIds : []
    if (!rawRefs.every(item => typeof item === 'string')) {
      return res.status(400).json({ error: 'workCodes 必须为字符串数组', code: 'INVALID_WORK_CODES' })
    }

    const created = await writeCoordinator.run(async () => {
      const images = (await galleryRepository.listImages(scope)).filter(isAvailableWork)
      const byId = new Map(images.map(img => [img.id, img.id]))
      const byCode = new Map(images.map(img => [workCode(img.id), img.id]))
      const imageIds: string[] = []
      const seen = new Set<string>()
      for (const ref of rawRefs as string[]) {
        const clean = ref.trim()
        if (!clean) continue
        const resolved = byId.get(clean) ?? byCode.get('#' + clean.replace(/^#/, '').toUpperCase())
        if (!resolved) return { error: `找不到可用条目：${clean}`, status: 404 as const }
        if (!seen.has(resolved)) { seen.add(resolved); imageIds.push(resolved) }
      }
      const resources = (await galleryRepository.readResources?.(scope)) ?? {}
      const groups = [...(resources.groups ?? [])]
      const now = new Date().toISOString()
      const group = {
        id: randomUUID(),
        name,
        assetType: assetType as 'work' | 'recipe',
        imageIds,
        version: 1,
        createdAt: now,
        updatedAt: now,
      }
      groups.push(group)
      await galleryRepository.saveResources!({ ...resources, groups }, scope)
      return { group }
    })
    if ('error' in created && created.status !== undefined) return res.status(created.status).json({ error: created.error, code: 'WORK_NOT_FOUND' })
    res.status(201).json(created.group)
  })

  app.post<{ id: string }>('/api/v1/groups/:id/items', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const targetRef = req.params.id.trim()
    const addRaw: unknown[] = Array.isArray(req.body?.add) ? req.body.add : []
    const removeRaw: unknown[] = Array.isArray(req.body?.remove) ? req.body.remove : []
    if ((!addRaw.length && !removeRaw.length) ||
        !addRaw.every(v => typeof v === 'string') || !removeRaw.every(v => typeof v === 'string')) {
      return res.status(400).json({ error: '请提供有效的 add 或 remove 条目数组', code: 'INVALID_GROUP_ITEMS' })
    }

    const updated = await writeCoordinator.run(async () => {
      const resources = (await galleryRepository.readResources?.(scope)) ?? {}
      const groups = [...(resources.groups ?? [])]
      let index = groups.findIndex(g => g.id === targetRef)
      if (index < 0) {
        const nameMatches = groups.map((g, i) => ({ g, i })).filter(({ g }) => g.name === targetRef)
        if (nameMatches.length === 1) index = nameMatches[0].i
        else if (nameMatches.length > 1) return { error: `存在多个同名收藏夹「${targetRef}」，请使用 ID`, status: 409 as const, code: 'GROUP_AMBIGUOUS' }
      }
      if (index < 0) return { error: `找不到收藏夹：${targetRef}`, status: 404 as const, code: 'GROUP_NOT_FOUND' }

      const images = (await galleryRepository.listImages(scope)).filter(isAvailableWork)
      const byId = new Map(images.map(img => [img.id, img.id]))
      const byCode = new Map(images.map(img => [workCode(img.id), img.id]))
      const resolveRef = (ref: string) => {
        const clean = ref.trim()
        return byId.get(clean) ?? byCode.get('#' + clean.replace(/^#/, '').toUpperCase())
      }
      const addIds: string[] = []
      for (const ref of addRaw as string[]) {
        const resolved = resolveRef(ref)
        if (!resolved) return { error: `找不到可用条目：${ref}`, status: 404 as const, code: 'WORK_NOT_FOUND' }
        addIds.push(resolved)
      }
      const removeIds = new Set<string>()
      for (const ref of removeRaw as string[]) {
        const resolved = resolveRef(ref)
        removeIds.add(resolved ?? ref.trim())
      }

      const current = groups[index]
      const merged = [...new Set([...(current.imageIds ?? []), ...addIds])].filter(id => !removeIds.has(id))
      const next = { ...current, imageIds: merged, version: (current.version ?? 0) + 1, updatedAt: new Date().toISOString() }
      groups[index] = next
      await galleryRepository.saveResources!({ ...resources, groups }, scope)
      return { group: next }
    })
    if ('error' in updated && updated.status !== undefined) return res.status(updated.status).json({ error: updated.error, code: updated.code })
    res.json(updated.group)
  })

  app.post<{ code: string }>('/api/v1/works/:code/tags', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const addRaw: unknown[] = Array.isArray(req.body?.add) ? req.body.add : []
    const removeRaw: unknown[] = Array.isArray(req.body?.remove) ? req.body.remove : []
    if ((!addRaw.length && !removeRaw.length) ||
        !addRaw.every(v => typeof v === 'string') || !removeRaw.every(v => typeof v === 'string')) {
      return res.status(400).json({ error: '请提供有效的 add 或 remove 标签数组', code: 'INVALID_TAGS' })
    }
    const code = '#' + req.params.code.replace(/^#/, '').toUpperCase()
    const outcome = await writeCoordinator.run(async () => {
      const images = await galleryRepository.listImages(scope)
      const matches = images.filter(img => isAvailableWork(img) && workCode(img.id) === code)
      if (!matches.length) return { error: '找不到该图片编号', status: 404 as const, code: 'WORK_NOT_FOUND' }
      if (matches.length > 1) return { error: '该图片编号对应多个图库条目', status: 409 as const, code: 'WORK_AMBIGUOUS' }
      const target = matches[0]
      const removeSet = new Set((removeRaw as string[]).map(t => t.trim()).filter(Boolean))
      const nextTags = [...new Set([
        ...target.tags.filter(t => !removeSet.has(t)),
        ...(addRaw as string[]).map(t => t.trim()).filter(t => t && !removeSet.has(t)),
      ])]
      const next = { ...target, tags: nextTags, version: (target.version ?? 0) + 1, updatedAt: new Date().toISOString() }
      const idx = images.indexOf(target)
      const updatedImages = [...images]
      updatedImages[idx] = next
      await galleryRepository.saveImages(updatedImages, scope)
      return { id: next.id, workCode: code, tags: next.tags, version: next.version }
    })
    if ('error' in outcome && outcome.status !== undefined) return res.status(outcome.status).json({ error: outcome.error, code: outcome.code })
    res.json(outcome)
  })

  app.post<{ code: string }>('/api/v1/works/:code/notes', async (req, res) => {
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const hasNotes = typeof req.body?.notes === 'string'
    const hasTitle = typeof req.body?.title === 'string'
    if (!hasNotes && !hasTitle) {
      return res.status(400).json({ error: '请提供 notes 或 title 字符串', code: 'INVALID_NOTES' })
    }
    const cleanTitle = hasTitle ? (req.body.title as string).trim() : undefined
    const cleanNotes = hasNotes ? (req.body.notes as string).trim() : undefined
    if (cleanTitle !== undefined && cleanTitle.length > 200) {
      return res.status(400).json({ error: '标题长度不能超过 200 字符', code: 'INVALID_NOTES' })
    }
    if (cleanNotes !== undefined && cleanNotes.length > 10000) {
      return res.status(400).json({ error: '备注长度不能超过 10000 字符', code: 'INVALID_NOTES' })
    }
    const code = '#' + req.params.code.replace(/^#/, '').toUpperCase()
    const outcome = await writeCoordinator.run(async () => {
      const images = await galleryRepository.listImages(scope)
      const matches = images.filter(img => isAvailableWork(img) && workCode(img.id) === code)
      if (!matches.length) return { error: '找不到该图片编号', status: 404 as const, code: 'WORK_NOT_FOUND' }
      if (matches.length > 1) return { error: '该图片编号对应多个图库条目', status: 409 as const, code: 'WORK_AMBIGUOUS' }
      const target = matches[0]
      const next: GalleryImage = {
        ...target,
        ...(cleanNotes !== undefined ? { notes: cleanNotes } : {}),
        ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
        version: (target.version ?? 0) + 1,
        updatedAt: new Date().toISOString(),
      }
      const idx = images.indexOf(target)
      const updatedImages = [...images]
      updatedImages[idx] = next
      await galleryRepository.saveImages(updatedImages, scope)
      return { id: next.id, workCode: code, title: next.title ?? '', notes: next.notes ?? '', version: next.version }
    })
    if ('error' in outcome && outcome.status !== undefined) return res.status(outcome.status).json({ error: outcome.error, code: outcome.code })
    res.json(outcome)
  })

  app.post('/api/v1/works/contact-sheet', uploadRateLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const scope = requireSessionScope(req, res)
    if (!scope) return
    const rawCodes: unknown = req.body?.workCodes
    if (!Array.isArray(rawCodes) || !rawCodes.length || rawCodes.length > 16 || !rawCodes.every(c => typeof c === 'string' && c.trim())) {
      return res.status(400).json({ error: '请提供 1–16 个作品编号', code: 'INVALID_WORK_CODES' })
    }
    const tileSize = req.body?.tileSize === undefined ? 512 : Number(req.body.tileSize)
    if (!Number.isInteger(tileSize) || tileSize < 256 || tileSize > 768) {
      return res.status(400).json({ error: 'tileSize 须为 256–768 的整数', code: 'INVALID_TILE_SIZE' })
    }
    const works = (await galleryRepository.listImages(scope)).filter(isAvailableWork)
    const byCode = new Map(works.map(w => [workCode(w.id), w]))
    const resolved: Array<{ code: string; filePath: string }> = []
    for (const raw of rawCodes as string[]) {
      const code = '#' + raw.trim().replace(/^#/, '').toUpperCase()
      const img = byCode.get(code)
      const filename = img && sanitizeAssetFilename(img.filename)
      const filePath = filename ? assetStorage.getImagePath(filename) : ''
      if (!img || !filePath || !fs.existsSync(filePath)) {
        return res.status(404).json({ error: `找不到作品或原图：${code}`, code: 'WORK_NOT_FOUND' })
      }
      resolved.push({ code, filePath })
    }
    const { default: sharp } = await import('sharp')
    const { readSharpInput } = await import('./storage/sharp-input.js')
    const cols = Math.ceil(Math.sqrt(resolved.length))
    const rows = Math.ceil(resolved.length / cols)
    const composites: Array<{ input: Buffer; left: number; top: number }> = []
    for (let start = 0; start < resolved.length; start += 4) {
      const chunk = resolved.slice(start, start + 4)
      const rendered = await Promise.all(chunk.map(async ({ filePath }, offset) => {
        const index = start + offset
        const input = await sharp(await readSharpInput(filePath), { limitInputPixels: 100_000_000 })
          .rotate()
          .resize({ width: tileSize, height: tileSize, fit: 'contain', background: { r: 24, g: 24, b: 27, alpha: 1 } })
          .png()
          .toBuffer()
        return {
          input,
          left: (index % cols) * tileSize,
          top: Math.floor(index / cols) * tileSize,
        }
      }))
      composites.push(...rendered)
    }
    const sheet = await sharp({
      create: { width: cols * tileSize, height: rows * tileSize, channels: 3, background: { r: 24, g: 24, b: 27 } },
    })
      .composite(composites)
      .jpeg({ quality: 82 })
      .toBuffer()
    res.setHeader('Content-Type', 'image/jpeg')
    res.setHeader('X-Contact-Sheet-Codes', resolved.map(item => item.code).join(','))
    res.send(sheet)
  })

  app.use('/api/v1', (_req, res) => res.status(404).json({ error: 'API endpoint not found', code: 'NOT_FOUND' }))

  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!res.headersSent && error instanceof GenerationTaskIndexError) {
      res.status(503).json({ error: error.message })
      return
    }
    if (error instanceof ImageIntakeError) {
      res.status(400).json({ error: error.message })
      return
    }
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        res.status(400).json({ error: IMAGE_INPUT_LIMIT_MESSAGE })
        return
      }
      if (['LIMIT_PART_COUNT', 'LIMIT_FILE_COUNT', 'LIMIT_FIELD_COUNT', 'LIMIT_FIELD_KEY', 'LIMIT_FIELD_VALUE'].includes(error.code)) {
        res.status(400).json({ error: '上传字段过多或过长' })
        return
      }
      if (error.code === 'LIMIT_UNEXPECTED_FILE') {
        res.status(400).json({ error: `不接受文件字段 ${error.field ?? ''}，或该字段的文件数量超出限制` })
        return
      }
    }

    if (!res.headersSent && (isAgentApiV1(req) || req.authKind === 'agent')) {
      const status = (error as { status?: number } | null)?.status
      if (status === 400 || status === 413) {
        res.status(status).json({ error: status === 400 ? 'Invalid request body' : 'Request body too large' })
      } else {
        res.status(500).json({ error: 'Internal Gallery error' })
      }
      return
    }
    next(error)
  })

  return app
}

function isAgentApiV1(req: express.Request) {
  return /^\/api\/v1(?:\/|$)/i.test(req.path)
}

function agentGenerationFailure(failure: GenerationTask['failure']) {
  if (!failure) return undefined
  // Never include free-form provider messages, request IDs or debug evidence.
  const { category, retryable, uncertain } = failure
  return { category, retryable, uncertain }
}

function galleryEntryMetadata(title: unknown, tags: unknown, sourceType: unknown) {
  if (tags !== undefined && (!Array.isArray(tags) || !tags.every(tag => typeof tag === 'string'))) {
    return { updates: {}, error: 'tags must be an array of strings' }
  }
  return pickGalleryImageUpdates({ title, tags, sourceType })
}

function publicRecipe(recipe: GalleryImage) {
  return {
    ...galleryImageSummary(recipe),
    prompt: recipe.prompt,
    filename: recipe.filename,
    referenceImages: recipe.referenceImages,
    sourceAssetId: recipe.sourceAssetId,
    favorited: recipe.favorited,
  }
}

function createCorsOptions(allowedOrigins: string[]) {
  return {
    origin(origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) {
      if (!origin) {
        callback(null, true)
        return
      }

      callback(null, allowedOrigins.includes(origin))
    },
  }
}

function buildGenerationModelDefinitions(
  configuredModels: Partial<Record<ImageGenerationProviderName, string>>,
): ImageGenerationModelDefinition[] {
  const definitions = IMAGE_GENERATION_MODEL_DEFINITIONS.map((definition) => {
    const model = configuredModels[definition.provider]
    if (definition.provider !== 'openai-compatible' || !model) return { ...definition }
    return { ...definition, model, label: formatImageGenerationSource(definition.provider, model) }
  })

  for (const [provider, model] of Object.entries(configuredModels)) {
    if (!isImageGenerationProviderName(provider) || !model) continue
    if (
      definitions.some(
        (definition) =>
          definition.provider === provider && definition.model === model,
      )
    ) {
      continue
    }

    const providerDefinition = IMAGE_GENERATION_PROVIDER_DEFINITIONS[provider]
    const supportedAspectRatios = provider === 'google' ? googleImageAspectRatios(model) : providerDefinition.supportedAspectRatios
    definitions.push({
      provider,
      model,
      label: formatImageGenerationSource(provider, model),
      parameterMode: 'resolution',
      defaultAspectRatio: supportedAspectRatios[0] ?? '1:1',
      maxReferenceImages: providerDefinition.maxReferenceImages,
      supportedResolutions: provider === 'google'
        ? findImageGenerationModelDefinition('google', GOOGLE_NANO_BANANA_2_1_MODEL)!.supportedResolutions
        : providerDefinition.supportedResolutions,
      supportedQualities: [],
      supportedAspectRatios,
    })
  }

  return definitions
}

function userAuthModeLabel(mode: UserAuthMode) {
  if (mode === 'local') return '本地单人模式'
  return 'Cloudflare Access 私有模式'
}

function providerNameForStrategy(
  strategy: AppAIAuthStrategy,
): ImageGenerationProviderName {
  if (strategy.mode === 'seedream') return 'seedream'
  if (strategy.mode === 'qwen') return 'qwen'
  if (strategy.mode === 'kling') return 'kling'
  if (strategy.mode === 'openai-compatible' || strategy.mode === 'demo') return strategy.mode
  return 'google'
}

function parseGeminiImportMetadata(rawMetadata: unknown): {
  prompt: string
  assetType: 'work' | 'recipe'
  tags: string[]
  sourceUrl?: string
  capturedAt?: string
  requestId?: string
  checkDuplicates?: boolean
  allowDuplicate?: boolean
} {
  let parsed: Record<string, unknown> = {}
  if (typeof rawMetadata === 'string' && rawMetadata.trim()) {
    try {
      const value = JSON.parse(rawMetadata)
      if (value && typeof value === 'object') {
        parsed = value as Record<string, unknown>
      }
    } catch {
      parsed = {}
    }
  }

  const prompt = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : ''
  const assetType = parsed.assetType === 'recipe' ? 'recipe' : 'work'
  const tags = Array.isArray(parsed.tags)
    ? parsed.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0)
    : []
  const uniqueTags = Array.from(
    new Set(tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0 && tag !== 'gemini-web')),
  )
  const sourceUrl = typeof parsed.sourceUrl === 'string' && parsed.sourceUrl.trim()
    ? parsed.sourceUrl.trim()
    : undefined
  const capturedAt = typeof parsed.capturedAt === 'string' && parsed.capturedAt.trim()
    ? parsed.capturedAt.trim()
    : undefined

  return {
    requestId: typeof parsed.requestId === 'string' ? parsed.requestId : undefined,
    checkDuplicates: parsed.checkDuplicates === true,
    allowDuplicate: parsed.allowDuplicate === true,
    prompt,
    assetType,
    tags: uniqueTags,
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(capturedAt ? { capturedAt } : {}),
  }
}

function isSafeSourceUrl(value: string) {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password } catch { return false }
}

function sanitizeAssetFilename(filename: string) {
  const trimmed = filename.trim()
  if (!trimmed || trimmed !== path.basename(trimmed)) {
    return null
  }

  if (!/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
    return null
  }

  return trimmed
}

function pickGalleryImageUpdates(body: unknown): {
  updates: Partial<GalleryImage>
  error?: string
} {
  if (!body || typeof body !== 'object') {
    return { updates: {} }
  }

  const source = body as Record<string, unknown>
  const updates: Partial<GalleryImage> = {}

  if (typeof source.prompt === 'string') {
    const prompt = source.prompt.trim()
    if (!prompt) {
      return { updates, error: '提示词不能为空' }
    }
    if (prompt.length > MAX_PROMPT_LENGTH) {
      return { updates, error: `提示词不能超过 ${MAX_PROMPT_LENGTH} 个字符` }
    }
    updates.prompt = prompt
  }

  for (const field of ['title', 'notes'] as const) {
    if (source[field] !== undefined) {
      if (typeof source[field] !== 'string' || source[field].length > (field === 'title' ? 200 : 10000)) return { updates, error: field === 'title' ? '标题须为 200 字以内文本' : '备注须为 10000 字以内文本' }
      updates[field] = source[field].trim()
    }
  }
  if (typeof source.pinned === 'boolean') updates.pinned = source.pinned
  if (typeof source.favorited === 'boolean') {
    updates.favorited = source.favorited
  }

  if (Array.isArray(source.tags) && source.tags.every((tag) => typeof tag === 'string')) {
    updates.tags = source.tags
  }

  if (source.sourceType !== undefined) {
    if (source.sourceType !== 'openai' && source.sourceType !== 'gemini-web' && source.sourceType !== 'seedream') {
      return { updates, error: '不支持的图片来源' }
    }
    updates.sourceType = source.sourceType
  }

  return { updates }
}

function createInMemoryRateLimiter(options: {
  windowMs: number
  max: number
  key: (req: express.Request) => string
  structuredError?: boolean
}) {
  const hits = new Map<string, { count: number; expiresAt: number }>()

  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const now = Date.now()
    const key = options.key(req)
    const existing = hits.get(key)

    if (!existing || existing.expiresAt <= now) {
      hits.set(key, { count: 1, expiresAt: now + options.windowMs })
      next()
      return
    }

    if (existing.count >= options.max) {
      if (options.structuredError) res.set('Retry-After', String(Math.ceil((existing.expiresAt - now) / 1000)))
      res.status(429).json({ error: '请求过于频繁，请稍后再试', code: options.structuredError ? 'RATE_LIMITED' : undefined })
      return
    }

    existing.count += 1
    next()
  }
}

function parseObsidianMarkdown(content: string) {
  const results: Array<{ prompt: string; line: number; imageFilename?: string }> = []
  const lines = content.split(/\r?\n/)
  let open: { marker: string; start: number } | undefined
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (!open) {
      const opener = /^ {0,3}(`{3,})([^`]*)$/.exec(line)
      const tilde = /^ {0,3}(~{3,})(.*)$/.exec(line)
      const fence = opener ?? tilde
      if (fence) open = { marker: fence[1], start: index }
      continue
    }
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1]
    if (!close?.startsWith(open.marker)) continue
    if (open.marker.startsWith('`')) {
      const prompt = lines.slice(open.start + 1, index).join('\n').trim()
      let attachment = index + 1
      while (attachment < lines.length && !lines[attachment].trim()) attachment++
      const imageFilename = /^\s*!\[\[([^\]]+)\]\]/.exec(lines[attachment] ?? '')?.[1].trim() || undefined
      if (prompt) results.push({ prompt, line: open.start + 1, imageFilename })
    }
    open = undefined
  }
  return results
}
