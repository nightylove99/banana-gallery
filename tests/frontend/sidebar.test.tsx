// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from '@/App'

const storageKey = 'banana-gallery:sidebar-collapsed'
const values = new Map<string, string>()
const storage = {
  getItem: vi.fn((key: string) => values.get(key) ?? null),
  setItem: vi.fn((key: string, value: string) => values.set(key, value)),
}
let viewportWidth: number
let media: EventTarget

function resize(width: number) {
  act(() => {
    viewportWidth = width
    media.dispatchEvent(new Event('change'))
  })
}

beforeEach(() => {
  values.clear()
  viewportWidth = 768
  media = new EventTarget()
  Object.defineProperty(media, 'matches', { get: () => viewportWidth <= 767 })
  vi.stubGlobal('matchMedia', (query: string) => query === '(max-width: 767px)' ? media : new EventTarget())
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/session') return Response.json({ user: { id: 'sidebar', email: 'test@local' }, workspace: { id: 'sidebar', name: 'Test' } })
    if (url === '/api/gallery/state') return Response.json({ revision: 'r1', count: 0, trashCount: 0 })
    if (url.startsWith('/api/images?') || url === '/api/groups' || url === '/api/trash') return Response.json([])
    return Response.json({}, { status: 404 })
  })
})
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

function RouteControls() {
  const navigate = useNavigate()
  return <div>{['/', '/generate', '/settings', '/trash'].map(path => (
    <button key={path} type="button" onClick={() => navigate(path)}>{path}</button>
  ))}<button type="button" onClick={() => navigate(-1)}>返回上一页</button></div>
}
function mount(path = '/') {
  return render(<MemoryRouter initialEntries={[path]}><App /><RouteControls /></MemoryRouter>)
}
const collapseButton = () => screen.getByRole('button', { name: '收起侧边栏' })
const expandButton = () => screen.getByRole('button', { name: '展开侧边栏' })
const mobileButton = () => screen.getByRole('button', { name: '打开导航' })

it('unmounts desktop navigation, hands focus off both ways and keeps the trigger in the gallery selection header', async () => {
  const user = userEvent.setup()
  await mountGallery()
  const sidebar = screen.getByRole('complementary')
  expect(sidebar.classList.contains('w-56')).toBe(true)
  expect(screen.queryByRole('button', { name: '展开侧边栏' })).toBeNull()
  await user.click(collapseButton())
  expect(sidebar.isConnected).toBe(false)
  expect(screen.queryByRole('navigation')).toBeNull()
  expect(document.activeElement).toBe(expandButton())
  expect(expandButton().getAttribute('aria-expanded')).toBe('false')
  expect(expandButton().title).toBe('展开侧边栏')
  await user.tab()
  expect(sidebar.contains(document.activeElement)).toBe(false)
  await user.click(screen.getByRole('button', { name: '多选整理' }))
  expect(expandButton().closest('header')?.contains(screen.getByRole('button', { name: '退出多选' }))).toBe(true)
  await user.click(expandButton())
  expect(document.activeElement).toBe(collapseButton())
  expect(screen.queryByRole('button', { name: '展开侧边栏' })).toBeNull()
  expect(values.get(storageKey)).toBe('false')
})

async function mountGallery() {
  const view = mount()
  await screen.findByRole('button', { name: '多选整理' })
  return view
}

it('shares the desktop preference across all four headers and starts collapsed on remount', async () => {
  const user = userEvent.setup()
  const view = await mountGallery()
  await user.click(collapseButton())
  expect(values.get(storageKey)).toBe('true')
  for (const [path, heading] of [['/generate', '图片生成'], ['/settings', '设置'], ['/trash', '回收站']]) {
    await user.click(screen.getByRole('button', { name: path }))
    const header = (await screen.findByRole('heading', { name: heading, exact: true })).closest('header')!
    expect(within(header).getAllByRole('button')[0]).toBe(expandButton())
    expect(screen.queryByRole('complementary')).toBeNull()
  }
  view.unmount()

  const next = mount('/trash')
  const insertedAsides: Element[] = []
  const collect = (records: MutationRecord[]) => {
    for (const record of records) for (const node of record.addedNodes) {
      if (node instanceof Element) {
        if (node.matches('aside')) insertedAsides.push(node)
        insertedAsides.push(...node.querySelectorAll('aside'))
      }
    }
  }
  const observer = new MutationObserver(collect)
  observer.observe(next.container, { childList: true, subtree: true })
  try {
    await screen.findByRole('button', { name: '展开侧边栏' })
    collect(observer.takeRecords())
    expect(insertedAsides).toEqual([])
  } finally {
    observer.disconnect()
  }
})

it.each(['invalid', 'unavailable'])('defaults to expanded for %s storage and still toggles', async mode => {
  if (mode === 'invalid') values.set(storageKey, '1')
  else {
    storage.getItem.mockImplementation(() => { throw new Error('cannot read') })
    storage.setItem.mockImplementation(() => { throw new Error('cannot write') })
  }
  const user = userEvent.setup()
  await mountGallery()
  await user.click(collapseButton())
  expect(expandButton()).toBeTruthy()
  await user.click(expandButton())
  expect(collapseButton()).toBeTruthy()
})

it.each(['true', 'false'])('uses drawer-only navigation below 768px without changing desktop preference %s', async preference => {
  values.set(storageKey, preference)
  resize(767)
  const user = userEvent.setup()
  const { container } = await mountGallery()
  const opener = mobileButton()
  expect(opener.closest('header')?.querySelector('button')).toBe(opener)
  expect(opener.title).toBe('打开导航')
  expect(opener.getAttribute('aria-expanded')).toBe('false')
  expect(container.querySelector('.w-11, aside')).toBeNull()

  await user.click(opener)
  await screen.findByRole('dialog', { name: '导航' })
  expect(opener.getAttribute('aria-expanded')).toBe('true')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(document.activeElement).toBe(opener))
  expect(screen.queryByRole('dialog')).toBeNull()

  await user.click(opener)
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '设置' }))
  await screen.findByRole('heading', { name: '设置' })
  expect(opener.isConnected).toBe(false)
  expect(mobileButton().getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('dialog')).toBeNull()

  const routeBack = screen.getByRole('button', { name: '返回上一页' })
  await user.click(mobileButton())
  // Browser back changes the route without invoking any navigation item in the drawer.
  fireEvent.click(routeBack)
  await screen.findByRole('button', { name: '多选整理' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(mobileButton().getAttribute('aria-expanded')).toBe('false')

  await user.click(mobileButton())
  resize(768)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.querySelector('[data-state="open"].fixed.inset-0')).toBeNull()
  expect(screen.queryByRole('button', { name: '打开导航' })).toBeNull()
  expect(preference === 'true' ? expandButton() : collapseButton()).toBeTruthy()
  expect(values.get(storageKey)).toBe(preference)
  resize(767)
  expect(mobileButton().getAttribute('aria-expanded')).toBe('false')
})
