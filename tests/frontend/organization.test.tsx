// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { OrganizationBar } from '../../src/components/OrganizationBar'
import type { GalleryImage } from '../../src/types'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const images: GalleryImage[] = Array.from({ length: 3 }, (_, i) => ({
  id: String(i), filename: 'a.png', prompt: 'same prompt', referenceImages: [], tags: [],
  favorited: false, createdAt: '2026-09-11', assetType: 'recipe', width: 1, height: 1,
}))

function Harness({ onChanged = () => {}, visible = images }: { onChanged?: (images: GalleryImage[]) => void; visible?: GalleryImage[] }) {
  const [selected, onSelected] = useState(new Map<string, number>())
  const [selecting, onSelecting] = useState(true)
  return <OrganizationBar images={visible} loadingMore={false} selected={selected}
    onSelected={onSelected} selecting={selecting} onSelecting={onSelecting} onChanged={onChanged}
    groups={[]} groupId="" reloadGroups={async () => {}} />
}

it('adds tags from the dock and retries only the failed item with its refreshed version', async () => {
  const changed = vi.fn()
  const requests: Array<{ targets: Array<{ id: string; version: number }> }> = []
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    if (!init?.body) return Response.json({ ...images[1], version: 2 })
    const body = JSON.parse(String(init.body))
    requests.push(body)
    return Response.json({ results: body.targets.map((target: { id: string }) => (
      target.id === '1' && requests.length === 1
        ? { id: target.id, ok: false, error: '版本冲突' }
        : { id: target.id, ok: true, image: { ...images[Number(target.id)], tags: ['portrait'], version: 3 } }
    )) })
  })
  render(<Harness onChanged={changed} />)
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '全选当前' }))
  const dock = within(screen.getByRole('group', { name: '所选条目操作' }))
  await user.click(dock.getByRole('button', { name: '标签' }))
  await user.type(dock.getByLabelText('批量标签'), 'portrait')
  await user.click(dock.getByRole('button', { name: '添加' }))
  await waitFor(() => expect(changed).toHaveBeenCalledOnce())
  expect(changed.mock.calls[0][0].map((image: GalleryImage) => image.id)).toEqual(['0', '2'])
  expect(screen.getByText('已选 1 项')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toContain('失败 1 项')
  await user.click(screen.getByRole('button', { name: '重试失败项' }))
  await waitFor(() => expect(screen.getByText('已选 0 项')).toBeTruthy())
  expect(changed).toHaveBeenCalledTimes(2)
  expect(changed.mock.calls[1][0]).toEqual([{ ...images[1], tags: ['portrait'], version: 3 }])
  expect(requests).toMatchObject([
    { targets: images.map(image => ({ id: image.id, version: 0 })), action: { type: 'addTags', tags: ['portrait'] } },
    { targets: [{ id: '1', version: 2 }], action: { type: 'addTags', tags: ['portrait'] } },
  ])
})

it('only enables comparison for a valid selection and exits from the compact selection bar', async () => {
  render(<Harness />)
  const user = userEvent.setup()
  const compare = screen.getByRole<HTMLButtonElement>('button', { name: '对比' })
  expect(compare.disabled).toBe(true)
  await user.click(screen.getByRole('button', { name: '全选当前' }))
  expect(compare.disabled).toBe(false)
  await user.click(compare)
  expect(await screen.findByRole('dialog', { name: /对比/ })).toBeTruthy()
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('button', { name: '取消全选' }))
  expect(compare.disabled).toBe(true)
  await user.click(screen.getByRole('button', { name: '退出多选' }))
  expect(screen.queryByRole('group', { name: '所选条目操作' })).toBeNull()
})

it('submits trash only for visible IDs even if a stale selection reaches the dock', async () => {
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => Response.json({ results: [] }))
  vi.stubGlobal('fetch', fetch)
  const view = render(<Harness />)
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '全选当前' }))
  view.rerender(<Harness visible={[images[1]]} />)
  await user.click(screen.getByRole('button', { name: '移入回收站' }))
  expect(fetch).toHaveBeenCalledOnce()
  expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({
    targets: [{ id: '1', version: 0 }], action: { type: 'trash' },
  })
})

it('does not retry trash for an item hidden while its latest version is loading', async () => {
  const refresh = Promise.withResolvers<Response>()
  const fetch = vi.fn(async (url: string) => url === '/api/images/1' ? refresh.promise : Response.json({
    results: images.map(image => ({ id: image.id, ok: image.id !== '1', error: '版本冲突' })),
  }))
  vi.stubGlobal('fetch', fetch)
  const view = render(<Harness />)
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '全选当前' }))
  await user.click(screen.getByRole('button', { name: '移入回收站' }))
  await user.click(await screen.findByRole('button', { name: '重试失败项' }))
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/organization/batch', '/api/images/1'])
  view.rerender(<Harness visible={[images[0], images[2]]} />)
  await act(async () => refresh.resolve(Response.json({ ...images[1], version: 2 })))
  expect(fetch).toHaveBeenCalledTimes(2)
})
