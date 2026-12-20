import { canResumeResult, hasOriginalResult, isProviderOverload } from '../../src/lib/generation-task-actions.ts'
import { describeImageGenerationFailure, safeGenerationDetail } from '../ai/generation-failure.ts'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { GalleryResources, GenerationExecution, GenerationFailure, GenerationProviderState, GenerationProviderWaitReason, GenerationTask, GenerationTaskInput, GenerationTaskScope, GenerateResult } from '../../src/types'
import type { GalleryRepository, GalleryScope, ReadOnlyGalleryResources } from '../gallery/gallery-repository'
import { JsonGalleryRepository } from '../gallery/json-gallery-repository'
import { GenerationTaskIndexError } from '../gallery/generation-task-storage'
import type { GalleryWriteCoordinator } from '../gallery/write-coordinator'
import { createQwenExecution, createKreaExecution } from '../ai/qwen-execution.ts'
import { IMAGE_GENERATION_MODEL_DEFINITIONS, isImageGenerationProviderName, isLocalImageProvider } from '../../src/lib/image-generation-providers.ts'
const liveRunners = new Set<string>()
const DEFAULT_PROVIDER_CONCURRENCY = 3
const DEFAULT_ACTIVE_LIMIT = 20
export const LOCAL_ACTIVE_LIMIT = 100

type Provider = GenerationTaskInput['provider']
type ProviderStates = NonNullable<GalleryResources['generationProviderStates']>
const OVERLOAD_DELAYS = [8_000, 18_000, 35_000, 60_000]
const GOOGLE_OVERLOAD_DELAYS = [28_000, 42_000, 60_000, 75_000]
const GOOGLE_ALIGN_WINDOW_MS = 60_000
const GOOGLE_ALIGN_MIN_WAIT_MS = 15_000
const GOOGLE_PACING_GEAR1_INTERVAL_MS = 45_000
const GOOGLE_PACING_GEAR1_SUCCESSES = 2
const GOOGLE_PACING_GEAR2_INTERVAL_MS = 55_000
const GOOGLE_PACING_GEAR2_SUCCESSES = 6
const GOOGLE_RECENT_OVERLOAD_WINDOW_MS = 5 * 60_000
const GOOGLE_PACING_IDLE_RESET_MS = 10 * 60_000
const TRANSIENT_DELAYS = [5_000, 15_000]
const MAX_COOLDOWN_MS = 90_000
const UNREADABLE_RECEIPT = '部分任务的落盘回执不可读，已保留原文件并暂停这些任务；请检查 .generation-receipts 内的回执和对应图片'
const timestamp = (value?: string) => Date.parse(value || '') || 0
const cooldownTime = (state?: Readonly<GenerationProviderState>) => timestamp(state?.cooldownUntil)
const upstreamRetryTime = (state?: Readonly<GenerationProviderState>) => timestamp(state?.upstreamRetryUntil)
const effectiveCooldown = (state?: Readonly<GenerationProviderState>) => Math.max(cooldownTime(state), upstreamRetryTime(state))
const inCooldown = (state: Readonly<GenerationProviderState> | undefined, now: number) =>
  !!state?.consecutiveRateLimits || effectiveCooldown(state) > now
const initialProviderState = (): GenerationProviderState => ({ cooldownUntil: new Date(0).toISOString(), consecutiveRateLimits: 0 })

function effectivePacingState(state: Readonly<GenerationProviderState> | undefined, now: number) {
  if (!state?.pacingGear || (effectiveCooldown(state) <= now &&
    now - Math.max(timestamp(state.lastRequestStartedAt), timestamp(state.lastOverloadAt)) >= GOOGLE_PACING_IDLE_RESET_MS)) {
    return { gear: 0, until: 0 } as const
  }
  const started = timestamp(state.lastRequestStartedAt)
  const interval = state.pacingIntervalMs ??
    (state.pacingGear === 2 ? GOOGLE_PACING_GEAR2_INTERVAL_MS : GOOGLE_PACING_GEAR1_INTERVAL_MS)
  return { gear: state.pacingGear, until: started ? started + interval : 0 }
}

function setPacingGear(state: GenerationProviderState, gear: 0 | 1 | 2) {
  if (gear === 0) {
    delete state.pacingGear
    delete state.pacingIntervalMs
    delete state.pacingRemainingSuccesses
  } else {
    state.pacingGear = gear
    state.pacingIntervalMs = gear === 1 ? GOOGLE_PACING_GEAR1_INTERVAL_MS : GOOGLE_PACING_GEAR2_INTERVAL_MS
    state.pacingRemainingSuccesses = gear === 1 ? GOOGLE_PACING_GEAR1_SUCCESSES : GOOGLE_PACING_GEAR2_SUCCESSES
  }
}
function retryAfterDelay(failure: GenerationFailure, now: number) {
  const delay = failure.retryAfterMs
  return delay !== undefined && Number.isFinite(delay) && delay >= 0 && Math.ceil(delay) <= 8.64e15 - now ? Math.ceil(delay) : 0
}
const isCloudProvider = (provider: string): provider is Provider =>
  isImageGenerationProviderName(provider) && provider !== 'demo' && !isLocalImageProvider(provider)

function providerStateEntries(states?: Readonly<ProviderStates>) {
  return Object.entries(states || {}).filter((entry): entry is [Provider, GenerationProviderState] =>
    isCloudProvider(entry[0]) && !!entry[1])
}

type ProviderWaits = Partial<Record<Provider, { until: string; reason: GenerationProviderWaitReason }>>
export function activeGenerationProviderWaits(states?: Readonly<ProviderStates>, now = Date.now()): ProviderWaits {
  const active: ProviderWaits = {}
  for (const [provider, state] of providerStateEntries(states)) {
    if (upstreamRetryTime(state) > now) {
      active[provider] = { until: new Date(effectiveCooldown(state)).toISOString(), reason: 'upstream_retry' }
    } else if (cooldownTime(state) > now) {
      active[provider] = { until: state.cooldownUntil, reason: 'cooldown' }
    } else if (provider === 'google') {
      const { until } = effectivePacingState(state, now)
      if (until > now) active[provider] = { until: new Date(until).toISOString(), reason: 'pacing' }
    }
  }
  return active
}

function waitDeadlines(waits: ProviderWaits): Partial<Record<Provider, string>> {
  return Object.fromEntries(Object.entries(waits).map(([provider, wait]) => [provider, wait.until]))
}

export function activeGenerationProviderCooldowns(states?: Readonly<ProviderStates>) {
  return waitDeadlines(activeGenerationProviderWaits(states))
}

