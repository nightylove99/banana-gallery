import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { readSharpInput } from './sharp-input.js'

type ThumbnailPriority = 'foreground' | 'background'
export type ThumbnailSize = 'standard' | 'preview' | 'agent'

const STANDARD_FORMAT_VERSION = 'thumbnails-v3-standard'
const THUMBNAIL_FORMATS = {
 standard: { version: STANDARD_FORMAT_VERSION, width: 480, height: 720, quality: 75 },
 preview: { version: 'thumbnails-v1-preview', width: 1920, height: 1920, quality: 82 },
 agent: { version: 'thumbnails-v1-agent', width: 1024, height: 1024, quality: 80 },
}
const CACHE_FILE = /^[a-f0-9]{64}\.webp$/
const ORPHAN_GRACE_MS = 60_000
const EVICTION_DELAY_MS = 30_000
const ACCESS_TOUCH_INTERVAL_MS = 60_000
const MAX_RECENT_TOUCHES = 4096

export async function thumbnailVersion(source: string): Promise<string> {
 const stat = await fs.stat(source, { bigint: true })
 // Match the millisecond precision preserved by backup and restore.
 const mtimeMs = Math.round(Number(stat.mtimeNs) / 1_000_000)
 return createHash('sha256').update(`${stat.size}:${mtimeMs}:${STANDARD_FORMAT_VERSION}`).digest('hex')
}

interface ThumbnailWaiter {
 priority: ThumbnailPriority
 resolve: () => void
 reject: (error: unknown) => void
}
interface ThumbnailJob {
 key: string
 source: string
 target: string
 size: ThumbnailSize
 started: boolean
 waiters: Set<ThumbnailWaiter>
}
interface ThumbnailCacheOptions {
 concurrency?: number
 maxBytes?: number
 evictionDelayMs?: number
 encode?: (source: string, target: string, size: ThumbnailSize) => Promise<void>
}

/** Persistent, rebuildable derivatives with a foreground-first encoder queue. */
export class ThumbnailCache {
 private readonly active = new Set<Promise<void>>()
 private readonly queue: ThumbnailJob[] = []
 private readonly pending = new Map<string, ThumbnailJob>()
 private readonly directory: string
 private readonly concurrency: number
 private readonly maxBytes?: number
 private readonly evictionDelayMs: number
 private readonly recentTouches = new Map<string, number>()
 private evictionTimer?: ReturnType<typeof setTimeout>
 private evicting = false
 private evictionRequested = false
 private clearing?: Promise<void>
 private readonly encode: NonNullable<ThumbnailCacheOptions['encode']>

 constructor(directory: string, options: ThumbnailCacheOptions = {}) {
  this.directory = directory
  this.concurrency = Math.max(1, options.concurrency ?? Math.min(4, Math.max(2, Math.floor(os.cpus().length / 2))))
  const { maxBytes } = options
  this.maxBytes = maxBytes !== undefined && Number.isSafeInteger(maxBytes) && maxBytes >= 0 ? maxBytes : undefined
  this.evictionDelayMs = options.evictionDelayMs ?? EVICTION_DELAY_MS
  this.encode = options.encode ?? (async (source, target, size) => {
   const { width, height, quality } = THUMBNAIL_FORMATS[size]
   await sharp(await readSharpInput(source), { limitInputPixels: 100_000_000 })
    .rotate()
    .resize({ width, height, fit: 'inside', withoutEnlargement: true })
    .webp({ quality, effort: 2 })
    .toFile(target)
  })
  this.scheduleEviction()
 }

 async get(source: string, size: ThumbnailSize = 'standard', version?: string, signal?: AbortSignal, logicalKey?: string): Promise<string> {
  return this.request(source, size, 'foreground', version, signal, logicalKey)
 }

 async warm(source: string, size: ThumbnailSize = 'standard', signal?: AbortSignal, logicalKey?: string, version?: string): Promise<string> {
  return this.request(source, size, 'background', version, signal, logicalKey)
 }

