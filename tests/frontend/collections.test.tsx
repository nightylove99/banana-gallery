// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Toaster } from 'sonner'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { RequireAuth } from '../../src/auth/RequireAuth'
import { GalleryProvider } from '../../src/hooks/GalleryProvider'
import { SessionProvider } from '../../src/auth/useSession'
import GalleryPage from '../../src/pages/GalleryPage'
import type { GalleryImage, ResultGroup } from '../../src/types'
let images: GalleryImage[], groups: ResultGroup[]
let copyResponse: Promise<Response> | undefined
let movedToTrash: boolean
let failTrash: boolean
let imagePage: ((url: string) => Response | Promise<Response>) | undefined
let favoriteGate: ((id: string) => Promise<void>) | undefined
const group = (id: string, name: string, imageIds: string[]): ResultGroup => ({ id, name, imageIds, assetType: 'recipe', coverId: imageIds[0], version: 0, createdAt: '2026-09-12', updatedAt: '2026-09-12' })
beforeEach(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) })
  copyResponse = undefined
  movedToTrash = true
  failTrash = false
  favoriteGate = undefined
  imagePage = undefined
  images = ['地球互动', '居家日常', '地球配方'].map((title, i) => ({ id: String(i), filename: `${i}.png`, prompt: title, title, referenceImages: [], tags: [], favorited: i === 0, createdAt: '2026-09-12', assetType: i === 2 ? 'work' : 'recipe', width: 1, height: 1 }))
  groups = [group('earth', '地球系列', ['0', '2'])]
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/session') return Response.json({ user: { id: 'collections', email: 'test@local' }, workspace: { id: 'collections', name: 'Test' } })
    if (url === '/api/groups' && init?.method === 'POST') { const body = JSON.parse(String(init.body)); const created = group('new', body.name, body.imageIds); groups.push(created); return Response.json(created, { status: 201 }) }
    if (url === '/api/groups') return Response.json(groups)
    if (url.startsWith('/api/groups/')) {
      const id = url.split('/').at(-1)
      const current = groups.find(g => g.id === id)!
      const body = JSON.parse(String(init?.body))
      if (current.version !== body.expectedVersion) return Response.json({ error: '收藏夹已变化，请刷新后重试' }, { status: 409 })
      if (init?.method === 'DELETE') { groups = groups.filter(g => g.id !== id); return Response.json({ ok: true }) }
      const next = { ...current, ...body, version: current.version + 1 }; groups = groups.map(g => g.id === id ? next : g); return Response.json(next)
    }
    if (url === '/api/images/2/copy' && copyResponse) return copyResponse
    if (url === '/api/images/1' && init?.method === 'DELETE') {
      if (failTrash) return Response.json({ error: '移入失败' }, { status: 500 })
      images = images.filter(image => image.id !== '1')
      return Response.json({ ok: true, version: 7, moved: movedToTrash })
    }
    if (url === '/api/trash/1/restore') {
      const restored = { ...images[0], id: '1', title: '居家日常', filename: '1.png' }
      images.push(restored)
      return Response.json(restored)
    }
    if (url.startsWith('/api/images/') && init?.method === 'PATCH') {
      const id = url.split('/').at(-1)
      const patch = JSON.parse(String(init.body))
      await favoriteGate?.(id!)
      const current = images.find(image => image.id === id)!
      if ((current.version || 0) !== patch.expectedVersion) return Response.json({}, { status: 409 })
      const updated = { ...current, ...patch, version: (current.version || 0) + 1 }
      images = images.map(image => image.id === id ? updated : image)
      return Response.json(updated)
    }
    if (url.startsWith('/api/images?') && imagePage) return imagePage(url)
    if (url.startsWith('/api/images')) return Response.json(images)
    return Response.json({}, { status: 404 })
  }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })
function LocationProbe() { return <span data-testid="location">{useLocation().search}</span> }
function mount(url = '/') { return render(<MemoryRouter initialEntries={[url]}><SessionProvider><RequireAuth><GalleryProvider><GalleryPage /></GalleryProvider></RequireAuth><Toaster /><LocationProbe /></SessionProvider></MemoryRouter>) }
async function detailButton(title: string) {
  const card = await screen.findByRole('button', { name: `打开 ${title}` })
  return within(card.parentElement!).getByRole('button', { name: '查看详情' })
}

function favoriteRequests() {
  return vi.mocked(fetch).mock.calls.filter(([url, init]) =>
    String(url).startsWith('/api/images/') && init?.method === 'PATCH')
}

