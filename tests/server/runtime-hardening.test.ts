import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'

it.each([false, true])('starts and shuts down an isolated runtime (corrupt task index: %s)', async (corruptTaskIndex) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'banana-json-runtime-'))
  const taskFile = path.join(root, 'generation-tasks.json')
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64')
  const imageDirectory = path.join(root, 'public', 'images')
  await fs.mkdir(imageDirectory, { recursive: true })
  await fs.writeFile(path.join(imageDirectory, 'fixture.png'), image)
  await fs.writeFile(path.join(root, 'gallery-data.json'), JSON.stringify({ images: [{
    id: 'fixture', filename: 'fixture.png', prompt: 'a fixture', assetType: 'work',
    createdAt: '2026-11-01T00:00:00Z', referenceImages: [], tags: [], favorited: false, width: 1, height: 1,
  }] }))
  if (corruptTaskIndex) await fs.writeFile(taskFile, '"private task contents')
  const portReservation = net.createServer()
  await once(portReservation.listen(0, '127.0.0.1'), 'listening')
  const port = (portReservation.address() as net.AddressInfo).port
  await new Promise<void>(resolve => portReservation.close(() => resolve()))

  // Windows does not deliver a catchable SIGTERM to a child process. Exercise
  // the same graceful shutdown function used by the Windows launcher via stdin.
  const usesStdin = process.platform === 'win32'
  const entry = usesStdin ? ['--input-type=module', '-e', `
    const { shutdownRuntime } = await import('./server/index.ts')
    process.stdin.once('data', async () => {
      process.stdin.pause()
      await shutdownRuntime()
    })
  `] : ['server/index.ts']
  const child = spawn(process.execPath, ['--import', 'tsx', ...entry], {
    env: {
      ...process.env,
      AUTH_MODE: 'local', BIND_HOST: '127.0.0.1',
      PORT: String(port), BANANA_GALLERY_DATA_DIR: root, BANANA_GALLERY_BACKUP_DIR: path.join(root, 'backups'),
      BANANA_GALLERY_ENV_FILE: 'no-hardening-test.env', BANANA_GALLERY_SERVE_STATIC: 'false',
      GALLERY_FAIL_ON_MISSING_ASSETS: 'true',
      QWEN_LOCAL_SSH_HOST: '', GEMINI_API_KEY: 'fixture',
      GOOGLE_APPLICATION_CREDENTIALS: '', BANANA_GALLERY_SERVICE_ACCOUNT_PATH: '',
    },
    stdio: [usesStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
  const exited = once(child, 'exit')
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  try {
    await vi.waitFor(() => expect(output).toContain(`127.0.0.1:${port}`), { timeout: 4_000 })
    const res = await fetch(`http://127.0.0.1:${port}/api/session`, { signal: AbortSignal.timeout(2000) })
    expect(res.status).toBe(200)
    await res.text()
    for (const route of ['/api/health', '/api/images']) {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(2000) })
      expect(response.status).toBe(200)
      await response.text()
    }
    const asset = await fetch(`http://127.0.0.1:${port}/api/assets/images/fixture.png`, { signal: AbortSignal.timeout(2000) })
    expect(asset.status).toBe(200)
    expect(Buffer.from(await asset.arrayBuffer())).toEqual(image)
    if (corruptTaskIndex) {
      const queue = await fetch(`http://127.0.0.1:${port}/api/generation-tasks`, { signal: AbortSignal.timeout(2000) })
      expect(queue.status).toBe(503)
      expect(await queue.json()).toMatchObject({ error: expect.stringContaining('已暂停') })
      expect(output).toContain('generation-tasks.json')
      expect(output).not.toContain('private task contents')
      expect(await fs.readFile(taskFile, 'utf8')).toBe('"private task contents')
    }
    if (usesStdin) child.stdin?.end('stop')
    else child.kill('SIGTERM')
    await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 2_000 })
  } finally {
    child.kill('SIGKILL')
    await exited
    await fs.rm(root, { recursive: true, force: true })
  }
})
