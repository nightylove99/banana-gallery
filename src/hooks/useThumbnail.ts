import { useEffect, useState } from 'react'
import type { GalleryImage } from '../types'
import { getThumbnailLoader, type ThumbnailLease } from '../lib/thumbnail-loader'

export function useThumbnail(image: GalleryImage | undefined, options: { preview?: boolean; priority?: 'high' | 'low' | 'auto'; retry?: number; enabled?: boolean } = {}) {
  const loader = getThumbnailLoader()
  const filename = image?.filename, version = image?.thumbnailVersion
  const priority = options.priority === 'low' ? 'background' : 'foreground'
  const retry = options.retry || 0, enabled = options.enabled !== false
  const key = JSON.stringify([filename, version])
  const [state, setState] = useState<{ key: string; src?: string; size?: string; error?: string; signal?: AbortSignal }>({ key: '' })

  useEffect(() => {
    if (!loader || !filename || !version || !enabled) return
    const controller = new AbortController()
    let lease: ThumbnailLease | undefined
    void loader.acquire({ filename, version, size: 'standard', priority }, controller.signal).then(next => {
      if (controller.signal.aborted) {
        next.release()
        return
      }
      lease = next
      setState({ key, src: next.url, size: next.size, signal: controller.signal })
    }, error => {
      if (!controller.signal.aborted) setState({ key, signal: controller.signal, error: error instanceof Error ? error.message : '缩略图加载失败' })
    })
    return () => {
      controller.abort()
      lease?.release()
    }
  }, [loader, filename, version, priority, retry, key, enabled])

  if (!filename || !enabled) return { src: undefined, error: undefined, ready: false, size: undefined }
  if (!loader || !version) return { src: `/api/assets/images/${filename}?thumbnail=true${retry ? `&retry=${retry}` : ''}`, error: undefined, ready: false, size: 'standard' }
  const current = state.key === key && !state.signal?.aborted ? state : undefined
  return { src: current?.src, error: current?.error, ready: !!current?.src, size: current?.size }
}