it('keeps collected and uncollected images visible in one gallery, with search and likes', async () => {
  mount('/?assetType=recipe'); const user = userEvent.setup()
  expect(await screen.findByRole('button', { name: '打开 地球互动' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '打开 地球配方' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '打开 居家日常' })).toBeTruthy()
  const nav = within(screen.getByRole('navigation'))
  for (const label of [/^作品/, /^配方/]) expect(nav.queryByRole('button', { name: label })).toBeNull()
  expect(nav.getByRole('button', { name: /^地球系列\s*2$/ })).toBeTruthy()
  await user.click(nav.getByRole('button', { name: /^喜欢/ }))
  expect(screen.getByRole('button', { name: '打开 地球互动' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: '打开 居家日常' })).toBeNull()
  await user.click(nav.getByRole('button', { name: /^全部图片/ }))
  await user.click(screen.getByRole('button', { name: /^搜索与显示/ }))
  await user.type(screen.getByRole('searchbox', { name: '搜索图库' }), '地球')
  expect(screen.queryByRole('button', { name: '打开 居家日常' })).toBeNull()
  expect(screen.getByRole('button', { name: '打开 地球互动' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '打开 地球配方' })).toBeTruthy()
})
it('opens a single overview with collection cards and only uncollected images', async () => {
  groups.push({ ...group('works', '旧作品夹', []), assetType: 'work' })
  mount('/?view=overview&assetType=work')
  const user = userEvent.setup()
  const card = await screen.findByRole('button', { name: '打开收藏夹 地球系列' })
  expect(within(card).getByText('2 张图片')).toBeTruthy()
  expect(screen.getByRole('button', { name: '打开收藏夹 旧作品夹' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '打开 居家日常' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: '打开 地球互动' })).toBeNull()
  await user.click(card)
  expect(screen.getByRole('button', { name: '打开 地球互动' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '打开 地球配方' })).toBeTruthy()
})
it('creates an empty collection, adds a single image and deletes only the collection', async () => {
  mount(); const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '新建收藏夹', exact: true }))
  let dialog = screen.getByRole('dialog', { name: '新建收藏夹' })
  await user.type(within(dialog).getByLabelText('收藏夹名称'), '居家系列')
  await user.click(within(dialog).getByRole('button', { name: '创建', exact: true }))
  await waitFor(() => expect(groups.find(g => g.id === 'new')?.imageIds).toEqual([]))
  const image = screen.getByRole('button', { name: '打开 居家日常' })
  await user.click(within(image.parentElement!).getByRole('button', { name: '加入收藏夹' }))
  dialog = screen.getByRole('dialog', { name: '加入收藏夹' })
  await user.click(within(dialog).getByRole('button', { name: /^居家系列/ }))
  await waitFor(() => expect(groups.find(g => g.id === 'new')?.imageIds).toEqual(['1']))
  expect(images[1].favorited).toBe(false)
  await user.click(await screen.findByRole('button', { name: /^居家系列/ }))
  expect(screen.getByRole('button', { name: '打开 居家日常' })).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '管理收藏夹' }))
  await user.click(screen.getByRole('button', { name: '删除收藏夹（保留图片）' }))
  await waitFor(() => expect(groups).toHaveLength(1))
  expect(await screen.findByRole('button', { name: '打开 居家日常' })).toBeTruthy()
  expect(images).toHaveLength(3)
})
it('adds selected images to another collection without losing existing membership, then removes them', async () => {
  groups.push(group('home', '居家系列', [])); mount('/?assetType=recipe&group=earth'); const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '多选整理' }))
  await user.click(screen.getByRole('checkbox', { name: '选择 地球互动' }))
  await user.click(screen.getByRole('button', { name: '收藏夹', exact: true }))
  await user.click(screen.getByRole('button', { name: '加入收藏夹', exact: true }))
  await user.click(within(screen.getByRole('dialog', { name: '加入收藏夹' })).getByRole('button', { name: /^居家系列/ }))
  await waitFor(() => expect(groups.find(g => g.id === 'home')?.imageIds).toEqual(['0']))
  expect(groups[0].imageIds).toEqual(['0', '2'])
  await user.click(screen.getByRole('button', { name: /^居家系列/ }))
  await user.click(screen.getByRole('button', { name: '多选整理' }))
  await user.click(screen.getByRole('checkbox', { name: '选择 地球互动' }))
  await user.click(screen.getByRole('button', { name: '收藏夹', exact: true }))
  await user.click(screen.getByRole('button', { name: '移出当前收藏夹' }))
  await waitFor(() => expect(groups.find(g => g.id === 'home')?.imageIds).toEqual([]))
  expect(groups[0].imageIds).toEqual(['0', '2'])
})
it('ignores the old type in a collection URL and shows all members', async () => {
  mount('/?assetType=work&group=earth&view=overview')
  expect(await screen.findByRole('button', { name: '管理收藏夹' })).toBeTruthy()
  expect(await screen.findByRole('button', { name: '打开 地球配方' })).toBeTruthy()
  expect(screen.getByRole('button', { name: '打开 地球互动' })).toBeTruthy()
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?group=earth'))
})
it('renames a collection and changes its cover while preserving the old best result', async () => {
  groups[0].imageIds.push('1'); groups[0].bestId = '0'
  mount('/?assetType=recipe&group=earth'); const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '管理收藏夹' }))
  const dialog = screen.getByRole('dialog', { name: '管理收藏夹' })
  await user.clear(within(dialog).getByLabelText('收藏夹名称'))
  await user.type(within(dialog).getByLabelText('收藏夹名称'), '人物与地球')
  await user.selectOptions(within(dialog).getByLabelText('收藏夹封面'), '1')
  await user.click(within(dialog).getByRole('button', { name: '保存修改' }))
  await waitFor(() => expect(groups[0]).toMatchObject({ name: '人物与地球', coverId: '1', bestId: '0' }))
  expect(screen.getByRole('button', { name: /^人物与地球/ })).toBeTruthy()
})
it('adds from details without losing a title draft or navigating the underlying detail', async () => {
  mount('/?view=all'); const user = userEvent.setup()
  await user.click(await detailButton('居家日常'))
  await user.click(screen.getByRole('button', { name: /更多信息/ }))
  await user.type(screen.getByLabelText('标题'), ' 草稿')
  await user.click(screen.getByRole('button', { name: '加入收藏夹', exact: true }))
  const dialog = screen.getByRole('dialog', { name: '加入收藏夹' })
  await user.click(within(dialog).getByRole('button', { name: /^地球系列/ }))
  await waitFor(() => expect(groups[0].imageIds).toContain('1'))
  expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('居家日常 草稿')
  await user.click(screen.getByRole('button', { name: '加入收藏夹', exact: true }))
  within(screen.getByRole('dialog', { name: '加入收藏夹' })).getByRole('button', { name: '取消' }).focus()
  await user.keyboard('{ArrowLeft}li')
  expect(favoriteRequests()).toHaveLength(0)
  await user.click(within(screen.getByRole('dialog', { name: '加入收藏夹' })).getByRole('button', { name: '取消' }))
  expect(screen.queryByText('修改尚未保存')).toBeNull()
  expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('居家日常 草稿')
})
it('shows external imports on focus while preserving the open detail draft', async () => {
  mount('/?view=all'); const user = userEvent.setup()
  await user.click(await detailButton('居家日常'))
  await user.click(screen.getByRole('button', { name: /更多信息/ }))
  await user.type(screen.getByLabelText('标题'), ' 草稿')
  images = [{ ...images[1], id: 'imported', filename: 'imported.png', title: '扩展新配方' }, ...images]
  window.dispatchEvent(new Event('focus'))
  // The gallery behind the modal updates without replacing or closing the editor.
  expect(await screen.findByRole('button', { name: '打开 扩展新配方', hidden: true })).toBeTruthy()
  expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('居家日常 草稿')
  expect(screen.queryByText('加载更新')).toBeNull()
  expect(screen.getByTestId('location').textContent).toBe('')
})
it('recovers a membership conflict without overwriting someone else’s additions', async () => {
  mount('/?view=all'); const user = userEvent.setup()
  const card = await screen.findByRole('button', { name: '打开 居家日常' })
  await user.click(within(card.parentElement!).getByRole('button', { name: '加入收藏夹' }))
  groups[0] = { ...groups[0], version: 1, imageIds: ['0', '2', 'concurrent'] }
  const dialog = screen.getByRole('dialog', { name: '加入收藏夹' })
  await user.click(within(dialog).getByRole('button', { name: /^地球系列/ }))
  expect(await within(dialog).findByRole('alert')).toBeTruthy()
  expect(groups[0].imageIds).not.toContain('1')
  await user.click(within(dialog).getByRole('button', { name: /^地球系列/ }))
  await waitFor(() => expect(groups[0].imageIds).toEqual(['0', '2', 'concurrent', '1']))
})