 keyFor(source: string, version: string, logicalKey = path.basename(source), size: ThumbnailSize = 'standard'): string {
  return createHash('sha256').update(JSON.stringify([THUMBNAIL_FORMATS[size].version, logicalKey, version])).digest('hex')
 }

 async has(source: string, version: string, logicalKey?: string): Promise<boolean> {
  return this.cacheHit(this.targetFor(this.keyFor(source, version, logicalKey)))
 }

 private targetFor(key: string): string {
  return path.join(this.directory, `${key}.webp`)
 }

 private async cacheHit(target: string, touchKey?: string): Promise<boolean> {
  try {
   const now = Date.now()
   const lastTouch = touchKey === undefined ? undefined : this.recentTouches.get(touchKey)
   if (touchKey !== undefined && (lastTouch === undefined || now - lastTouch >= ACCESS_TOUCH_INTERVAL_MS)) {
    this.recentTouches.delete(touchKey)
    this.recentTouches.set(touchKey, now)
    if (this.recentTouches.size > MAX_RECENT_TOUCHES) {
     const oldest = this.recentTouches.keys().next().value
     if (oldest !== undefined) this.recentTouches.delete(oldest)
    }
    const time = new Date(now)
    await fs.utimes(target, time, time)
   } else {
    await fs.access(target)
   }
   return true
  } catch (error) {
   if (touchKey !== undefined) this.recentTouches.delete(touchKey)
   if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
   return false
  }
 }

 private async request(source: string, size: ThumbnailSize, priority: ThumbnailPriority, version?: string, signal?: AbortSignal, logicalKey?: string): Promise<string> {
  signal?.throwIfAborted()
  const revision = version ?? await thumbnailVersion(source)
  const key = this.keyFor(source, revision, logicalKey, size)
  const target = this.targetFor(key)
  if (this.clearing) await this.clearing
  const touchKey = this.maxBytes !== undefined && priority === 'foreground' ? key : undefined
  const cached = await this.cacheHit(target, touchKey)
  signal?.throwIfAborted()
  if (cached) return target

  let job = this.pending.get(key)
  if (!job) {
   if (this.queue.length >= 64) {
    const evicted = priority === 'foreground' ? this.queue.findLast(candidate => !this.isForeground(candidate)) : undefined
    if (!evicted) throw new Error('Thumbnail queue busy')
    this.removeQueued(evicted)
    for (const waiter of evicted.waiters) waiter.reject(new Error('Thumbnail background job superseded'))
   }
   job = { key, source, target, size, started: false, waiters: new Set() }
   this.pending.set(key, job)
   this.queue.push(job)
  }
  return this.waitFor(job, priority, signal)
 }

