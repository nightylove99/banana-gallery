import fs from 'node:fs/promises'
import { lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const archiveMarkerName = '.banana-gallery-archive.json'
const configName = '.archive-config.json'
const tokenPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export interface ArchiveRules {
  defaultSubdir?: string
  rules?: Array<{ match: string; subdir: string }>
}

export interface ArchiveConfig {
  targetToken: string
  defaultSubdir: string
  rules: NonNullable<ArchiveRules['rules']>
}

export function validArchiveSubdir(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value === '') return true
  // Include DOS devices with extensions and the Windows superscript-digit aliases.
  const stem = value.split('.')[0].trimEnd()
  // eslint-disable-next-line no-control-regex -- filenames must reject control characters
  return Buffer.byteLength(value) <= 255 && !/[<>:"/\\|?*\x00-\x1f\x7f]/u.test(value) &&
    !value.includes('..') && !/[. ]$/.test(value) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/i.test(stem)
}

export function archiveSubdir(prompt: string, config: ArchiveConfig): string {
  const text = prompt.toLowerCase()
  return config.rules.find(rule => text.includes(rule.match.toLowerCase()))?.subdir ?? config.defaultSubdir
}

export function archiveErrorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

export function archiveRoot(value: string | undefined): string | undefined {
  const candidate = value?.trim()
  return candidate && path.isAbsolute(candidate) ? path.resolve(candidate) : undefined
}

function parseConfig(value: Partial<ArchiveConfig> | null): ArchiveConfig {
  const { targetToken, defaultSubdir = '', rules = [] } = value ?? {}
  if (typeof targetToken !== 'string' || !tokenPattern.test(targetToken) || !validArchiveSubdir(defaultSubdir) ||
    !Array.isArray(rules) || rules.some(rule =>
      typeof rule?.match !== 'string' || !rule.match.trim() || !validArchiveSubdir(rule.subdir))) {
    throw new Error('归档配置无效')
  }
  return { targetToken, defaultSubdir, rules: rules.map(({ match, subdir }) => ({ match, subdir })) }
}

export function readArchiveConfig(dataFile: string): ArchiveConfig | undefined {
  const filename = path.join(path.dirname(dataFile), configName)
  const stat = lstatSync(filename, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile()) throw new Error('归档配置不是普通文件')
  return parseConfig(JSON.parse(readFileSync(filename, 'utf8')))
}

export async function archiveDirectoryIdentity(directory: string): Promise<string> {
  // lstat only checks the leaf; inspect parent components too (including Windows junctions).
  const parent = path.dirname(directory)
  if (parent !== directory) await archiveDirectoryIdentity(parent)
  const stat = await fs.lstat(directory, { bigint: true })
  if (!stat.isDirectory()) throw new Error('归档目录不是普通目录')
  return `${stat.dev}:${stat.ino}`
}

export async function readArchiveMarker(root: string): Promise<string> {
  const file = path.join(root, archiveMarkerName)
  if (!(await fs.lstat(file)).isFile()) throw new Error('归档标记不是普通文件')
  const value = JSON.parse(await fs.readFile(file, 'utf8'))
  if (typeof value?.targetToken !== 'string' || !tokenPattern.test(value.targetToken)) throw new Error('归档标记无效')
  return value.targetToken
}

export async function initializeArchive(dataFile: string, directory: string, overrides: ArchiveRules = {}): Promise<ArchiveConfig> {
  const root = archiveRoot(directory)
  if (!root) throw new Error('BANANA_GALLERY_ARCHIVE_DIR 必须是绝对路径')
  const identity = await archiveDirectoryIdentity(root)
  const previous = readArchiveConfig(dataFile)
  const config = parseConfig({ ...previous, ...overrides, targetToken: randomUUID() })

  // Never mkdir the authorized root, even when a disk has not been mounted.
  try {
    config.targetToken = await readArchiveMarker(root)
  } catch (error) {
    if (archiveErrorCode(error) !== 'ENOENT') throw error
    if (await archiveDirectoryIdentity(root) !== identity) throw new Error('归档目标已变化')
    try {
      await fs.writeFile(path.join(root, archiveMarkerName), JSON.stringify({ targetToken: config.targetToken }), { mode: 0o600, flag: 'wx' })
    } catch (error) {
      if (archiveErrorCode(error) !== 'EEXIST') throw error
      config.targetToken = await readArchiveMarker(root)
    }
  }
  if (await archiveDirectoryIdentity(root) !== identity || await readArchiveMarker(root) !== config.targetToken) {
    throw new Error('归档目标已变化')
  }
  const file = path.join(path.dirname(dataFile), configName)
  const staged = `${file}.${randomUUID()}.tmp`
  await fs.mkdir(path.dirname(file), { recursive: true })
  try {
    await fs.writeFile(staged, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    await fs.rename(staged, file)
  } finally {
    await fs.rm(staged, { force: true })
  }
  return config
}
