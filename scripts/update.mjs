#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { probeGenerationQueue } from './generation-queue-probe.mjs'

export { countActiveGenerationTasks } from './generation-queue-probe.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

export function parseEnvFile(filePath) {
  return fs.existsSync(filePath) ? parseEnv(fs.readFileSync(filePath, 'utf8')) : {}
}

function localQueuePort() {
  const profileFile = path.join(ROOT, '.banana-gallery.profile')
  const profile = process.env.BANANA_GALLERY_PROFILE ||
    (fs.existsSync(profileFile) ? fs.readFileSync(profileFile, 'utf8').split(/\r?\n/, 1)[0].trim() : '')
  const file = profile === 'cloudflare_access' ? '.env.personal-remote' : process.env.BANANA_GALLERY_ENV_FILE || '.env'
  const fileEnv = parseEnvFile(path.resolve(ROOT, file))
  return Number.parseInt(process.env.PORT ?? fileEnv.PORT ?? '', 10) || 3333
}

export function analyzeChangedFiles(changedFiles) {
  const normalized = changedFiles.map((file) => file.replace(/\\/g, '/').trim()).filter(Boolean)
  const needsInstall = normalized.some((file) => file === 'package.json' || file === 'package-lock.json')
  const skillChanged = normalized.some((file) => file.startsWith('skills/banana-gallery/'))
  const envExampleChanged = normalized.some((file) => file === '.env.example')
  return { needsInstall, skillChanged, envExampleChanged }
}

function runGit(args, cwd = ROOT) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function runInherited(cmd, args, cwd = ROOT) {
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32' && cmd === 'npm',
  })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`命令执行失败：${cmd} ${args.join(' ')}（退出码 ${res.status ?? 1}）`)
  }
}

function readPackageVersion(rootDir = ROOT) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

