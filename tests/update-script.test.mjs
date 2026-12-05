import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { analyzeChangedFiles, countActiveGenerationTasks } from '../scripts/update.mjs'

const exec = promisify(execFile)

async function queueServer(t, host, payload, port = 0) {
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(payload))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  return server.address().port
}

function updateFixture(t, build = 'node --version') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'banana-update-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const upstream = path.join(root, 'upstream')
  const clone = path.join(root, 'clone')
  fs.mkdirSync(path.join(upstream, 'scripts'), { recursive: true })
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git(upstream, 'init')
  git(upstream, 'config', 'user.name', 'Banana Test')
  git(upstream, 'config', 'user.email', 'banana@example.test')
  git(upstream, 'config', 'commit.gpgsign', 'false')
  for (const file of ['update.mjs', 'generation-queue-probe.mjs']) {
    fs.copyFileSync(path.join(import.meta.dirname, '../scripts', file), path.join(upstream, 'scripts', file))
  }
  fs.writeFileSync(path.join(upstream, '.gitignore'), '/build-complete\n')
  fs.writeFileSync(path.join(upstream, 'package.json'), JSON.stringify({ scripts: { build } }))
  git(upstream, 'add', '.')
  git(upstream, 'commit', '-m', 'initial')
  git(root, 'clone', upstream, clone)
  return {
    root, upstream, clone, git,
    update: (args, env = {}) => exec(process.execPath, ['scripts/update.mjs', ...args], {
      cwd: clone, env: { ...process.env, ...env },
    }),
  }
}

test('update sees active tasks on IPv6 even if IPv4 reports an empty queue', async t => {
  let port
  try { port = await queueServer(t, '::1', { total: 1, items: [{ status: 'queued' }] }) }
  catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) { t.skip('IPv6 loopback unavailable'); return }
    throw error
  }
  await queueServer(t, '127.0.0.1', { total: 0, items: [] }, port)
  const { update } = updateFixture(t)
  await assert.rejects(update(['--dry-run'], { PORT: String(port) }), /仍有 1 个/)
})

test('update does not report a malformed queue response as empty', async t => {
  const port = await queueServer(t, '127.0.0.1', { unexpected: true })
  const { update } = updateFixture(t)
  await assert.rejects(update(['--dry-run'], { PORT: String(port) }), /无法确认生图队列/)
})

test('update probes the local port configured by the private remote profile', async t => {
  const port = await queueServer(t, '127.0.0.1', { total: 1, items: [{ status: 'running' }] })
  const { clone, update } = updateFixture(t)
  fs.appendFileSync(path.join(clone, '.git', 'info', 'exclude'), '\n.env.personal-remote\n.banana-gallery.profile\n')
  fs.writeFileSync(path.join(clone, '.banana-gallery.profile'), 'cloudflare_access\n')
  fs.writeFileSync(path.join(clone, '.env.personal-remote'), `PORT="${port}" # Local administration port\n`)
  await assert.rejects(update(['--dry-run'], { PORT: undefined, BANANA_GALLERY_PROFILE: undefined }), /仍有 1 个/)
})

test('update retries a failed build at the same HEAD without repeating its completed install', async t => {
  const build = 'node build.cjs'
  const { root, upstream, clone, git, update } = updateFixture(t, build)
  const manifest = path.join(upstream, 'package.json')
  fs.writeFileSync(manifest, JSON.stringify({ name: 'banana-update-fixture', scripts: {
    build, install: 'node install.cjs',
  } }))
  fs.writeFileSync(path.join(upstream, '.gitignore'), '/build-complete\n/package-lock.json\n')
  fs.writeFileSync(path.join(upstream, 'install.cjs'), 'require("node:fs").appendFileSync("../install-count", "install\\n")')
  fs.writeFileSync(path.join(upstream, 'build.cjs'), 'if (!process.env.ALLOW_TEST_BUILD) process.exit(7); require("node:fs").writeFileSync("build-complete", "ok")')
  git(upstream, 'add', '.')
  git(upstream, 'commit', '-m', 'updated')
  await assert.rejects(update(['--skip-queue-check']), /npm run build/)
  assert.equal(git(clone, 'rev-parse', 'HEAD').toString(), git(upstream, 'rev-parse', 'HEAD').toString())
  assert.equal(fs.existsSync(path.join(clone, 'build-complete')), false)
  await update(['--skip-queue-check'], { ALLOW_TEST_BUILD: '1' })
  assert.equal(fs.readFileSync(path.join(clone, 'build-complete'), 'utf8'), 'ok')
  assert.equal(fs.readFileSync(path.join(root, 'install-count'), 'utf8'), 'install\n')
  assert.match((await update(['--skip-queue-check'])).stdout, /无需重新构建/)
})

test('countActiveGenerationTasks detects active queued/running items in array or paginated shape', () => {
  assert.equal(countActiveGenerationTasks([
    { id: '1', status: 'succeeded' },
    { id: '2', status: 'queued' },
    { id: '3', status: 'running' },
    { id: '4', status: 'failed' },
  ]), 2)

  assert.equal(countActiveGenerationTasks({
    items: [
      { id: 'a', status: 'completed' },
      { id: 'b', status: 'processing' },
    ],
  }), 1)

  assert.equal(countActiveGenerationTasks({ items: [{ id: 'c', status: 'failed' }] }), 0)
  assert.equal(countActiveGenerationTasks(null), 0)
})

test('countActiveGenerationTasks reads the local generation queue response', () => {
  assert.equal(countActiveGenerationTasks({
    tasks: [
      { status: 'queued' },
      { status: 'running' },
      { status: 'completed' },
    ],
    error: null,
    canPurge: true,
  }), 2)
})

test('analyzeChangedFiles detects dependency, skill, and env example changes', () => {
  assert.deepEqual(analyzeChangedFiles(['src/App.tsx', 'README.md']), {
    needsInstall: false,
    skillChanged: false,
    envExampleChanged: false,
  })

  assert.deepEqual(analyzeChangedFiles([
    'package-lock.json',
    'skills\\banana-gallery\\SKILL.md',
    '.env.example',
  ]), {
    needsInstall: true,
    skillChanged: true,
    envExampleChanged: true,
  })
})
