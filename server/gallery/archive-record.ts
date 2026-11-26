import type { GalleryImage } from '../../src/types'
import type { ArchiveStatus } from '../../src/types'
import { validArchiveSubdir } from './archive-config'

export type ArchiveState = keyof ArchiveStatus['counts']
export interface ArchiveRecord {
  workId: string
  targetToken: string
  relativePath: string
  status: ArchiveState
  sha256: string | null
  error: string | null
  updatedAt: string
  attempts?: number
  nextAttemptAt?: number
}

export function archivePathParts(relativePath: string): { subdir: string; filename: string } {
  const parts = relativePath.split('/')
  const filename = parts.pop()!
  const subdir = parts[0] ?? ''
  if (parts.length > 1 || (parts.length === 1 && !subdir) || !validArchiveSubdir(subdir) ||
    !/^\d{4,}-\d{2}-\d{2}_#[A-Z0-9]{10}\.jpg$/.test(filename)) {
    throw new Error('无效的归档相对路径')
  }
  return { subdir, filename }
}

export function archiveCanRetry(status: ArchiveState) {
  return status === 'waiting_disk' || status === 'failed'
}

export function archiveIsUnpublished(status: ArchiveState) {
  return status !== 'published' && status !== 'cancelled'
}

export function cancelRemovedArchives(records: readonly ArchiveRecord[], images: readonly GalleryImage[]) {
  const retained = new Set(images.filter(image => !image.purgePending).map(image => image.id))
  const updatedAt = new Date().toISOString()
  return records.map(record => archiveIsUnpublished(record.status) && !retained.has(record.workId)
    ? { ...record, status: 'cancelled' as const, error: null, updatedAt, nextAttemptAt: undefined }
    : record)
}
