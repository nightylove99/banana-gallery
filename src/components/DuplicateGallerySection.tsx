import { useState } from 'react'
import { imageAssetUrl, referenceAssetUrl } from '@/api'
import { preferenceRequest } from '@/lib/preferences'
import type { DuplicateGalleryGroup } from '@/types'

const button = 'rounded-lg border border-zinc-700 px-3 py-2 text-zinc-200 hover:border-zinc-500 disabled:opacity-50'

export function DuplicateGallerySection({ onMerged }: { onMerged: () => void }) {
  const [groups, setGroups] = useState<DuplicateGalleryGroup[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [choices, setChoices] = useState<Record<string, string>>({})
  const identical = groups?.filter(group => group.identical) || []

  async function scan() {
    const result = await preferenceRequest<{ groups: DuplicateGalleryGroup[] }>('/gallery/duplicate-pairs')
    setGroups(result.groups)
    setChoices({})
  }

  async function refresh() {
    setBusy(true)
    setError('')
    setMessage('')
    try { await scan() }
    catch (err) { setError(err instanceof Error ? err.message : '无法读取重复副本') }
    finally { setBusy(false) }
  }

  async function merge(selected: DuplicateGalleryGroup[], identicalOnly: boolean) {
    const prompt = identicalOnly
      ? `合并 ${selected.length} 组提示词与参考图完全一致的副本？多余条目会移入回收站，可以恢复。`
      : '保留所选条目的提示词与参考图，其余条目移入回收站。可以从回收站恢复。确认合并？'
    if (!window.confirm(prompt)) return
    setBusy(true)
    setError('')
    setMessage('')
    let merged = 0
    try {
      const payloads = selected.map(group => {
        const keepId = identicalOnly ? group.keepId : choices[group.filename] || group.keepId
        const mergeIds = group.entries.filter(entry => entry.id !== keepId).map(entry => entry.id)
        return {
          keepId, mergeIds, onlyIdentical: identicalOnly,
          expectedVersions: Object.fromEntries(group.entries.map(entry => [entry.id, entry.version])),
        }
      })
      if (payloads.length === 1) {
        await preferenceRequest('/gallery/duplicate-pairs/merge', 'POST', payloads[0])
        merged = payloads[0].mergeIds.length
      } else {
        const result = await preferenceRequest<{ mergedCount?: number }>('/gallery/duplicate-pairs/merge', 'POST', { merges: payloads })
        merged = result.mergedCount ?? payloads.reduce((sum, item) => sum + item.mergeIds.length, 0)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '合并失败')
    } finally {
      if (merged) {
        setMessage(`已将 ${merged} 个副本移入回收站`)
        onMerged()
      }
      // Clear stale selections even when a concurrent edit rejected the merge.
      try { await scan() }
      catch { setGroups(undefined); setError(current => current || '无法刷新重复副本') }
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3 border-t border-zinc-800 pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p>整理历史重复副本{groups && <span className="ml-2 text-zinc-400">{groups.length} 组</span>}</p>
        <button type="button" className={button} disabled={busy} onClick={() => void refresh()}>
          {groups ? '重新扫描' : '扫描重复副本'}
        </button>
      </div>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      {message && <p role="status" className="text-emerald-300">{message}</p>}
      {identical.length > 0 && (
        <button type="button" className={button} disabled={busy} onClick={() => void merge(identical, true)}>
          {busy ? '正在合并重复副本…' : `一键合并内容完全一致的副本（${identical.length} 组）`}
        </button>
      )}
      {groups?.map(group => (
        <details key={group.filename} className="rounded-lg border border-zinc-800 px-3 py-2">
          <summary className="cursor-pointer text-zinc-300">
            {group.entries[0].title || group.entries[0].workCode} · {group.entries.length} 项 · {group.identical ? '提示词与参考图一致' : '提示词或参考图有差异'}
          </summary>
          <div className="mt-3 space-y-3">
            <a href={imageAssetUrl(group.filename)} target="_blank" rel="noreferrer" className="inline-block text-indigo-300">查看共享原图</a>
            <fieldset className="grid gap-2 md:grid-cols-2" disabled={busy}>
              <legend className="mb-2 text-zinc-300">选择保留条目</legend>
              {group.entries.map(entry => (
                <div key={entry.id} className="space-y-2 rounded-lg bg-zinc-900 p-3">
                  <label className="flex items-center gap-2">
                    <input type="radio" name={group.filename}
                      checked={(choices[group.filename] || group.keepId) === entry.id}
                      onChange={() => setChoices(current => ({ ...current, [group.filename]: entry.id }))} />
                    <span className="font-mono">{entry.workCode}</span>
                    {entry.title && <span>{entry.title}</span>}
                  </label>
                  <p className="text-xs text-zinc-400">
                    修改于 {new Date(entry.updatedAt).toLocaleString()} · 收藏夹：{entry.groups.map(item => item.name).join('、') || '无'} · 标签：{entry.tags.join('、') || '无'}
                  </p>
                  <p className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-zinc-200">{entry.prompt || '无提示词'}</p>
                  {entry.notes && <p className="whitespace-pre-wrap break-words text-zinc-400">{entry.notes}</p>}
                  {entry.referenceImages.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {entry.referenceImages.map((filename, index) => (
                        <a href={referenceAssetUrl(filename)} target="_blank" rel="noreferrer" key={`${index}:${filename}`}
                          className="max-w-48 break-words text-xs text-indigo-300">
                          参考图 {index + 1}{entry.referenceNotes?.[index] ? `：${entry.referenceNotes[index]}` : ''}
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </fieldset>
            <button type="button" className={button} disabled={busy} onClick={() => void merge([group], false)}>
              合并这一组
            </button>
          </div>
        </details>
      ))}
    </div>
  )
}