it('lists concrete collections on the generation page and returns to the saved collection query', async () => {
  const { Sidebar } = await import('../../src/components/Sidebar')
  groups.push({...group('works','作品专用',[]),assetType:'work'})
  const saved = 'view=all&group=earth&q=%E5%9C%B0%E7%90%83&assetType=recipe'
  window.localStorage.setItem('banana-gallery-view:["collections","collections"]:query', JSON.stringify(saved))
  render(<MemoryRouter initialEntries={['/generate']}><SessionProvider><RequireAuth><GalleryProvider><Sidebar currentPage="generate" /><LocationProbe /></GalleryProvider></RequireAuth></SessionProvider></MemoryRouter>)
  expect(await screen.findByRole('button', { name: /地球系列/ })).toBeTruthy()
  expect(screen.getByRole('button', { name: /作品专用/ })).toBeTruthy()
  await userEvent.setup().click(screen.getByRole('button', { name: /^全部图片/ }))
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?group=earth&q=%E5%9C%B0%E7%90%83'))
})

it('allows a mixed selection to be added to any existing collection', async () => {
  groups.push({ ...group('works', '第二收藏夹', []), assetType: 'work' })
  mount(); const user = userEvent.setup()
  await screen.findByRole('button', { name: '打开 地球配方' })
  await user.click(screen.getByRole('button', { name: '多选整理' }))
  await user.click(screen.getByRole('button', { name: '全选当前' }))
  expect(screen.queryByRole('button', { name: /改为配方|改为作品/ })).toBeNull()
  await user.click(screen.getByRole('button', { name: '收藏夹', exact: true }))
  const dialog = screen.getByRole('dialog', { name: '加入收藏夹' })
  expect(within(dialog).getByRole('button', { name: /地球系列/ })).toBeTruthy()
  await user.click(within(dialog).getByRole('button', { name: /第二收藏夹/ }))
  await waitFor(() => expect(groups.find(group => group.id === 'works')?.imageIds).toEqual(['0', '1', '2']))
})

