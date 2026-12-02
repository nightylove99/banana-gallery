import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ArchiveStatus, GalleryImage } from '../../src/types'
import { archiveRoot, matchingArchiveRule, readArchiveConfig, type ArchiveConfig } from './archive-config'
import { archiveCanRetry, archiveIsUnpublished, type ArchiveRecord } from './archive-record'
import { ArchiveConflict, ArchiveDiskUnavailable, archiveDigest, openArchiveTarget, publishArchiveFile } from './archive-target'
import type { JsonGalleryRepository } from './json-gallery-repository'
import { GalleryWriteCoordinator } from './write-coordinator'
import { workCode } from './work-code'
import { encodeWorkJpeg, formatWorkJpegFilename } from './work-download'

const archiveErrorMessages = {
  waiting_disk: '归档磁盘不可用或标记不匹配',
  failed: '无法读取原图或写入归档文件',
  conflict: '目标已有不同内容或不是普通文件，未覆盖',
}

export class WorkArchive {
  private readonly targetRoots = new Map<string, string>()
  private readonly config?: ArchiveConfig
  private readonly publication: GalleryWriteCoordinator
  private readonly repository?: JsonGalleryRepository
  private readonly writes: GalleryWriteCoordinator
  private readonly imagePath: (filename: string) => string
  private readonly retryBaseMs: number
  private started = false
  private timer?: ReturnType<typeof setTimeout>
  private active?: Promise<void>
  private wakeRequested = false

  constructor(
    dataFile: string,
    archiveDir: string | undefined,
    repository: JsonGalleryRepository | undefined,
    writes: GalleryWriteCoordinator,
    imagePath: (filename: string) => string,
    retryBaseMs = 5_000,
  ) {
    this.repository = repository
    this.writes = writes
    this.imagePath = imagePath
    this.retryBaseMs = retryBaseMs
    const root = archiveRoot(archiveDir)
    if (root && repository) {
      try { this.config = readArchiveConfig(dataFile, root) }
      catch { console.warn('[work-archive] 归档配置不可用，请检查本机配置后重启') }
      if (this.config) {
        this.targetRoots.set(this.config.targetToken, root)
        for (const { dir, targetToken } of Object.values(this.config.targets ?? {})) {
          this.targetRoots.set(targetToken, dir)
        }
      }
    }
    const lock = path.resolve(`${dataFile}.archive.lock`)
    this.publication = new GalleryWriteCoordinator(lock, lock)
  }

  get enabled() { return Boolean(this.config) }

  recordFor(image: GalleryImage): ArchiveRecord | undefined {
    if (!this.config || image.assetType !== 'work') return
    const rule = matchingArchiveRule(image.prompt, this.config)
    const subdir = rule ? rule.subdir ?? '' : this.config.defaultSubdir
    const targetToken = rule?.target === undefined ? this.config.targetToken
      : this.config.targets![rule.target].targetToken
    const filename = formatWorkJpegFilename(image)
    return {
      workId: image.id, targetToken,
      relativePath: subdir ? `${subdir}/${filename}` : filename,
      status: 'pending', sha256: null, error: null, updatedAt: new Date().toISOString(),
    }
  }

  status(): ArchiveStatus {
    const counts: ArchiveStatus['counts'] = { pending: 0, waiting_disk: 0, failed: 0, conflict: 0, published: 0, cancelled: 0 }
    const recentErrors: ArchiveStatus['recentErrors'] = []
    for (const record of this.repository?.readArchiveSnapshot().records ?? []) {
      counts[record.status]++
      const { status, updatedAt } = record
      if (status === 'waiting_disk' || status === 'failed' || status === 'conflict') {
        recentErrors.push({ status, updatedAt, message: archiveErrorMessages[status] })
      }
    }
    recentErrors.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return { enabled: this.enabled, counts, recentErrors: recentErrors.slice(0, 3) }
  }

  // File publication and trash mutations have their own ordering boundary.
  // Never wait for the destination disk while holding the gallery index lock.
  withPublicationGate<T>(operation: () => Promise<T>) {
    return this.repository && (this.enabled || this.repository.readArchiveSnapshot().records.length)
      ? this.publication.run(operation) : operation()
  }

  async retry(): Promise<void> {
    if (!this.enabled || !this.repository) return
    const repository = this.repository
    await this.writes.run(() => {
      const { records, images } = repository.readArchiveSnapshot()
      const available = new Set(images.filter(image => !image.deletedAt && !image.purgePending).map(image => image.id))
      const eligible = (record: ArchiveRecord) => archiveCanRetry(record.status) && available.has(record.workId)
      if (records.some(eligible)) repository.saveArchiveRecords(records.map(record => eligible(record)
        ? { ...record, attempts: 0, nextAttemptAt: undefined }
        : record))
    })
    this.wake()
  }

  start() {
    if (this.started || !this.enabled) return
    this.started = true
    this.wake()
  }

