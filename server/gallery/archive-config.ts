import fs from 'node:fs/promises'
import { lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const archiveMarkerName = '.banana-gallery-archive.json'
const configName = '.archive-config.json'
const tokenPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export type ArchiveRule = { match: string; exclude?: string[] } & (
  { target?: never; subdir: string } | { target: string; subdir?: string }
)

export interface ArchiveTargetConfig {
  dir: string
  targetToken: string
}

type ArchiveTargetInput = Omit<ArchiveTargetConfig, 'targetToken'> & { targetToken?: string }

export interface ArchiveRules {
  defaultSubdir?: string
  rules?: ArchiveRule[]
  targets?: Record<string, ArchiveTargetInput>
}

export interface ArchiveConfig {
  targetToken: string
  defaultSubdir: string
  rules: ArchiveRule[]
  targets?: Record<string, ArchiveTargetConfig>
}

type ArchiveConfigInput = Omit<ArchiveConfig, 'targets'> & Pick<ArchiveRules, 'targets'>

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

export function matchingArchiveRule(prompt: string, config: ArchiveConfig): ArchiveRule | undefined {
  const text = prompt.toLowerCase()
  return config.rules.find(rule => text.includes(rule.match.toLowerCase()) &&
    !rule.exclude?.some(term => text.includes(term.toLowerCase())))
}

export function archiveSubdir(prompt: string, config: ArchiveConfig): string {
  const rule = matchingArchiveRule(prompt, config)
  return rule ? rule.subdir ?? '' : config.defaultSubdir
}

export function archiveErrorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

export function archiveRoot(value: string | undefined): string | undefined {
  const candidate = value?.trim()
  return candidate && !candidate.includes('\0') && path.isAbsolute(candidate) ? path.resolve(candidate) : undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isTargetToken(value: unknown): value is string {
  return typeof value === 'string' && tokenPattern.test(value)
}

function invalidConfig(): never {
  throw new Error('归档配置无效')
}

function parseTargets(value: unknown, allowMissingTokens: boolean): Record<string, ArchiveTargetInput> | undefined {
  if (value === undefined) return
  if (!isPlainObject(value)) invalidConfig()
  return Object.fromEntries(Object.entries(value).map(([key, target]) => {
    if (!key.trim() || !isPlainObject(target) || typeof target.dir !== 'string') invalidConfig()
    const dir = archiveRoot(target.dir)
    if (!dir) invalidConfig()
    const { targetToken } = target
    if (targetToken === undefined && allowMissingTokens) return [key, { dir }]
    if (!isTargetToken(targetToken)) invalidConfig()
    return [key, { dir, targetToken }]
  }))
}

function parseRule(value: unknown, targets: ArchiveConfigInput['targets']): ArchiveRule {
  if (!isPlainObject(value)) invalidConfig()
  const { match, exclude, target } = value
  if (typeof match !== 'string' || !match.trim()) invalidConfig()
  const rule: Pick<ArchiveRule, 'match' | 'exclude'> = { match }
  if (exclude !== undefined) {
    if (!Array.isArray(exclude) || Array.from(exclude).some(term => typeof term !== 'string' || !term.trim())) {
      invalidConfig()
    }
    rule.exclude = [...exclude]
  }
  if (target === undefined) {
    if (!validArchiveSubdir(value.subdir)) invalidConfig()
    return { ...rule, subdir: value.subdir }
  }
  if (typeof target !== 'string' || !targets || !Object.hasOwn(targets, target)) invalidConfig()
  const { subdir = '' } = value
  if (!validArchiveSubdir(subdir)) invalidConfig()
  return { ...rule, subdir, target }
}

function validateTargetTokens(root: string | undefined, config: ArchiveConfigInput) {
  const roots = new Map<string, string>()
  if (root) roots.set(config.targetToken.toLowerCase(), root)
  for (const { dir, targetToken } of Object.values(config.targets ?? {})) {
    if (!targetToken) continue
    const token = targetToken.toLowerCase()
    const previousDir = roots.get(token)
    if (previousDir !== undefined && previousDir !== dir) invalidConfig()
    roots.set(token, dir)
  }
}

function parseConfig(value: unknown, root: string | undefined): ArchiveConfig
function parseConfig(value: unknown, root: undefined, allowMissingTokens: true): ArchiveConfigInput
function parseConfig(value: unknown, root: string | undefined, allowMissingTokens = false): ArchiveConfigInput {
  if (!isPlainObject(value)) invalidConfig()
  const { targetToken, defaultSubdir = '', rules = [] } = value
  if (!isTargetToken(targetToken) || !validArchiveSubdir(defaultSubdir) || !Array.isArray(rules)) invalidConfig()
  const targets = parseTargets(value.targets, allowMissingTokens)
  const config = { targetToken, defaultSubdir, rules: Array.from(rules, rule => parseRule(rule, targets)) }
  const result = targets ? { ...config, targets } : config
  validateTargetTokens(root, result)
  return result
}

function readConfigValue(dataFile: string): unknown {
  const filename = path.join(path.dirname(dataFile), configName)
  const stat = lstatSync(filename, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile()) throw new Error('归档配置不是普通文件')
  return JSON.parse(readFileSync(filename, 'utf8'))
}

export function readArchiveConfig(dataFile: string, directory?: string): ArchiveConfig | undefined {
  const value = readConfigValue(dataFile)
  if (value !== undefined) return parseConfig(value, archiveRoot(directory))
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
  if (!isTargetToken(value?.targetToken)) throw new Error('归档标记无效')
  return value.targetToken
}

async function initializeTarget(root: string, identity: string): Promise<string> {
  // Never mkdir the authorized root, even when a disk has not been mounted.
  if (await archiveDirectoryIdentity(root) !== identity) throw new Error('归档目标已变化')
  let targetToken: string
  try {
    targetToken = await readArchiveMarker(root)
  } catch (error) {
    if (archiveErrorCode(error) !== 'ENOENT') throw error
    if (await archiveDirectoryIdentity(root) !== identity) throw new Error('归档目标已变化')
    targetToken = randomUUID()
    try {
      await fs.writeFile(path.join(root, archiveMarkerName), JSON.stringify({ targetToken }), { mode: 0o600, flag: 'wx' })
    } catch (error) {
      if (archiveErrorCode(error) !== 'EEXIST') throw error
      targetToken = await readArchiveMarker(root)
    }
  }
  if (await archiveDirectoryIdentity(root) !== identity || await readArchiveMarker(root) !== targetToken) {
    throw new Error('归档目标已变化')
  }
  return targetToken
}

export async function initializeArchive(dataFile: string, directory: string, overrides: ArchiveRules = {}): Promise<ArchiveConfig> {
  const root = archiveRoot(directory)
  if (!root) throw new Error('BANANA_GALLERY_ARCHIVE_DIR 必须是绝对路径')
  const value = readConfigValue(dataFile)
  // The saved main token may belong to a different disk; bind it only after reading the current marker.
  const previous = value === undefined ? { targetToken: randomUUID() } : parseConfig(value, undefined, true)
  const draft = parseConfig({ ...previous, ...overrides }, undefined, true)

  // Preflight every directory before writing any marker.
  const identities = new Map<string, string>()
  for (const dir of new Set([root, ...Object.values(draft.targets ?? {}).map(target => target.dir)])) {
    identities.set(dir, await archiveDirectoryIdentity(dir))
  }
  const tokens = new Map<string, string>()
  for (const [dir, identity] of identities) tokens.set(dir, await initializeTarget(dir, identity))
  const targets = draft.targets && Object.fromEntries(Object.entries(draft.targets).map(([key, { dir }]) =>
    [key, { dir, targetToken: tokens.get(dir) }]))
  const config = parseConfig({ ...draft, targets, targetToken: tokens.get(root) }, root)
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