function mergeProviderStates(resources: readonly GalleryResources[]): ProviderStates {
  const merged: ProviderStates = {}
  const now = Date.now()
  for (const { generationProviderStates } of resources) {
    for (const [provider, state] of providerStateEntries(generationProviderStates)) {
      const previous = merged[provider]
      const combined: GenerationProviderState = {
        cooldownUntil: cooldownTime(previous) > cooldownTime(state) ? previous!.cooldownUntil : state.cooldownUntil,
        consecutiveRateLimits: Math.max(previous?.consecutiveRateLimits || 0, state.consecutiveRateLimits || 0),
      }
      for (const key of ['upstreamRetryUntil', 'lastRequestStartedAt', 'lastSuccessStartedAt', 'lastOverloadAt'] as const) {
        const latest = timestamp(previous?.[key]) > timestamp(state[key]) ? previous?.[key] : state[key]
        if (latest !== undefined && (key !== 'upstreamRetryUntil' || timestamp(latest) > now)) combined[key] = latest
      }
      if (state.cooldownEpoch !== undefined || previous?.cooldownEpoch !== undefined) {
        combined.cooldownEpoch = Math.max(state.cooldownEpoch ?? 0, previous?.cooldownEpoch ?? 0)
      }
      const previousGear = previous?.pacingGear ?? 0
      const gear = state.pacingGear ?? 0
      const pacing = previous && (previousGear > gear || (previousGear === gear &&
        (previous.pacingRemainingSuccesses ?? 0) > (state.pacingRemainingSuccesses ?? 0))) ? previous : state
      for (const key of ['pacingGear', 'pacingIntervalMs', 'pacingRemainingSuccesses'] as const) {
        if (pacing[key] !== undefined) Object.assign(combined, { [key]: pacing[key] })
      }
      merged[provider] = combined
    }
  }
  return merged
}

type TaskErrorCode = 'QUEUE_FULL' | 'TASK_KEY_CONFLICT' | 'REFERENCE_UNAVAILABLE' | 'SOURCE_TASK_UNAVAILABLE'
export class TaskError extends Error {
  readonly status: number
  readonly uncertain: boolean
  readonly retryable: boolean
  readonly failure?: GenerationFailure
  readonly code?: TaskErrorCode
  readonly referenceFilenames?: string[]
  constructor(message: string, status = 400, uncertain = false, retryable = false, failure?: GenerationFailure, code?: TaskErrorCode, referenceFilenames?: string[]) {
    super(message)
    this.status = status
    this.uncertain = uncertain
    this.retryable = retryable
    this.failure = failure
    this.code = code
    this.referenceFilenames = referenceFilenames
  }
}
export interface TaskControl { signal: AbortSignal; onRequestStarted: (upstreamId?: string, execution?: GenerationExecution) => Promise<void>; onUpstreamTask: (id: string, execution?: GenerationExecution) => Promise<void> }
export interface GenerationReceipt {
  result: GenerateResult
  outputBytes: number
  completedAt: string
}
type ExecutionOutput = GenerateResult & { completedAt?: string; afterReceiptSaved?: () => Promise<void> }
class DeferredRequest extends TaskError {}

interface ClaimContext {
  claimedCooldownEpoch: number
  isProbeAttempt: boolean
  wasRetryNow: boolean
}
interface RunningExecution extends ClaimContext {
  provider: GenerationTask['input']['provider']
  pacingGear?: 0 | 1 | 2
  gapFromPrevMs?: number
  controller: AbortController
  timeout: ReturnType<typeof setTimeout>
  upstreamId?: string
}
interface Options {
  repository: GalleryRepository
  coordinator: GalleryWriteCoordinator
  execute: (job: GenerationTask, control: TaskControl) => Promise<ExecutionOutput>
  saveWork?: (job: GenerationTask) => Promise<string>
  resumable?: (job: GenerationTask) => boolean
  timeoutMs?: number
  maxConcurrentByProvider?: Partial<Record<GenerationTaskInput['provider'], number>>
  maxRetries?: number
  retryDelayMs?: (retryCount: number) => number
  readReceipt?: (job: GenerationTask) => Promise<GenerationReceipt | undefined>
  removeReceipt?: (id: string) => Promise<void>
}

