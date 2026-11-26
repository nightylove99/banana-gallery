import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { archiveDirectoryIdentity, archiveErrorCode, readArchiveMarker } from './archive-config'
import { archivePathParts, type ArchiveRecord } from './archive-record'

export class ArchiveDiskUnavailable extends Error {}
export class ArchiveConflict extends Error {}

export const archiveDigest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function authorizedIdentity(root: string, token: string): Promise<string> {
  try {
    const identity = await archiveDirectoryIdentity(root)
    if (await readArchiveMarker(root) === token && await archiveDirectoryIdentity(root) === identity) return identity
  } catch {
    // Missing, unreadable, replaced, and symlinked markers never authorize writes.
  }
  throw new ArchiveDiskUnavailable()
}

/** Captures the mount and verifies it again at each filesystem mutation boundary. */
export async function openArchiveTarget(root: string, record: ArchiveRecord) {
  const { subdir, filename } = archivePathParts(record.relativePath)
  const identity = await authorizedIdentity(root, record.targetToken)
  const [device] = identity.split(':')
  const directory = path.join(root, subdir)
  const finalPath = path.join(directory, filename)
  const relative = path.relative(root, finalPath)
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('归档路径越界')

  let directoryIdentity: string | undefined
  const checkRoot = async () => {
    if (await authorizedIdentity(root, record.targetToken) !== identity) throw new ArchiveDiskUnavailable()
  }

  async function checkDirectory(create = false): Promise<boolean> {
    await checkRoot()
    try {
      const current = await archiveDirectoryIdentity(directory)
      if (!current.startsWith(`${device}:`)) throw new Error('归档子目录位于其他磁盘')
      if (directoryIdentity && current !== directoryIdentity) throw new Error('归档子目录已变化')
      directoryIdentity = current
      return true
    } catch (error) {
      if (archiveErrorCode(error) !== 'ENOENT' || !subdir || directoryIdentity) throw error
      if (!create) return false
      await checkRoot()
      try { await fs.mkdir(directory) }
      catch (mkdirError) { if (archiveErrorCode(mkdirError) !== 'EEXIST') throw mkdirError }
      if (!await checkDirectory()) throw new Error('无法创建归档子目录')
      return true
    }
  }

  async function existingDigest(): Promise<string | undefined> {
    if (!await checkDirectory()) return
    const stat = await fs.lstat(finalPath).catch(error => {
      if (archiveErrorCode(error) !== 'ENOENT') throw error
    })
    if (!stat) return
    if (!stat.isFile()) throw new ArchiveConflict()
    const file = await fs.open(finalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const opened = await file.stat()
      if (!opened.isFile() || stat.ino !== opened.ino || stat.dev !== opened.dev) throw new ArchiveConflict()
      const digest = createHash('sha256')
      for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk)
      return digest.digest('hex')
    } finally {
      await file.close()
    }
  }

  return { directory, finalPath, checkDirectory, existingDigest }
}

export async function publishArchiveFile(
  target: Awaited<ReturnType<typeof openArchiveTarget>>, temporary: string, expected: string,
) {
  try {
    await target.checkDirectory()
    try {
      await fs.link(temporary, target.finalPath)
    } catch (error) {
      if (!['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EACCES', 'EINVAL'].includes(archiveErrorCode(error) ?? '')) throw error
      await target.checkDirectory()
      await fs.copyFile(temporary, target.finalPath, constants.COPYFILE_EXCL)
    }
  } catch (error) {
    if (archiveErrorCode(error) !== 'EEXIST') throw error
    if (await target.existingDigest() !== expected) throw new ArchiveConflict()
  }
}
