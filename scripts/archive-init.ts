import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadProjectEnvFile } from '../server/config/load-env.js'
import { resolveRuntimePaths } from '../server/config/runtime-paths.js'
import { initializeArchive } from '../server/gallery/archive-config.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
try {
  loadProjectEnvFile({ projectRoot, fileName: process.env.BANANA_GALLERY_ENV_FILE || '.env' })
  const { dataFile } = resolveRuntimePaths(projectRoot)
  const config = await initializeArchive(dataFile, process.env.BANANA_GALLERY_ARCHIVE_DIR || '')
  const namedTargets = Object.keys(config.targets ?? {}).length
  console.log(`归档目标已初始化（主目录及 ${namedTargets} 个命名目标）。启动或重启 Banana Gallery 后生效。`)
} catch (error) {
  console.error('归档初始化失败：', error instanceof Error ? error.message : error)
  process.exitCode = 1
}
