import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { GenerationTask } from '../../src/types'
import type { AssetStorage } from '../storage/asset-storage'
import type { GenerationReceipt } from './task-queue'
import { rasterMimeType } from '../gallery/png-intake.js'

export function generationTaskReceipts(dataFile: string, storage: AssetStorage) {
  const directory = path.join(path.dirname(dataFile), '.generation-receipts')
  const receiptPath = (id: string) => path.join(directory, `${id}.json`)
  return {
    // Publish the receipt first. Recovery accepts it only once the final image exists.
    write(id: string, receipt: GenerationReceipt) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      const file = receiptPath(id)
      const temporary = path.join(directory, `.${id}.${randomUUID()}.tmp`)
      try {
        fs.writeFileSync(temporary, JSON.stringify(receipt), { mode: 0o600, flag: 'wx', flush: true })
        fs.renameSync(temporary, file)
      } finally {
        fs.rmSync(temporary, { force: true })
      }
    },
    async read(job: GenerationTask): Promise<GenerationReceipt | undefined> {
      if (!/^[\w-]{1,128}$/.test(job.id)) return
      const file = receiptPath(job.id)
      const stat = await fs.promises.lstat(file).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
      if (!stat) return
      if (!stat.isFile()) throw new Error('任务回执必须是普通文件')
      try {
        const receipt = JSON.parse(await fs.promises.readFile(file, 'utf8')) as GenerationReceipt | null
        if (!receipt) throw new Error('任务回执为空')
        const { result, outputBytes, completedAt } = receipt
        if (!result || typeof result.filename !== 'string' || !rasterMimeType(result.filename) ||
          result.filename !== `gen_${job.id}${path.extname(result.filename)}` ||
          result.provider !== job.input.provider || result.model !== job.input.model ||
          !Number.isSafeInteger(result.width) || result.width <= 0 ||
          !Number.isSafeInteger(result.height) || result.height <= 0 ||
          typeof outputBytes !== 'number' || !Number.isSafeInteger(outputBytes) || outputBytes <= 0 ||
          typeof completedAt !== 'string' || !Number.isFinite(Date.parse(completedAt))) throw new Error('任务回执格式无效')
        const image = await fs.promises.lstat(storage.getImagePath(result.filename))
        if (image.isFile() && image.size === outputBytes) return receipt
      } catch { throw new Error('任务回执或对应图片不可读，已保留原文件') }
      throw new Error('任务回执与对应图片不一致，已保留原文件')
    },
    async remove(id: string) {
      await fs.promises.rm(receiptPath(id), { force: true })
    },
  }
}