it('recycles the card immediately without opening a detail or confirmation, and can undo', async () => {
  mount()
  const user = userEvent.setup()
  const card = await screen.findByRole('button', { name: '打开 居家日常' })
  const actions = within(card.parentElement!)
  expect(actions.queryByRole('button', { name: '复制为新条目' })).toBeNull()
  await user.click(actions.getByRole('button', { name: '移入回收站' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '打开 居家日常' })).toBeNull())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(await screen.findByText('已移入回收站')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '撤销' }))
  expect(await screen.findByRole('button', { name: '打开 居家日常' })).toBeTruthy()
  const undo = vi.mocked(fetch).mock.calls.find(([url]) => url === '/api/trash/1/restore')
  expect(JSON.parse(String(undo?.[1]?.body))).toEqual({ expectedVersion: 7 })
})

it('does not offer undo for a card already moved to trash elsewhere', async () => {
  movedToTrash = false
  mount()
  const card = await screen.findByRole('button', { name: '打开 居家日常' })
  await userEvent.setup().click(within(card.parentElement!).getByRole('button', { name: '移入回收站' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '打开 居家日常' })).toBeNull())
  expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
})

it('copies a gallery item only once while pending and opens the copy from the toast', async () => {
  const { promise, resolve } = Promise.withResolvers<Response>()
  copyResponse = promise
  mount('/?assetType=work&view=all')
  const user = userEvent.setup()
  await user.click(await detailButton('地球配方'))
  const copy = await screen.findByRole<HTMLButtonElement>('button', { name: '复制为新条目' })
  await user.dblClick(copy)
  expect(copy.disabled).toBe(true)
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/images/2/copy')).toHaveLength(1)
  resolve(Response.json({ ...images[2], id: 'image-copy', title: '新条目', workCode: '#NEW', sourceAssetId: '2' }))
  fireEvent.click(await screen.findByRole('button', { name: '查看新条目' }))
  const copiedDetail = within(await screen.findByRole('dialog', { name: '新条目' }))
  expect(copiedDetail.getByText('图片详情')).toBeTruthy()
  expect(copiedDetail.queryByText('当前条目不在筛选范围')).toBeNull()
  expect(screen.getByRole('button', { name: '打开 新条目', hidden: true })).toBeTruthy()
})

