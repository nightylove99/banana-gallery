import { imageAssetUrl, readApiJson, withApiResponse, workDownloadUrl } from '@/api'
import type { GenerationTask } from '@/types'

export const AUTO_DOWNLOAD_PREFERENCE_KEY = 'banana-generation-auto-download'

export function readAutoDownloadPreference(): boolean | null {
  try {
    const value = window.localStorage.getItem(AUTO_DOWNLOAD_PREFERENCE_KEY)
    if (value === 'true') return true
    if (value === 'false') return false
  } catch { /* A browser can block access to local storage. */ }
  return null
}

export function resolveAutoDownloadEnabled(preference: boolean | null, serverArchiveEnabled?: boolean): boolean {
  return preference ?? (serverArchiveEnabled !== true)
}

function downloadFile(src: string, filename: string) {
  const anchor = document.createElement('a')
  anchor.href = src
  anchor.download = filename
  anchor.click()
}

function downloadGenerationResult(filename: string, src = imageAssetUrl(filename)) {
  if (!filename || /[/\\]/.test(filename)) throw new Error('图片文件名无效，无法下载')
  downloadFile(src, filename)
}

function downloadWorkJpeg(id: string) {
  // The attachment response supplies the filename, including the server's date and work code.
  downloadFile(workDownloadUrl(id), '')
}

async function checkWorkJpeg(id: string) {
  await withApiResponse(workDownloadUrl(id), { method: 'HEAD', cache: 'no-store' }, async response => {
    if (!response.ok || response.redirected || !response.headers.get('Content-Type')?.startsWith('image/jpeg')) {
      await readApiJson(response, '作品暂不可下载')
      throw new Error('作品暂不可下载')
    }
  })
}

export async function downloadGenerationImage(filename: string, workId?: string, src?: string) {
  // The linked entry can have been trashed since this task or its gallery data was loaded.
  if (workId && await checkWorkJpeg(workId).then(() => true).catch(() => false)) {
    downloadWorkJpeg(workId)
    return
  }
  downloadGenerationResult(filename, src)
}

async function dispatchAutomaticDownload(id: string, canDownload: () => boolean) {
  await checkWorkJpeg(id)
  if (!canDownload()) return false
  downloadWorkJpeg(id)
  return true
}

type DownloadState = { pending: string[]; triggered: string[] }
type DownloadTask = Pick<GenerationTask, 'id' | 'status' | 'deletedAt' | 'workAssetId' | 'workSavePending'>
type Options = {
  storage: () => Pick<Storage, 'getItem' | 'setItem'>
  /** Undefined while loading runtime settings: track tasks without dispatching yet. */
  enabled?: () => boolean | undefined
  download?: (workId: string) => void | Promise<void>
  lock?: (name: string, work: () => void | Promise<void>) => Promise<void>
}

/** A page observes new work; an initial snapshot never downloads old successes. */
export class GenerationDownloads {
  private seen: Set<string> | null = null
  // Full-history IDs remain known even when they are absent from the latest poll.
  private remembered = new Set<string>()
  private dispatched = new Set<string>()
  private queue: Promise<void> = Promise.resolve()
  private readonly key: string

  private readonly options: Options

  constructor(scope: string, options: Options) {
    this.options = options
    this.key = `banana-generation-downloads:v1:${scope}`
  }

  private read(): DownloadState {
    const raw = this.options.storage().getItem(this.key)
    if (!raw) return { pending: [], triggered: [] }
    const value = JSON.parse(raw) as DownloadState
    if (!Array.isArray(value.pending) || !Array.isArray(value.triggered) ||
      ![...value.pending, ...value.triggered].every(id => typeof id === 'string')) {
      throw new Error('自动下载记录无法读取，请在结果区手动下载')
    }
    return value
  }

  private write(state: DownloadState, force = false) {
    const storage = this.options.storage(), encoded = JSON.stringify(state)
    if (force || storage.getItem(this.key) !== encoded) storage.setItem(this.key, encoded)
  }

  private run(work: () => void | Promise<void>) {
    const next = this.queue.catch(() => {}).then(() => this.options.lock
      ? this.options.lock(this.key, work)
      : work())
    this.queue = next
    return next
  }

  watch(id: string) {
    return this.run(() => {
      const state = this.read()
      if (!state.pending.includes(id) && !state.triggered.includes(id)) {
        state.pending.push(id)
        this.write(state)
      }
    })
  }

  remember(tasks: DownloadTask[]) {
    const ids = tasks.map(job => job.id)
    return this.run(() => {
      for (const id of ids) this.remembered.add(id)
    })
  }

  private enabled() {
    return this.options.enabled ? this.options.enabled() : true
  }

  observe(tasks: DownloadTask[]) {
    // Poll data must remain a snapshot even if a caller later mutates its list.
    const snapshot = tasks.map(({ id, status, deletedAt, workAssetId, workSavePending }) =>
      ({ id, status, deletedAt, workAssetId, workSavePending }))
    return this.run(async () => {
      const state = this.read()
      const pending = new Set(state.pending), triggered = new Set(state.triggered)
      const previous = this.seen
      this.seen = new Set(snapshot.map(job => job.id))
      const enabled = this.enabled()
      for (const job of snapshot) {
        if (job.deletedAt || job.status === 'cancelled' || job.status === 'failed') {
          pending.delete(job.id)
          continue
        }
        const savingWork = job.status === 'completed' && !job.workAssetId && job.workSavePending
        if (job.status === 'completed' && !savingWork && (!job.workAssetId || enabled === false)) {
          pending.delete(job.id)
          continue
        }
        const active = job.status === 'queued' || job.status === 'running'
        const isNew = previous !== null && !previous.has(job.id)
        const newlyObserved = !this.remembered.has(job.id) && (isNew || savingWork)
        if (!triggered.has(job.id) && (active || newlyObserved)) pending.add(job.id)
      }
      this.write({ pending: [...pending], triggered: [...triggered] })
      if (enabled !== true) return
      let failure: unknown
      for (const job of snapshot) {
        if (this.enabled() !== true) break
        if (job.deletedAt || job.status !== 'completed' || !job.workAssetId || !pending.has(job.id) || triggered.has(job.id)) continue
        // Check storage before dispatch without writing a false "triggered" receipt.
        this.write({ pending: [...pending], triggered: [...triggered] }, true)
        try {
          if (!this.dispatched.has(job.id)) {
            if (this.options.download) await this.options.download(job.workAssetId)
            else if (!await dispatchAutomaticDownload(job.workAssetId, () => this.enabled() === true)) continue
            this.dispatched.add(job.id)
          }
        }
        catch (error) { failure ??= error; continue }
        pending.delete(job.id)
        triggered.add(job.id)
        this.write({ pending: [...pending], triggered: [...triggered] })
        this.dispatched.delete(job.id)
      }
      if (failure) throw failure
    })
  }
}