  async stop() {
    this.started = false
    clearTimeout(this.timer)
    await this.active
  }

  wake() {
    if (!this.started) return
    if (this.active) { this.wakeRequested = true; return }
    this.schedule(0)
  }

  private schedule(delay: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.writes.detached(() => {
      this.wakeRequested = false
      this.active = this.runNext().catch(() => {
        console.warn('[work-archive] 无法处理归档队列，稍后重试')
        return this.retryBaseMs
      }).then(nextDelay => {
        this.active = undefined
        if (this.started) this.schedule(this.wakeRequested ? 0 : nextDelay)
      })
    }), delay)
    this.timer.unref()
  }

  private async runNext(): Promise<number> {
    const { records, images } = this.repository!.readArchiveSnapshot()
    const byId = new Map(images.map(image => [image.id, image]))
    const now = Date.now()
    let nextDelay = 30_000
    for (const record of records) {
      if (!archiveIsUnpublished(record.status)) continue
      const image = byId.get(record.workId)
      if (!image || image.purgePending) {
        await this.update(record, { status: 'cancelled', error: null, nextAttemptAt: undefined }, true)
        return 0
      }
      if (image.deletedAt || record.status === 'conflict') continue
      const remaining = (record.nextAttemptAt ?? now) - now
      if (remaining > 0) {
        nextDelay = Math.min(nextDelay, remaining)
        continue
      }
      await this.deliver(record, image)
      return 0
    }
    return nextDelay
  }

  private async update(record: ArchiveRecord, changes: Partial<ArchiveRecord>, cancelMissing = false) {
    const repository = this.repository!
    return this.writes.run(() => {
      const { records, images } = repository.readArchiveSnapshot()
      const index = records.findIndex(item => item.workId === record.workId)
      const current = records[index]
      // Journal writes from another process can win while encoding or staging.
      if (!current || !archiveIsUnpublished(current.status) || (current.status === 'conflict' && !cancelMissing) ||
        current.targetToken !== record.targetToken || current.relativePath !== record.relativePath ||
        (current.sha256 !== record.sha256 && current.sha256 !== changes.sha256)) return false
      const image = images.find(item => item.id === record.workId)
      if (cancelMissing ? image && !image.purgePending : !image || image.deletedAt || image.purgePending) return false
      const next = [...records]
      next[index] = { ...current, ...changes, updatedAt: new Date().toISOString() }
      repository.saveArchiveRecords(next)
      return true
    })
  }

  private async deliver(record: ArchiveRecord, image: Readonly<GalleryImage>) {
    let temporary: string | undefined
    let target: Awaited<ReturnType<typeof openArchiveTarget>> | undefined
    try {
      const root = this.targetRoots.get(record.targetToken)
      if (!root) throw new ArchiveDiskUnavailable()
      target = await openArchiveTarget(root, record)
      const expected = record.sha256
      if (expected) {
        const existing = await target.existingDigest()
        if (existing !== undefined) {
          if (existing !== expected) throw new ArchiveConflict()
          await this.update(record, { status: 'published', error: null, nextAttemptAt: undefined })
          return
        }
      }
      const jpeg = await encodeWorkJpeg(this.imagePath(image.filename), { workCode: workCode(record.workId) })
      const digest = archiveDigest(jpeg)
      if (expected && expected !== digest) throw new Error('归档内容与预期摘要不同')
      await target.checkDirectory(true)
      const stagedPath = path.join(target.directory, `.banana-archive-${randomUUID()}.tmp`)
      const staged = await fs.open(stagedPath, 'wx', 0o600)
      temporary = stagedPath
      try {
        await target.checkDirectory()
        await staged.writeFile(jpeg)
        await staged.sync()
      } finally {
        await staged.close()
      }
      const ready = target
      await this.withPublicationGate(async () => {
        if (!await this.update(record, { sha256: digest })) return
        record = { ...record, sha256: digest }
        await publishArchiveFile(ready, stagedPath, digest)
        await this.update(record, { status: 'published', error: null, nextAttemptAt: undefined })
      })
    } catch (error) {
      const status = error instanceof ArchiveDiskUnavailable ? 'waiting_disk'
        : error instanceof ArchiveConflict ? 'conflict' : 'failed'
      const attempts = (record.attempts ?? 0) + 1
      const delay = Math.min(5 * 60_000, this.retryBaseMs * 2 ** Math.min(attempts - 1, 12))
      await this.update(record, {
        status, error: archiveErrorMessages[status], attempts,
        nextAttemptAt: status === 'conflict' ? undefined : Date.now() + delay,
      })
    } finally {
      if (target && temporary) {
        // A disappeared mount must not turn cleanup into an operation on a different disk.
        try { if (await target.checkDirectory()) await fs.rm(temporary, { force: true }) }
        catch { /* A staging file on an unavailable disk cannot be cleaned up now. */ }
      }
    }
  }
}