 private waitFor(job: ThumbnailJob, priority: ThumbnailPriority, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
   const cancel = () => {
    waiter.reject(signal?.reason ?? new DOMException('Thumbnail request cancelled', 'AbortError'))
    job.waiters.delete(waiter)
    if (!job.started && !job.waiters.size) this.removeQueued(job)
    this.pump()
   }
   const cleanup = () => signal?.removeEventListener('abort', cancel)
   const waiter: ThumbnailWaiter = {
    priority,
    resolve: () => { cleanup(); resolve(job.target) },
    reject: error => { cleanup(); reject(error) },
   }
   job.waiters.add(waiter)
   signal?.addEventListener('abort', cancel, { once: true })
   this.pump()
  })
 }

 private isForeground(job: ThumbnailJob): boolean {
  for (const waiter of job.waiters) {
   if (waiter.priority === 'foreground') return true
  }
  return false
 }

 private removeQueued(job: ThumbnailJob) {
  this.queue.splice(this.queue.indexOf(job), 1)
  this.pending.delete(job.key)
 }

 private pump() {
  if (this.clearing) return
  while (this.active.size < this.concurrency && this.queue.length) {
   const foreground = this.queue.findIndex(job => this.isForeground(job))
   // A warmup may run alone, but never occupy additional encoder slots.
   if (foreground < 0 && this.active.size > 0) return
   const [job] = this.queue.splice(foreground >= 0 ? foreground : 0, 1)
   job.started = true
   const running = this.generate(job)
    .then(
     () => { for (const waiter of job.waiters) waiter.resolve() },
     error => { for (const waiter of job.waiters) waiter.reject(error) },
    )
    .finally(() => {
     this.pending.delete(job.key)
     this.active.delete(running)
     this.pump()
    })
   this.active.add(running)
  }
 }

 private async generate({ source, target, size }: ThumbnailJob) {
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
   await fs.mkdir(this.directory, { recursive: true })
   await this.encode(source, temporary, size)
   await fs.rename(temporary, target)
  } catch (error) {
   await fs.rm(temporary, { force: true }).catch(() => {})
   throw error
  }
  this.scheduleEviction()
 }

 async finishStarted(): Promise<void> {
  await Promise.all(this.active)
 }

 clear(): Promise<void> {
  this.clearing ??= this.finishStarted().then(() =>
   fs.rm(this.directory, { recursive: true, force: true }),
  ).finally(() => {
   this.recentTouches.clear()
   this.clearing = undefined
   this.pump()
  })
  return this.clearing
 }

 async pruneOrphans(validKeys: ReadonlySet<string>, signal?: AbortSignal, scannedAt = Date.now()): Promise<void> {
  signal?.throwIfAborted()
  const directory = await fs.opendir(this.directory).catch(error => {
   if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
  if (!directory) return
  for await (const entry of directory) {
   signal?.throwIfAborted()
   if (!entry.isFile() || !CACHE_FILE.test(entry.name)) continue
   const key = entry.name.slice(0, -5)
   if (validKeys.has(key) || this.pending.has(key)) continue
   const file = path.join(this.directory, entry.name)
   const stat = await fs.lstat(file).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
   })
   signal?.throwIfAborted()
   if (stat?.isFile() && stat.mtimeMs < scannedAt - ORPHAN_GRACE_MS && !this.pending.has(key)) {
    await fs.rm(file, { force: true })
   }
  }
 }

 private scheduleEviction() {
  if (this.maxBytes === undefined) return
  this.evictionRequested = true
  if (this.evictionTimer || this.evicting) return
  this.evictionTimer = setTimeout(() => {
   this.evictionTimer = undefined
   this.evictionRequested = false
   this.evicting = true
   void this.evict().catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[thumbnails] 缓存清理失败', error)
   }).finally(() => {
    this.evicting = false
    if (this.evictionRequested) this.scheduleEviction()
   })
  }, this.evictionDelayMs).unref()
 }

 private async evict() {
  const { maxBytes } = this
  if (maxBytes === undefined) return
  const entries: Array<{ file: string; bytes: number; accessedAt: number }> = []
  let totalBytes = 0
  const directory = await fs.opendir(this.directory)
  for await (const entry of directory) {
   if (!entry.isFile() || !/^[a-f0-9]{64}\.webp$/.test(entry.name)) continue
   const file = path.join(this.directory, entry.name)
   const stat = await fs.stat(file).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
   })
   if (!stat) continue
   entries.push({ file, bytes: stat.size, accessedAt: stat.mtimeMs })
   totalBytes += stat.size
  }
  if (totalBytes <= maxBytes) return
  entries.sort((first, second) => first.accessedAt - second.accessedAt)
  for (const entry of entries) {
   const current = await fs.stat(entry.file).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
   })
   if (current && current.mtimeMs !== entry.accessedAt) {
    // A foreground hit refreshed this entry during the scan.
    this.evictionRequested = true
    continue
   }
   if (current) await fs.rm(entry.file, { force: true })
   totalBytes -= entry.bytes
   if (totalBytes <= maxBytes) return
  }
 }

}