it('retains a compare item and the current view when deletion fails', async () => {
  failTrash = true
  mount('/?view=all')
  const user = userEvent.setup()
  await screen.findByRole('button', { name: '打开 居家日常' })
  await user.click(screen.getByRole('button', { name: '多选整理' }))
  await user.click(screen.getByRole('button', { name: '全选当前' }))
  await user.click(screen.getByRole('button', { name: '对比' }))
  await user.click(screen.getByRole('button', { name: '放大查看 居家日常' }))
  await user.click(screen.getByRole('button', { name: '移入回收站' }))
  expect(await screen.findByText(/移入回收站失败，请重试/)).toBeTruthy()
  expect(screen.getByRole('dialog', { name: /居家日常 · .* \/ 3/ })).toBeTruthy()
})

it('keeps only selected collection members when entering a collection', async () => {
  mount('/?view=all')
  const user = userEvent.setup()
  await screen.findByRole('button', { name: '打开 居家日常' })
  await user.click(screen.getByRole('button', { name: '多选整理' }))
  await user.click(screen.getByRole('button', { name: '全选当前' }))
  await user.click(screen.getByRole('button', { name: /地球系列/ }))
  expect(screen.getByText('已选 2 项')).toBeTruthy()
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '选择 地球互动' }).checked).toBe(true)
  expect(screen.queryByRole('checkbox', { name: '选择 居家日常' })).toBeNull()
})

it('opens images first, navigates without wrapping, and opens details directly from the card', async () => {
  mount('/?view=all')
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '打开 地球互动' }))
  const viewer = () => screen.getByRole('dialog')
  expect(viewer().classList.contains('h-dvh')).toBe(true)
  expect(viewer().classList.contains('max-w-none')).toBe(true)
  expect(viewer().classList.contains('translate-x-[-50%]')).toBe(false)
  expect(within(viewer()).queryByRole('heading', { name: '提示词' })).toBeNull()
  expect(within(viewer()).queryByRole('button', { name: '移入回收站' })).toBeNull()
  const img = within(viewer()).getByRole('img')
  expect(img.classList.contains('h-full')).toBe(true)
  expect(img.classList.contains('w-full')).toBe(true)
  expect(img.classList.contains('object-contain')).toBe(true)
  await user.click(within(viewer()).getByRole('button', { name: '下一张' }))
  expect(within(viewer()).getByRole('status').textContent).toBe('2 / 3')
  await user.click(within(viewer()).getByRole('img'))
  expect(screen.queryByRole('dialog')).toBeNull()
  await user.click(await screen.findByRole('button', { name: '打开 地球互动' }))
  await user.keyboard('{ArrowLeft}')
  expect(within(viewer()).getByRole('status').textContent).toBe('1 / 3')
  await user.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}')
  expect(within(viewer()).getByRole('status').textContent).toBe('3 / 3')
  expect(within(viewer()).getByRole<HTMLButtonElement>('button', { name: '下一张' }).disabled).toBe(true)
  await user.keyboard('{ArrowLeft}i')
  expect(screen.getByRole('dialog', { name: '居家日常' })).toBe(viewer())
  expect(within(viewer()).getByRole('heading', { name: '提示词' })).toBeTruthy()
  await user.keyboard('{Escape}')
  expect(within(viewer()).queryByRole('heading', { name: '提示词' })).toBeNull()
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  await user.click(await detailButton('地球互动'))
  expect(within(viewer()).getByText('图片详情')).toBeTruthy()
  await user.click(within(viewer()).getByRole('button', { name: '关闭详情' }))
  await user.click(await screen.findByRole('button', { name: '打开 地球互动' }))
  expect(within(viewer()).queryByText('图片详情')).toBeNull()
})

it.each(['i', '{Escape}'])('guards unsaved details when collapsing with %s', async shortcut => {
  mount('/?view=all')
  const user = userEvent.setup()
  await user.click(await detailButton('居家日常'))
  await user.click(screen.getByRole('button', { name: /更多信息/ }))
  await user.type(screen.getByLabelText('标题'), ' 草稿')
  await user.click(screen.getByRole('heading', { name: '提示词' }))
  await user.keyboard(shortcut)
  const confirmation = screen.getByRole('dialog', { name: '修改尚未保存' })
  await user.keyboard('il{ArrowRight}')
  expect(favoriteRequests()).toHaveLength(0)
  await user.click(within(confirmation).getByRole('button', { name: '放弃修改' }))
  const image = screen.getByRole('dialog', { name: '居家日常' })
  expect(within(image).queryByText('图片详情')).toBeNull()
  await user.keyboard('i')
  expect(within(image).getByText('图片详情')).toBeTruthy()
})