function readUpdateProgress(file, branch) {
  if (!fs.existsSync(file)) return null
  const progress = JSON.parse(fs.readFileSync(file, 'utf8'))
  const isCommit = value => typeof value === 'string' && /^([a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
  if (progress?.branch !== branch || !isCommit(progress.beforeHead) || typeof progress.beforeVersion !== 'string' ||
    (progress.installedHead !== undefined && !isCommit(progress.installedHead))) {
    throw new Error('发现当前分支无法继续的更新记录，请切回原分支后重试。')
  }
  return progress
}

function saveUpdateProgress(file, progress) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(progress), { flag: 'wx', mode: 0o600, flush: true })
    fs.renameSync(temporary, file)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

export async function main(argv = process.argv.slice(2)) {
  const dryRun = argv.includes('--dry-run')
  const skipQueueCheck = argv.includes('--skip-queue-check')

  console.log('Banana Gallery 安全更新向导\n')

  if (!fs.existsSync(path.join(ROOT, '.git'))) {
    console.error('[STOP] 当前目录不是 Git 仓库（例如 Windows 独立压缩包版本）。')
    console.error('请前往 GitHub Releases 下载新版压缩包，解压后保留原有 .env 与数据目录即可。')
    process.exitCode = 1
    return
  }

  let statusOut = ''
  try {
    statusOut = runGit(['status', '--porcelain'])
  } catch (err) {
    console.error('[STOP] 无法执行 git status，请确认已安装 Git。')
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
    return
  }

  if (statusOut.length > 0) {
    console.error('[STOP] 检测到未提交的本地代码改动，为避免覆盖你的修改，已停止更新：')
    console.error(statusOut)
    console.error('\n请先提交、暂存或还原上述文件后再运行 npm run update（.env 与图库数据不受影响）。')
    process.exitCode = 1
    return
  }

  let queueMessage = '已按要求跳过队列检查。'
  if (!skipQueueCheck) {
    const port = localQueuePort()
    const queue = await probeGenerationQueue(port)
    if (queue.state === 'unavailable') {
      console.error(`[STOP] 无法确认生图队列是否空闲（本机端口 ${port}）。请检查服务状态，或确认后使用 --skip-queue-check。`)
      process.exitCode = 1
      return
    }
    if (queue.state === 'confirmed' && queue.activeCount > 0) {
      console.error(`[STOP] 检测到本地服务（本机端口 ${port}）仍有 ${queue.activeCount} 个排队或执行中的生图任务。`)
      console.error('请等待当前任务完成后再执行更新，避免中断生图（如确需强制继续，可加 --skip-queue-check）。')
      process.exitCode = 1
      return
    }
    queueMessage = queue.state === 'offline'
      ? `在 IPv4 和 IPv6 回环端口 ${port} 均未发现本地服务，未读取队列。`
      : '已确认本地队列没有排队或执行中的任务。'
  }
  console.log(`[INFO] ${queueMessage}`)

  const currentVersion = readPackageVersion()
  const currentHead = runGit(['rev-parse', 'HEAD'])
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'])
  console.log(`[INFO] 当前分支: ${branch}，当前版本: v${currentVersion} (${currentHead.slice(0, 7)})`)

  if (dryRun) {
    console.log('[DRY-RUN] 工作区干净。未执行 git pull 或构建。')
    return
  }

  // Keep the starting commit before pull: an interruption between Git advancing
  // HEAD and the install/build must not look like an already finished update.
  const progressFile = path.resolve(ROOT, runGit(['rev-parse', '--git-path', 'banana-gallery-update.json']))
  const pending = readUpdateProgress(progressFile, branch)
  const progress = pending ?? { branch, beforeHead: currentHead, beforeVersion: currentVersion }
  const { beforeHead, beforeVersion } = progress
  if (!pending) saveUpdateProgress(progressFile, progress)

  if (beforeHead === currentHead) {
    console.log('\n[1/3] 拉取最新代码 (git pull --ff-only)...')
    try {
      runInherited('git', ['pull', '--ff-only'])
    } catch {
      console.error('\n[STOP] git pull --ff-only 失败。请检查网络连接，或确认当前分支未与远端分叉。')
      process.exitCode = 1
      return
    }
  } else {
    try {
      runGit(['merge-base', '--is-ancestor', beforeHead, currentHead])
    } catch {
      throw new Error('当前 HEAD 不是上次更新起点的后代，无法安全继续上次更新。')
    }
    console.log('\n[1/3] 已拉取代码，继续上次未完成的更新。')
  }

  const afterHead = runGit(['rev-parse', 'HEAD'])
  if (afterHead === beforeHead) {
    fs.unlinkSync(progressFile)
    console.log(`\n[OK] 当前已是最新版本 (v${beforeVersion})，无需重新构建。`)
    return
  }

  const diffOut = runGit(['diff', '--name-only', beforeHead, afterHead])
  const changedFiles = diffOut ? diffOut.split(/\r?\n/) : []
  const { needsInstall, skillChanged, envExampleChanged } = analyzeChangedFiles(changedFiles)

  if (needsInstall && progress.installedHead !== afterHead) {
    console.log('\n[2/3] 检测到依赖变化，运行 npm install...')
    runInherited('npm', ['install'])
    progress.installedHead = afterHead
    saveUpdateProgress(progressFile, progress)
  } else if (needsInstall) {
    console.log('\n[2/3] 上次已安装依赖，跳过 npm install。')
  } else {
    console.log('\n[2/3] 依赖未变化，跳过 npm install。')
  }

  console.log('\n[3/3] 重新构建前端 (npm run build)...')
  runInherited('npm', ['run', 'build'])
  fs.unlinkSync(progressFile)

  const afterVersion = readPackageVersion()
  console.log(`\n[OK] 更新完成：v${beforeVersion} -> v${afterVersion}`)

  if (skillChanged) {
    console.log('\n[提醒] 本次更新包含 Agent Skill (skills/banana-gallery) 改动：')
    console.log('  · 如果你是通过软链接 / Windows 目录联接安装的 Skill，已自动同步，无需操作。')
    console.log('  · 如果你是直接复制安装的 Skill，请将最新的 skills/banana-gallery 重新复制到你的 Agent Skills 目录。')
  }

  if (envExampleChanged) {
    console.log('\n[提醒] .env.example 有新增或说明调整，可按需对照检查你的 .env（已有配置保持兼容）。')
  }

  console.log('\n下一步：重启本地服务使新版本生效（例如 npm start 或 ./gallery.sh restart）。')
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  main().catch((err) => {
    console.error('[ERROR]', err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