export class GenerationTaskQueue {
  private options: Options
  private runnerId = randomUUID()
  private scopes = new Map<string, GalleryScope>()
  private timer?: ReturnType<typeof setInterval>
  private retryWakeAt = Infinity
  private retryWake?: ReturnType<typeof setTimeout>
  private started?: Promise<void>
  private stopping?: Promise<void>
  private disposed = false
  private wakeFinished?: Promise<void>
  private wakeRequested = false
  private idleSnapshot?: { revision: string; nextWakeAt: number }
  private workSaveRetries = new Map<string, { failures: number; nextAt: number }>()
  private executing = new Map<string, RunningExecution>()
  private pendingWrites = new Map<string, { write: () => Promise<void>; run: RunningExecution }>()
  private blockedReceipts = new Set<string>()
  private providerStateVersions = new Map<Provider, number>()
  private storageBlocked = false
  private changeListeners = new Set<(workspaceId: string) => void>()
  lastError: string | null = null
  constructor(options: Options) { this.options = options }
  onTasksChanged(listener: (workspaceId: string) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }
  private emitTasksChanged(workspaceId: string) {
    for (const listener of [...this.changeListeners]) {
      try { listener(workspaceId) } catch { /* ignore listener errors */ }
    }
  }
  private async read(scope: GalleryScope): Promise<GalleryResources> {
    if (!this.options.repository.readResources) throw new TaskError('当前存储不支持生成历史', 503)
    try { return await this.options.repository.readResources(scope) }
    catch (error) {
      if (error instanceof GenerationTaskIndexError) throw error
      throw new TaskError('任务存储暂不可用，已保留现有任务', 503)
    }
  }
  private async save(scope: GalleryScope, resources: GalleryResources) {
    if (!this.options.repository.saveResources) throw new TaskError('当前存储不支持生成历史', 503)
    await this.options.repository.saveResources(resources, scope)
    this.emitTasksChanged(scope.workspaceId)
  }
  private ownerAlive(job: GenerationTask) {
    if (job.runnerPid === process.pid) return !!job.runnerId && liveRunners.has(job.runnerId)
    if (!job.runnerPid) return false
    try { process.kill(job.runnerPid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
  }
  start() {
    if (!this.started) this.started = (async () => {
      if (this.disposed) return
      liveRunners.add(this.runnerId)
      const repository = this.options.repository
      try {
        if (repository instanceof JsonGalleryRepository) {
          const snapshot = repository.readOnlySnapshot()
          this.discoverScopes(snapshot.resources)
          if (this.hasInterruptedTask(snapshot.resources)) await this.recover(this.jsonScopes())
        } else {
          for (const scope of await repository.listResourceScopes?.() || []) this.scopes.set(scope.workspaceId, scope)
          await this.recover()
        }
      } catch (error) {
        this.reportStorageFailure(error)
      }
      if (this.disposed) return
      this.timer = setInterval(() => { this.schedule() }, 2000); this.timer.unref?.()
      this.schedule()
    })()
    return this.started
  }
  private discoverScopes(resources: ReadOnlyGalleryResources) {
    for (const job of resources.generationTasks || []) {
      if (!this.scopes.has(job.scope.workspaceId)) this.scopes.set(job.scope.workspaceId, { ...job.scope })
    }
  }
  private jsonScopes(): GalleryScope[] {
    const scope = this.scopes.values().next().value
    return scope ? [scope] : []
  }
  private hasInterruptedTask(resources: ReadOnlyGalleryResources) {
    return resources.generationTasks?.some(job => job.status === 'running' && !this.ownerAlive(job))
  }
  private async recover(scopes: Iterable<GalleryScope> = this.scopes.values()) {
    await this.options.coordinator.run(async () => {
      for (const scope of scopes) {
        const resources = await this.read(scope)
        let changed = false
        const recovered: string[] = []
        for (const job of resources.generationTasks || []) if (job.status === 'running' && !this.ownerAlive(job)) {
          let receipt: GenerationReceipt | undefined
          try {
            receipt = await this.options.readReceipt?.(job)
          } catch {
            // This cannot be treated as a missing receipt: doing so might
            // irreversibly lose the only evidence of a paid result.
            if (!this.blockedReceipts.has(job.id)) console.warn(`[generation] ${UNREADABLE_RECEIPT}`)
            this.blockedReceipts.add(job.id)
            continue
          }
          this.blockedReceipts.delete(job.id)
          changed = true
          job.updatedAt = new Date().toISOString()
          delete job.runnerId
          delete job.runnerPid
          if (receipt) {
            await this.applyCompletion(job, resources, receipt, job.attemptCount, false)
            recovered.push(job.id)
            continue
          }
          const resumable = !!job.upstreamTaskId && !!this.options.resumable?.(job)
          const attempt = job.attempts?.at(-1)
          const sent = !!job.requestStartedAt || attempt?.sent !== false
          const message = resumable ? '服务恢复，继续查询原上游任务'
            : sent ? '服务中断，上游可能仍在处理；如需重新生成请手动再试一次'
              : '服务在发送生成请求前中断；如需生成请手动再试一次'
          job.status = resumable ? 'queued' : 'failed'
          job.error = message
          job.failure = { category: 'network', message, retryable: resumable, uncertain: sent }
          if (attempt?.outcome === 'running' || attempt?.outcome === 'uncertain') {
            attempt.outcome = 'failed'
            attempt.endedAt = job.updatedAt
            attempt.failure = structuredClone(job.failure)
          }
        }
        if (changed) await this.save(scope, resources)
        for (const id of recovered) await this.removeReceipt(id)
      }
    })
  }
  async list(scope: GenerationTaskScope): Promise<GenerationTask[]> {
    const repository = this.options.repository
    const jobs = repository instanceof JsonGalleryRepository
      ? repository.readOnlySnapshot().resources.generationTasks
      : (await this.read(scope)).generationTasks
    const scoped = (jobs || []).filter(job => job.scope.workspaceId === scope.workspaceId)
    return repository instanceof JsonGalleryRepository ? structuredClone(scoped) : scoped
  }
  async submit(scope: GenerationTaskScope, key: string, requested: GenerationTaskInput | (() => GenerationTaskInput), {
    maxActive = DEFAULT_ACTIVE_LIMIT,
    validateNew,
    matchesExisting,
  }: {
    maxActive?: number
    validateNew?: (resources: GalleryResources, input: GenerationTaskInput) => Promise<void>
    matchesExisting?: (input: GenerationTask['input']) => boolean
  } = {}) {
    await this.start()
    if (this.disposed) throw new TaskError('服务正在停止，请稍后重试', 503)
    if (typeof key !== 'string' || !key || key.length > 128 || !/^[\w-]+$/.test(key)) throw new TaskError('提交标识无效')
    this.scopes.set(scope.workspaceId, scope)
    const job = await this.options.coordinator.run(async () => {
      const resources = await this.read(scope), jobs = resources.generationTasks || []
      const existing = jobs.find(job => job.key === key && job.scope.workspaceId === scope.workspaceId)
      if (existing) {
        const matches = matchesExisting ? matchesExisting(existing.input) : isDeepStrictEqual(
          { ...existing.input, execution: undefined },
          { ...(typeof requested === 'function' ? requested() : requested), execution: undefined },
        )
        if (!matches) {
          throw new TaskError('同一提交标识对应不同输入，请核对后重试', 409, false, false, undefined, 'TASK_KEY_CONFLICT')
        }
        return existing
      }
      if (this.storageBlocked) throw new TaskError('任务存储暂不可用，已暂停处理并保留现有任务', 503)
      const input = typeof requested === 'function' ? requested() : requested
      await validateNew?.(resources, input)
      if (this.disposed) throw new TaskError('服务正在停止，请稍后重试', 503)
      const active = jobs.filter(job => job.status === 'queued' || (job.status === 'running' && !this.blockedReceipts.has(job.id))).length
      if (active >= maxActive) {
        throw new TaskError(`队列已有 ${maxActive} 项，请等待部分任务完成`, 429, false, false, undefined, 'QUEUE_FULL')
      }
      const frozenInput = structuredClone(input)
      if (input.provider === 'qwen-local') frozenInput.execution = createQwenExecution()
      if (input.provider === 'krea-local') frozenInput.execution = createKreaExecution()
      const now = new Date().toISOString()
      const next: GenerationTask = { id: randomUUID(), key, scope: { ...scope }, input: frozenInput, status: 'queued', createdAt: now, updatedAt: now }
      await this.save(scope, { ...resources, generationTasks: [...jobs, next] }); return next
    })
    this.schedule()
    return job
  }
  private async change(scope: GenerationTaskScope, id: string, update: (job: GenerationTask, resources: GalleryResources) => void | Promise<void>) {
    return this.options.coordinator.run(async () => {
      const resources = await this.read(scope), job = resources.generationTasks?.find(job => job.id === id && job.scope.workspaceId === scope.workspaceId)
      if (!job) throw new TaskError('任务不存在', 404)
      await update(job, resources); job.updatedAt = new Date().toISOString(); await this.save(scope, resources); return job
    })
  }
  async cancel(scope: GenerationTaskScope, id: string) {
    const job = await this.change(scope, id, job => { if (job.status === 'cancelled') return; if (job.status !== 'queued') throw new TaskError('任务已经开始，当前模型不支持可靠取消；请等待结果', 409); if (hasOriginalResult(job)) throw new TaskError('正在获取原结果，不会重新生成，不能通过取消排队撤销原任务', 409); job.status = 'cancelled'; delete job.retryNowRequested; delete job.nextRetryAt })
    return job
  }
  async resumeQuery(scope: GenerationTaskScope, id: string, key: string, expectedVersion: number) {
    if (this.disposed) throw new TaskError('服务正在停止，请稍后重试', 503)
    if (typeof key !== 'string' || !/^[\w-]{1,128}$/.test(key) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new TaskError('结果获取标识无效')
    let claimed = false
    const job = await this.change(scope, id, current => {
      if (this.disposed) throw new TaskError('服务正在停止，请稍后重试', 503)
      if (current.deletedAt || current.purgePending) throw new TaskError('请先恢复历史，清理中的记录不能获取结果', 409)
      if (!hasOriginalResult(current) || !this.options.resumable?.(current)) throw new TaskError('没有可继续获取的原任务，请核对结果后调整草稿', 409)
      if (current.manualResumeKey === key || current.status === 'completed' && current.result) return
      if ((current.manualResumeVersion ?? 0) !== expectedVersion) throw new TaskError('任务状态已变化，请刷新后核对', 409)
      if (['queued', 'running'].includes(current.status)) return
      if (this.isExecuting(id)) throw new TaskError('原请求尚在处理中，请等待原结果', 409)
      if (!canResumeResult(current)) throw new TaskError('原任务不能继续获取，请查看失败原因', 409)
      current.manualResumeKey = key
      current.manualResumeVersion = (current.manualResumeVersion ?? 0) + 1
      current.status = 'queued'
      current.retryCount = 0
      current.nextRetryAt = new Date(Math.max(Date.now(), Date.parse(current.nextRetryAt || '') || 0)).toISOString()
      delete current.runnerId; delete current.runnerPid
      claimed = true
    })
    if (claimed) { this.scopes.set(scope.workspaceId, scope); await this.start(); this.schedule() }
    return job
  }
  async acknowledge(scope: GenerationTaskScope, id: string) {
    const job = await this.change(scope, id, job => { job.acknowledgedAt = new Date().toISOString() })
    this.schedule(); return job
  }
  async trash(scope: GenerationTaskScope, id: string, deleted: boolean) {
    const job = await this.change(scope, id, job => {
      if (job.purgePending) throw new TaskError('已开始永久清理，请继续清理或使用备份恢复', 409)
      if (['queued', 'running'].includes(job.status) || this.isExecuting(id)) throw new TaskError('请先取消排队项或等待执行结束', 409)
      if (deleted) job.deletedAt = new Date().toISOString(); else delete job.deletedAt
    })
    this.schedule(); return job
  }
  isExecuting(id: string) { return this.executing.has(id) || this.pendingWrites.has(id) }
  async retryNow(scope: GenerationTaskScope, id: string) {
    if (this.disposed) throw new TaskError('服务正在停止，请稍后重试', 503)
    this.scopes.set(scope.workspaceId, scope)
    const job = await this.change(scope, id, async (current, resources) => {
      if (current.status !== 'queued' || current.deletedAt || current.purgePending ||
          current.providerNetworkPaused || hasOriginalResult(current) || this.isExecuting(id)) {
        throw new TaskError('当前任务不能提前重试', 409)
      }
      const sets = await this.providerResources(scope, resources)
      const provider = current.input.provider
      const states = mergeProviderStates(sets.map(set => set.resources))
      const now = Date.now()
      const state = isCloudProvider(provider) ? states[provider] : undefined
      if (upstreamRetryTime(state) > now) throw new TaskError('上游服务要求等待，暂不能提前重试', 409)
      if (current.retryNowRequested) return
      const hasOtherReservation = sets.some(set => set.resources.generationTasks?.some(other =>
        other.id !== id && other.input.provider === provider && other.status === 'queued' && other.retryNowRequested))
      if (hasOtherReservation || this.hasProviderProbe(provider)) {
        throw new TaskError('该通道已有提前试一次任务等待执行', 409)
      }
      const wait = isCloudProvider(provider) ? activeGenerationProviderWaits(states, now)[provider] : undefined
      if (Math.max(timestamp(wait?.until), timestamp(current.nextRetryAt)) <= now) {
        throw new TaskError('当前任务没有等待重试或冷却', 409)
      }
      delete current.nextRetryAt
      current.retryNowRequested = true
    })
    await this.start()
    this.schedule()
    return job
  }
  async providerWaits(scope: GenerationTaskScope) {
    this.scopes.set(scope.workspaceId, scope)
    const repository = this.options.repository
    if (repository instanceof JsonGalleryRepository) {
      return activeGenerationProviderWaits(repository.readOnlySnapshot().resources.generationProviderStates)
    }
    const resources = await Promise.all([...this.scopes.values()].map(entry => this.read(entry)))
    return activeGenerationProviderWaits(mergeProviderStates(resources))
  }
  async providerCooldowns(scope: GenerationTaskScope) {
    return waitDeadlines(await this.providerWaits(scope))
  }
  // JSON uses one shared index; other repository implementations may store per scope.
  private async providerResources(scope: GalleryScope, resources: GalleryResources) {
    const sets = [{ scope, resources }]
    if (!(this.options.repository instanceof JsonGalleryRepository)) {
      for (const other of this.scopes.values()) if (other.workspaceId !== scope.workspaceId) {
        sets.push({ scope: other, resources: await this.read(other) })
      }
    }
    return sets
  }
  async clearProviderCooldowns(scope: GenerationTaskScope, providers: readonly Provider[]) {
    if (!providers.length) return
    for (const provider of providers) {
      this.providerStateVersions.set(provider, (this.providerStateVersions.get(provider) ?? 0) + 1)
    }
    await this.options.coordinator.run(async () => {
      for (const set of await this.providerResources(scope, await this.read(scope))) {
        const states = set.resources.generationProviderStates
        if (!states || !providers.some(provider => Object.hasOwn(states, provider))) continue
        for (const provider of providers) delete states[provider]
        await this.save(set.scope, set.resources)
      }
    })
    if (this.started) this.schedule()
  }
  // Provider and task changes share the same coordinator transaction.
  private async persistProviderState(sets: Awaited<ReturnType<GenerationTaskQueue['providerResources']>>, provider: Provider, state: GenerationProviderState) {
    for (const [index, set] of sets.entries()) {
      set.resources.generationProviderStates = { ...set.resources.generationProviderStates, [provider]: state }
      if (index !== 0) await this.save(set.scope, set.resources)
    }
  }
  private overloadDelay(provider: Provider, count: number, state: GenerationProviderState, now: number) {
    if (this.options.retryDelayMs) return Math.ceil(this.options.retryDelayMs(count))
    const anchor = timestamp(state.lastSuccessStartedAt)
    if (provider === 'google' && count === 1 && anchor > 0 && now - anchor < GOOGLE_ALIGN_WINDOW_MS + 5_000) {
      const remaining = Math.max(GOOGLE_ALIGN_MIN_WAIT_MS, anchor + GOOGLE_ALIGN_WINDOW_MS - now)
      return Math.min(MAX_COOLDOWN_MS, Math.round(remaining * (1 + Math.random() * .15)))
    }
    const delays = provider === 'google' ? GOOGLE_OVERLOAD_DELAYS : OVERLOAD_DELAYS
    const base = delays[Math.min(count - 1, delays.length - 1)]
    return Math.min(MAX_COOLDOWN_MS, Math.round(base * (1 + Math.random() * .25)))
  }
  private async recordOverload(scope: GenerationTaskScope, resources: GalleryResources, provider: Provider, failure: GenerationFailure, run: RunningExecution) {
    const sets = await this.providerResources(scope, resources)
    const state = mergeProviderStates(sets.map(set => set.resources))[provider] ?? initialProviderState()
    const now = Date.now()
    const epoch = state.cooldownEpoch ?? 0
    const cooling = inCooldown(state, now)
    const stale = cooling && run.claimedCooldownEpoch < epoch
    let softUntil = cooldownTime(state)
    if (!stale) {
      const count = state.consecutiveRateLimits + 1
      if (!cooling) state.cooldownEpoch = epoch + 1
      state.consecutiveRateLimits = count
      softUntil = Math.min(now + MAX_COOLDOWN_MS, Math.max(softUntil, now + this.overloadDelay(provider, count, state, now)))
      if (provider === 'google') {
        const lastOverload = timestamp(state.lastOverloadAt)
        const recent = lastOverload > 0 && now - lastOverload < GOOGLE_RECENT_OVERLOAD_WINDOW_MS
        setPacingGear(state, effectivePacingState(state, now).gear || count >= 2 || recent ? 2 : 1)
      }
      state.lastOverloadAt = new Date(now).toISOString()
    }
    const upstreamUntil = Math.max(upstreamRetryTime(state), now + retryAfterDelay(failure, now))
    if (upstreamUntil > now) state.upstreamRetryUntil = new Date(upstreamUntil).toISOString()
    const until = Math.max(softUntil, upstreamRetryTime(state))
    state.cooldownUntil = new Date(until).toISOString()
    await this.persistProviderState(sets, provider, state)
    return until
  }
  private retryDelay(retryCount: number, delays: number[], cap: number, failure: GenerationFailure) {
    const base = delays[Math.max(0, Math.min(retryCount - 1, delays.length - 1))]
    const delay = this.options.retryDelayMs?.(retryCount) ?? Math.min(cap, Math.round(base * (1 + Math.random() * .25)))
    return Math.ceil(Math.max(delay, retryAfterDelay(failure, Date.now())))
  }
  private armRetryWake(delayMs: number) {
    if (this.disposed) return
    const deadline = Date.now() + Math.max(5, delayMs)
    if (deadline >= this.retryWakeAt) return
    this.retryWakeAt = deadline
    if (this.retryWake) clearTimeout(this.retryWake)
    this.retryWake = setTimeout(() => { this.retryWake = undefined; this.retryWakeAt = Infinity; this.schedule() }, Math.min(2_147_483_647, Math.max(5, delayMs)))
    this.retryWake.unref?.()
  }
  private hasProviderProbe(provider: GenerationTask['input']['provider']) {
    const matches = (run: RunningExecution) => run.provider === provider && run.isProbeAttempt
    return [...this.executing.values()].some(matches) || [...this.pendingWrites.values()].some(({ run }) => matches(run))
  }
  private nextClaim(jobs: readonly GenerationTask[], states?: Readonly<ProviderStates>) {
    const queued = jobs.filter(job => job.status === 'queued')
    if (queued.length === 0) return
    const occupied = jobs.filter(job => (job.status === 'running' && !this.blockedReceipts.has(job.id)) || this.executing.has(job.id))
    const now = Date.now()
    return queued.filter(job => {
      if (this.isExecuting(job.id)) return false
      const provider = job.input.provider
      const supported = isImageGenerationProviderName(provider)
      const state = isCloudProvider(provider) ? states?.[provider] : undefined
      const probeOnly = inCooldown(state, now) || this.hasProviderProbe(provider)
      const pacing = provider === 'google' && !probeOnly ? effectivePacingState(state, now) : undefined
      const eligible = Math.max(upstreamRetryTime(state), job.retryNowRequested ? 0 :
        Math.max(timestamp(job.nextRetryAt), effectiveCooldown(state), pacing?.until ?? 0))
      if (eligible > now) {
        this.armRetryWake(eligible - now)
        return false
      }
      const limit = probeOnly ? 1 : (supported ? this.options.maxConcurrentByProvider?.[provider] : undefined) ?? DEFAULT_PROVIDER_CONCURRENCY
      const sameProvider = occupied.filter(other =>
        // Keep the half-open slot reserved until the probe's result is persisted.
        (probeOnly || !this.pendingWrites.has(other.id)) &&
        (isLocalImageProvider(provider) ? isLocalImageProvider(other.input.provider) : other.input.provider === provider)
      )
      // A paced slot is reserved through preparation, before its start time is known.
      if (pacing?.gear && sameProvider.some(other => !other.attempts?.at(-1)?.sent)) return false
      return sameProvider.length < limit
    }).sort((a, b) => Number(!!b.retryNowRequested) - Number(!!a.retryNowRequested) ||
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0]
  }
  private async claim(sharedScope?: GalleryScope): Promise<{ job: GenerationTask; context: ClaimContext } | null> {
    return this.options.coordinator.run(async () => {
      if (this.disposed) return null
      const sets: Array<{ scope: GalleryScope; resources: GalleryResources }> = []
      for (const scope of sharedScope ? [sharedScope] : this.scopes.values()) sets.push({ scope, resources: await this.read(scope) })
      const jobs = [...new Map(sets.flatMap(set => set.resources.generationTasks || []).map(job => [job.id, job])).values()]
      const states = sharedScope ? sets[0].resources.generationProviderStates : mergeProviderStates(sets.map(set => set.resources))
      const next = this.nextClaim(jobs, states)
      if (!next) return null
      const set = sharedScope ? sets[0] : sets.find(set => set.scope.workspaceId === next.scope.workspaceId)!
      const claimed = set.resources.generationTasks!.find(job => job.id === next.id)!
      const provider = claimed.input.provider
      const state = isCloudProvider(provider) ? states?.[provider] : undefined
      const context: ClaimContext = {
        claimedCooldownEpoch: state?.cooldownEpoch ?? 0,
        isProbeAttempt: inCooldown(state, Date.now()),
        wasRetryNow: !!claimed.retryNowRequested,
      }
      if (!claimed.upstreamTaskId) delete claimed.requestStartedAt
      claimed.status = 'running'; claimed.runnerId = this.runnerId; claimed.runnerPid = process.pid; claimed.startedAt ||= new Date().toISOString(); claimed.updatedAt = new Date().toISOString()
      claimed.attemptCount = (claimed.attemptCount || 0) + 1
      claimed.attempts = [...(claimed.attempts || []), { sequence: claimed.attemptCount, startedAt: new Date().toISOString(), sent: false, outcome: 'running' as const }]
      delete claimed.nextRetryAt
      delete claimed.retryNowRequested
      await this.save(set.scope, set.resources); return { job: claimed, context }
    })
  }
  private ownsAttempt(current: GenerationTask, job: GenerationTask) {
    return current.status === 'running' && current.runnerId === this.runnerId && current.attemptCount === job.attemptCount && !current.purgePending
  }
  private async applyCompletion(current: GenerationTask, resources: GalleryResources, receipt: Pick<GenerationReceipt, 'result' | 'completedAt'>, sequence?: number, updateCooldown: boolean = true, run?: RunningExecution) {
    current.status = 'completed'
    current.result = receipt.result
    current.completedAt = receipt.completedAt
    current.workSavePending = !!this.options.saveWork
    delete current.error
    delete current.failure
    if (current.attempts) current.attempts = current.attempts.slice(-8)
    const attempt = current.attempts?.find(entry => entry.sequence === sequence)
    if (attempt) {
      attempt.outcome = 'completed'
      attempt.endedAt = receipt.completedAt
      delete attempt.failure
    }
    const provider = current.input.provider
    if (!isCloudProvider(provider) || (run && !updateCooldown)) return
    const sets = await this.providerResources(current.scope, resources)
    const previous = mergeProviderStates(sets.map(set => set.resources))[provider]
    const state = previous ? { ...previous } : initialProviderState()
    const started = attempt?.requestStartedAt || current.requestStartedAt
    if (started && timestamp(started) > timestamp(state.lastSuccessStartedAt)) state.lastSuccessStartedAt = started
    const now = Date.now()
    const currentEpoch = run?.claimedCooldownEpoch === (state.cooldownEpoch ?? 0)
    if (updateCooldown && currentEpoch) {
      if (inCooldown(state, now)) {
        if (run?.isProbeAttempt) {
          state.consecutiveRateLimits = 0
          state.cooldownUntil = new Date(0).toISOString()
          delete state.upstreamRetryUntil
        }
      } else if (provider === 'google' && state.pacingGear) {
        const { gear } = effectivePacingState(state, now)
        const remaining = (state.pacingRemainingSuccesses ?? 1) - 1
        if (gear && remaining > 0) state.pacingRemainingSuccesses = remaining
        else setPacingGear(state, gear === 2 ? 1 : 0)
      }
    }
    if (!isDeepStrictEqual(previous ?? initialProviderState(), state)) await this.persistProviderState(sets, provider, state)
  }
  private async removeReceipt(id: string) {
    try { await this.options.removeReceipt?.(id) }
    catch { console.warn('[generation] 已保存到图库索引，但未能清理落盘回执') }
  }
  private async complete(job: GenerationTask, output: ExecutionOutput, stateVersion: number | undefined, endedAt: number, run: RunningExecution) {
    const { afterReceiptSaved, completedAt = new Date().toISOString(), ...result } = output
    const current = await this.change(job.scope, job.id, async (current, resources) => {
      if (!this.ownsAttempt(current, job)) throw new TaskError('任务所有者已变化', 409)
      await this.applyCompletion(current, resources, { result, completedAt }, job.attemptCount, this.isCurrentProviderVersion(job, stateVersion), run)
    })
    this.logAttempt(current, endedAt, 'success', run)
    await this.removeReceipt(job.id)
    if (afterReceiptSaved) this.options.coordinator.detached(async () => {
      try { await afterReceiptSaved() } catch { console.warn('[local-image] Mac 图片已保存，远端副本清理未完成') }
    })
  }
  private workSaveDue(job: GenerationTask) {
    return job.status === 'completed' && job.workSavePending && (this.workSaveRetries.get(job.id)?.nextAt ?? 0) <= Date.now()
  }
  private async savePendingWorks(scopes: Iterable<GalleryScope> = this.scopes.values()) {
    if (!this.options.saveWork) return
    for (const scope of scopes) {
      await this.options.coordinator.run(async () => {
        const resources = await this.read(scope)
        let changed = false
        for (const job of resources.generationTasks || []) {
          if (!this.workSaveDue(job)) continue
          try {
            job.workAssetId = await this.options.saveWork!(job)
            job.workSavePending = false
            delete job.workSaveError
            this.workSaveRetries.delete(job.id)
            changed = true
          } catch (error) {
            const message = error instanceof Error ? error.message : '作品入库暂时失败'
            const failures = (this.workSaveRetries.get(job.id)?.failures ?? 0) + 1
            const delay = Math.min(5_000 * 2 ** Math.min(failures - 1, 6), 60_000)
            this.workSaveRetries.set(job.id, { failures, nextAt: Date.now() + delay })
            this.armRetryWake(delay)
            if (job.workSaveError !== message) {
              job.workSaveError = message
              changed = true
            }
          }
        }
        if (changed) await this.save(scope, resources)
      })
    }
  }
  private schedule() { this.options.coordinator.detached(() => { void this.wake().catch(() => {}) }) }
  private runTask({ job, context }: { job: GenerationTask; context: ClaimContext }) {
    if (this.disposed) return
    const controller = new AbortController()
    const provider = job.input.provider
    const stateVersion = isCloudProvider(provider) ? this.providerStateVersions.get(provider) : undefined
    const active = () => this.executing.get(job.id) === run && !controller.signal.aborted
    const settle = (write: (endedAt: number) => Promise<void>) => {
      if (!active()) return
      clearTimeout(run.timeout)
      this.executing.delete(job.id)
      const endedAt = Date.now()
      this.pendingWrites.set(job.id, { write: () => write(endedAt), run })
      this.schedule()
    }
    const timeout = setTimeout(() => {
      const error = new TaskError('等待生成结果超时', 504, true)
      settle(endedAt => this.handleFailure(job, error, stateVersion, endedAt, run))
      controller.abort(error)
    }, this.options.timeoutMs ?? 20 * 60_000)
    timeout.unref?.()
    const run: RunningExecution = { ...context, controller, timeout, provider }
    this.executing.set(job.id, run)
    const execution = Promise.resolve().then(() => {
      controller.signal.throwIfAborted()
      return this.options.execute(job, {
        signal: controller.signal,
        onRequestStarted: async (upstreamId, snapshot) => {
          let deferredUntil = 0
          try {
            await this.change(job.scope, job.id, async (current, resources) => {
              if (!active() || !this.ownsAttempt(current, job)) throw new TaskError('任务所有者已变化，未发送请求', 409)
              const attempt = current.attempts?.find(a => a.sequence === job.attemptCount)
              if (!attempt?.requestStartedAt) {
                if (isCloudProvider(provider)) {
                  const sets = await this.providerResources(job.scope, resources)
                  const state = mergeProviderStates(sets.map(set => set.resources))[provider] ?? initialProviderState()
                  const now = Date.now()
                  const currentEpoch = state.cooldownEpoch ?? 0
                  const currentProbe = run.isProbeAttempt && run.claimedCooldownEpoch === currentEpoch
                  const pacing = provider === 'google' ? effectivePacingState(state, now) : undefined
                  const cooling = inCooldown(state, now)
                  const localUntil = cooling ? effectiveCooldown(state) : pacing?.until ?? 0
                  const mayBypass = currentProbe || (run.wasRetryNow && run.claimedCooldownEpoch === currentEpoch)
                  const stalePreparation = cooling && run.claimedCooldownEpoch < currentEpoch
                  const waitUntil = Math.max(upstreamRetryTime(state), mayBypass ? 0 : localUntil)
                  if (!hasOriginalResult(current) && (waitUntil > now || stalePreparation)) {
                    // Even if the deadline already elapsed, re-enter through claim
                    // so only one prepared job becomes the new round's probe.
                    deferredUntil = Math.max(waitUntil, now)
                    current.status = 'queued'
                    current.attemptCount = (current.attemptCount ?? 1) - 1
                    current.attempts = current.attempts?.filter(entry => entry !== attempt)
                    delete current.runnerId
                    delete current.runnerPid
                    return
                  }
                  run.pacingGear = pacing?.gear ?? 0
                  const previousStart = timestamp(state.lastRequestStartedAt)
                  if (previousStart) run.gapFromPrevMs = Math.max(0, now - previousStart)
                  if (pacing?.gear === 0) setPacingGear(state, 0)
                  state.lastRequestStartedAt = new Date(now).toISOString()
                  current.requestStartedAt = state.lastRequestStartedAt
                  await this.persistProviderState(sets, provider, state)
                } else current.requestStartedAt = new Date().toISOString()
              }
              if (attempt) {
                attempt.sent = true
                attempt.requestStartedAt ||= current.requestStartedAt
                current.attempts = current.attempts?.slice(-8)
              }
              if (upstreamId) current.upstreamTaskId = upstreamId
              if (snapshot && isLocalImageProvider(current.input.provider)) current.input.execution = structuredClone(snapshot)
              delete current.error; delete current.failure
            })
          } catch (error) {
            if (error instanceof TaskError) throw error
            const message = '请求发送时间未能保存，未发送生成请求，请检查存储空间和权限'
            throw new TaskError(message, 500, false, false, { category: 'storage', message, retryable: false, uncertain: false })
          }
          if (deferredUntil) {
            this.armRetryWake(deferredUntil - Date.now())
            throw new DeferredRequest('通道暂时等待，未发送请求', 409)
          }
        },
        onUpstreamTask: async (id, snapshot) => {
          if (!active()) throw new TaskError('任务所有者已变化', 409, true)
          // The adapter already received a paid upstream result. Register it before
          // waiting for a gallery writer; the timeout cannot undo this side effect.
          run.upstreamId = id
          await this.change(job.scope, job.id, current => {
            if (!this.ownsAttempt(current, job)) throw new TaskError('任务所有者已变化', 409, true)
            current.upstreamTaskId = id
            if (snapshot && isLocalImageProvider(current.input.provider)) current.input.execution = structuredClone(snapshot)
          })
        },
      })
    })
    void execution.then(
      output => settle(endedAt => this.complete(job, output, stateVersion, endedAt, run)),
      error => settle(endedAt => this.handleFailure(job, error, stateVersion, endedAt, run)),
    )
  }
  private isCurrentProviderVersion(job: GenerationTask, stateVersion: number | undefined) {
    const provider = job.input.provider
    return !isCloudProvider(provider) || this.providerStateVersions.get(provider) === stateVersion
  }
  private logAttempt(job: GenerationTask, endedAt: number, outcome: 'success' | GenerationFailure['category'], run: RunningExecution, retryAt = 0) {
    const attempt = job.attempts?.at(-1)
    if (!attempt || (!attempt.sent && !hasOriginalResult(job))) return
    const { provider, model } = job.input
    const loggedProvider = isImageGenerationProviderName(provider) ? provider : 'retired'
    // Custom model IDs are user-supplied, and may accidentally contain a credential or URL.
    const loggedModel = IMAGE_GENERATION_MODEL_DEFINITIONS.some(entry => entry.provider === provider && entry.model === model)
      ? model : 'custom'
    const status = job.failure?.httpStatus
    const statusField = status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? ` status=${status}` : ''
    const retryField = retryAt ? ` retryInMs=${Math.max(0, retryAt - Date.now())}` : ''
    const maxAttempts = (job.maxRetries ?? this.options.maxRetries ?? OVERLOAD_DELAYS.length) + 1
    const number = (job.retryCount ?? 0) + (job.status === 'queued' ? 0 : 1)
    const durationMs = Math.max(0, endedAt - Date.parse(attempt.requestStartedAt || attempt.startedAt))
    const gear = run.pacingGear === undefined ? '' : ` pacingGear=${run.pacingGear}`
    const gap = run.gapFromPrevMs === undefined ? '' : ` gapFromPrevMs=${run.gapFromPrevMs}`
    const probe = run.isProbeAttempt ? ' probe=1' : ''
    console.info(`[generation-attempt] provider=${loggedProvider} model=${loggedModel} attempt=${number}/${Math.max(number, maxAttempts)} outcome=${outcome}${statusField}${retryField} durationMs=${durationMs}${gear}${gap}${probe}`)
  }
  private async handleFailure(job: GenerationTask, error: unknown, stateVersion: number | undefined, endedAt: number, run: RunningExecution) {
    if (error instanceof DeferredRequest) return
    let settled = false
    let eligibleAt = 0
    const current = await this.change(job.scope, job.id, async (current, resources) => {
      if (!this.ownsAttempt(current, job)) return
      if (run.upstreamId) current.upstreamTaskId = run.upstreamId
      const retryCount = current.retryCount ?? 0
      const failure = error instanceof TaskError && error.failure
        ? { ...error.failure }
        : describeImageGenerationFailure(error)
      if (current.attempts) current.attempts = current.attempts.slice(-8)
      const attempt = current.attempts?.find(entry => entry.sequence === job.attemptCount)
      const original = hasOriginalResult(current)
      const overload = isProviderOverload(failure)
      const transient = failure.category === 'network' || failure.category === 'unavailable'
      const transientDownload = failure.category === 'download' &&
        (!failure.httpStatus || failure.httpStatus >= 500 || failure.httpStatus === 429) &&
        failure.providerCode !== 'UNTRUSTED_IMAGE_URL'
      const queryRetry = original && this.options.resumable?.(current) && (overload || transient || transientDownload)
      failure.retryable = original ? !!queryRetry : overload || transient
      const maxRetries = this.options.maxRetries ?? (overload ? OVERLOAD_DELAYS.length : queryRetry ? 3 : TRANSIENT_DELAYS.length)
      if (failure.retryable) current.maxRetries = maxRetries
      const canRetry = failure.retryable && retryCount < maxRetries
      if (queryRetry) {
        failure.message = '原任务结果查询或取图暂时失败，不会重新生成'
      } else if (attempt?.sent && transient && failure.uncertain) {
        const reason = failure.category === 'network' ? '请求超时或连接中断' : '生成服务返回错误'
        failure.message = canRetry ? `${reason}，前次请求结果未确认`
          : `${reason}，上游可能仍在处理；如需重新生成请手动再试一次`
      } else if (error instanceof TaskError && !error.failure && !overload && !transient) {
        failure.message = safeGenerationDetail(error.message)
        failure.uncertain = error.uncertain
      }
      current.failure = failure
      if (attempt) {
        attempt.outcome = 'failed'
        attempt.failure = structuredClone(failure)
        attempt.endedAt = new Date(endedAt).toISOString()
      }
      let cooldown = 0
      if (overload && isCloudProvider(current.input.provider) && this.isCurrentProviderVersion(job, stateVersion)) {
        cooldown = await this.recordOverload(job.scope, resources, current.input.provider, failure, run)
        this.armRetryWake(cooldown - Date.now())
      }
      delete current.runnerId
      delete current.runnerPid
      settled = true
      if (canRetry) {
        current.status = 'queued'
        current.retryCount = retryCount + 1
        const now = Date.now()
        if (cooldown > 0) {
          eligibleAt = cooldown
        } else {
          eligibleAt = now + this.retryDelay(current.retryCount, overload ? OVERLOAD_DELAYS : TRANSIENT_DELAYS,
            overload ? MAX_COOLDOWN_MS : 30_000, failure)
        }
        current.nextRetryAt = new Date(eligibleAt).toISOString()
        current.error = `自动重试中（第 ${current.retryCount}/${maxRetries} 次）：${failure.message}`
        this.armRetryWake(eligibleAt - Date.now())
        return
      }
      current.status = 'failed'
      current.error = failure.retryable ? `自动重试已用尽（${maxRetries} 次）：${failure.message}` : failure.message
    })
    if (settled) this.logAttempt(current, endedAt, current.failure!.category, run, eligibleAt)
  }
  private async flushPendingWrites() {
    let failed = false
    for (const [id, pending] of this.pendingWrites) {
      try {
        await pending.write()
        if (this.pendingWrites.get(id) === pending) this.pendingWrites.delete(id)
      } catch { failed = true }
    }
    return failed
  }
  private async wakeJson(repository: JsonGalleryRepository) {
    if (this.idleSnapshot && this.idleSnapshot.revision === repository.snapshotRevision() && Date.now() < this.idleSnapshot.nextWakeAt) return
    this.idleSnapshot = undefined
    let snapshot = repository.readOnlySnapshot()
    if (this.blockedReceipts.size) {
      const running = new Set(snapshot.resources.generationTasks?.filter(job => job.status === 'running').map(job => job.id))
      for (const id of this.blockedReceipts) if (!running.has(id)) this.blockedReceipts.delete(id)
    }
    this.discoverScopes(snapshot.resources)
    if (this.workSaveRetries.size) {
      const pendingIds = new Set(snapshot.resources.generationTasks?.filter(job => job.status === 'completed' && job.workSavePending).map(job => job.id))
      for (const id of this.workSaveRetries.keys()) if (!pendingIds.has(id)) this.workSaveRetries.delete(id)
    }

    if (this.hasInterruptedTask(snapshot.resources)) {
      await this.recover(this.jsonScopes())
      snapshot = repository.readOnlySnapshot()
    }
    if (this.options.saveWork && snapshot.resources.generationTasks?.some(job => this.workSaveDue(job))) {
      await this.savePendingWorks(this.jsonScopes())
      snapshot = repository.readOnlySnapshot()
    }
    while (!this.disposed) {
      const jobs = snapshot.resources.generationTasks || []
      if (this.wakeRequested && this.pendingWrites.size) return
      const next = this.nextClaim(jobs, snapshot.resources.generationProviderStates)
      if (!next) {
        // Running jobs must still be checked for a dead owner even if JSON didn't change.
        let nextWakeAt = Infinity
        for (const job of jobs) {
          if (job.status === 'queued' || job.status === 'running') return
          if (job.status === 'completed' && this.options.saveWork && job.workSavePending) {
            nextWakeAt = Math.min(nextWakeAt, this.workSaveRetries.get(job.id)?.nextAt ?? 0)
          }
        }
        this.idleSnapshot = { revision: snapshot.revision, nextWakeAt }
        return
      }
      const job = await this.claim(next.scope)
      if (!job) return
      this.runTask(job)
      snapshot = repository.readOnlySnapshot()
    }
  }
  private async wake() {
    if (this.disposed) return
    if (this.wakeFinished) { this.wakeRequested = true; return }
    let finish!: () => void
    this.wakeFinished = new Promise(resolve => { finish = resolve })
    try {
      const writeFailed = await this.flushPendingWrites()
      const repository = this.options.repository
      if (repository instanceof JsonGalleryRepository) await this.wakeJson(repository)
      else {
        await this.recover()
        await this.savePendingWorks()
        while (!this.disposed) {
          if (this.wakeRequested && this.pendingWrites.size) break
          const job = await this.claim()
          if (!job) break
          this.runTask(job)
        }
      }
      this.storageBlocked = false
      this.lastError = writeFailed ? '部分任务结果暂未写入，将重试保存' :
        this.blockedReceipts.size ? UNREADABLE_RECEIPT : null
    } catch (error) { this.reportStorageFailure(error) }
    finally {
      this.wakeFinished = undefined
      finish()
      if (this.wakeRequested) {
        this.wakeRequested = false
        this.schedule()
      }
    }
  }
  private reportStorageFailure(error: unknown) {
    const message = error instanceof GenerationTaskIndexError ? error.message : '任务存储暂不可用，已暂停处理并保留现有文件'
    if (!this.storageBlocked || this.lastError !== message) console.warn(`[generation] ${message}`)
    this.lastError = message
    this.storageBlocked = true
  }
  stop() {
    this.disposed = true
    this.stopping ??= this.drain()
    return this.stopping
  }
  private async drain() {
    clearInterval(this.timer)
    clearTimeout(this.retryWake)
    for (const { controller, timeout } of this.executing.values()) {
      clearTimeout(timeout)
      controller.abort()
    }
    this.executing.clear()
    try {
      await this.started
      await this.wakeFinished
      await this.flushPendingWrites()
      // Wait behind any already-admitted mutation before releasing task ownership.
      await this.options.coordinator.run(() => {})
    } finally {
      liveRunners.delete(this.runnerId)
    }
  }
}