it('scopes L to the viewer, ignores repeat and modifiers, and allows concurrent writes to different images', async () => {
  const first = Promise.withResolvers<void>()
  favoriteGate = id => id === '0' ? first.promise : Promise.resolve()
  mount('/?view=all')
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '打开 地球互动' }))
  fireEvent.keyDown(document.activeElement!, { key: 'l', repeat: true })
  for (const modifier of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey']) {
    fireEvent.keyDown(document.activeElement!, { key: 'L', [modifier]: true })
  }
  expect(favoriteRequests()).toHaveLength(0)
  await user.keyboard('Ll')
  expect(favoriteRequests().map(([url]) => url)).toEqual(['/api/images/0'])
  expect(screen.getByRole('dialog', { name: '地球互动' })).toBeTruthy()
  await user.keyboard('{ArrowRight}l')
  await within(screen.getByRole('dialog', { name: '居家日常' })).findByRole('button', { name: '取消喜欢' })
  first.resolve()
  await waitFor(() => expect(images[0].favorited).toBe(false))
  expect(screen.getByRole('dialog', { name: '居家日常' })).toBeTruthy()
  await user.keyboard('i')
  await user.click(screen.getByRole('button', { name: /更多信息/ }))
  await user.type(screen.getByLabelText('标题'), 'l')
  await user.type(screen.getByLabelText('备注'), 'l')
  await user.click(screen.getByRole('button', { name: '添加', exact: true }))
  await user.type(screen.getByPlaceholderText('标签名'), 'l')
  await user.click(screen.getByRole('button', { name: '编辑提示词' }))
  await user.keyboard('l')
  expect(document.activeElement?.tagName).toBe('TEXTAREA')
  expect(favoriteRequests().map(([url]) => url)).toEqual(['/api/images/0', '/api/images/1'])
})

it('keeps a newly unliked favorite in the screening queue and restores the nearest visible card', async () => {
  images = images.map(image => ({ ...image, favorited: true }))
  mount('/?favorites=true')
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '打开 地球互动' }))
  await user.keyboard('l')
  const first = screen.getByRole('dialog', { name: '地球互动' })
  await within(first).findByRole('button', { name: '喜欢' })
  expect(within(first).getByRole('status').textContent).toBe('1 / 3')
  await user.keyboard('l')
  await within(first).findByRole('button', { name: '取消喜欢' })
  await user.keyboard('l')
  await within(first).findByRole('button', { name: '喜欢' })
  await user.keyboard('{ArrowRight}{ArrowLeft}')
  expect(screen.getByRole('dialog', { name: '地球互动' })).toBeTruthy()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement?.id).toBe('asset-1'))
  expect(screen.queryByRole('button', { name: '打开 地球互动' })).toBeNull()
})

it('retains the current image across a restarted pagination snapshot and appends newly loaded images', async () => {
  const restart = Promise.withResolvers<Response>()
  const finish = Promise.withResolvers<Response>()
  let firstPages = 0
  imagePage = url => {
    if (url.includes('cursor=old')) return restart.promise
    if (url.includes('cursor=new')) return finish.promise
    if (++firstPages === 1) return Response.json({ items: images.slice(0, 2), nextCursor: 'old', total: 3 })
    return Response.json({ items: images.slice(0, 1), nextCursor: 'new', total: 3 })
  }
  mount('/?view=all')
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '打开 居家日常' }))
  const dialog = screen.getByRole('dialog', { name: '居家日常' })
  expect(within(dialog).getByRole('status').textContent).toBe('2 / 2')
  restart.resolve(Response.json({}, { status: 409 }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '打开 居家日常', hidden: true })).toBeNull())
  expect(screen.getByRole('dialog', { name: '居家日常' })).toBe(dialog)
  finish.resolve(Response.json({ items: images.slice(1), nextCursor: null, total: 3 }))
  await waitFor(() => expect(within(dialog).getByRole('status').textContent).toBe('2 / 3'))
  await user.keyboard('{ArrowRight}')
  expect(screen.getByRole('dialog', { name: '地球配方' })).toBe(dialog)
})
