// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { SidebarProvider } from '@/components/SidebarProvider'
import { SessionProvider } from '../../src/auth/useSession'
import { GalleryProvider } from '../../src/hooks/GalleryProvider'
import { RequireAuth } from '../../src/auth/RequireAuth'
import GalleryPage from '../../src/pages/GalleryPage'
import TrashPage from '../../src/pages/TrashPage'
import type { GalleryImage } from '../../src/types'
import type { GalleryAnchor } from '../../src/components/GalleryGrid'
import { useGalleryPosition } from '../../src/hooks/useGalleryPosition'
const prefix = 'banana-gallery-view:["positions","positions"]'
const query = ''
const images: GalleryImage[] = Array.from({length:240},(_,i)=>({id:String(i),filename:`${i}.png`,prompt:`image ${i}`,referenceImages:[],tags:[],favorited:false,assetType:'recipe',createdAt:new Date(Date.parse('2026-11-04')-i*1000).toISOString(),width:100,height:150}))
let nextPage: (()=>void) | undefined
let delayPages = false
const values = new Map<string,string>()
beforeEach(()=>{
  delayPages=false;nextPage=undefined;values.clear()
  vi.stubGlobal('localStorage',{getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>values.set(k,v)})
  vi.spyOn(HTMLElement.prototype,'clientWidth','get').mockReturnValue(1000)
  vi.spyOn(HTMLElement.prototype,'clientHeight','get').mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){
    const container=this.closest('[data-gallery-grid]')?.parentElement
    let top=0
    if(this.dataset.assetId || this.dataset.collectionId){
      const card = this.dataset.assetId ? this.parentElement! : this
      const rows = card.parentElement!
      const siblings = Array.from(rows.children)
      top=parseFloat(rows.style.top)+Math.floor(siblings.indexOf(card)/4)*358.5-(container?.scrollTop||0)
    }
    return {top,bottom:top+351,left:0,right:1000,width:1000,height:351,x:0,y:top,toJSON:()=>({})} as DOMRect
  })
  vi.stubGlobal('fetch',async(url:string)=>{
    if(url==='/api/session')return Response.json({user:{id:'positions',email:'test@local'},workspace:{id:'positions',name:'Test'}})
    if(url==='/api/trash')return Response.json([])
    if(url==='/api/gallery/state')return Response.json({revision:'r1',count:240,trashCount:0})
    if(url==='/api/groups')return Response.json([{id:'earth',name:'地球',imageIds:images.map(i=>i.id),version:0,createdAt:'2026-11-04',updatedAt:'2026-11-04'}])
    if(url.startsWith('/api/images?')){
      if(!delayPages)return Response.json(images)
      if(url.includes('cursor=')){await new Promise<void>(resolve=>{nextPage=resolve});return Response.json({items:images.slice(120),nextCursor:null,total:240})}
      return Response.json({items:images.slice(0,120),nextCursor:'next',total:240})
    }
    return Response.json({}, {status:404})
  })
})
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.restoreAllMocks()})
it('writes only the latest anchor after scrolling settles, and flushes on lifecycle events', () => {
  vi.useFakeTimers()
  try {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
      frames.push(callback)
      return frames.length
    })
    const write = vi.spyOn(window.localStorage, 'setItem')
    let anchor: GalleryAnchor = { id: 'first', offset: 0 }
    const grid = { current: { getAnchor: () => anchor, restoreAnchor: () => true, scrollToImage: () => true } }
    const container = { current: document.createElement('div') }
    const view = renderHook(() => useGalleryPosition({ storageKey: 'test', query, ready: true, content: images, grid, container }))
    act(() => frames.shift()!(0))
    for (let offset = 1; offset <= 3; offset++) {
      anchor = { id: 'first', offset }
      act(() => view.result.current.capture())
      act(() => vi.advanceTimersByTime(200))
      expect(write).not.toHaveBeenCalled()
    }
    act(() => vi.advanceTimersByTime(50))
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenLastCalledWith('test:position:' + query, JSON.stringify(anchor))

    anchor = { id: 'pagehide', offset: 0 }
    act(() => view.result.current.capture())
    window.dispatchEvent(new Event('pagehide'))
    expect(write).toHaveBeenLastCalledWith('test:position:' + query, JSON.stringify(anchor))

    anchor = { id: 'hidden', offset: 0 }
    act(() => view.result.current.capture())
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(write).toHaveBeenLastCalledWith('test:position:' + query, JSON.stringify(anchor))

    anchor = { id: 'unmount', offset: 0 }
    act(() => view.result.current.capture())
    view.unmount()
    expect(write).toHaveBeenLastCalledWith('test:position:' + query, JSON.stringify(anchor))
    vi.runOnlyPendingTimers()
    expect(write).toHaveBeenCalledTimes(4)
  } finally {
    vi.useRealTimers()
  }
})
function Probe(){return <span data-testid="url">{useLocation().search}</span>}
function mount(search=query){return render(<MemoryRouter initialEntries={['/?'+search]}><SessionProvider><RequireAuth><GalleryProvider><GalleryPage/><Probe/></GalleryProvider></RequireAuth></SessionProvider></MemoryRouter>)}
it('waits for remaining pages before restoring an anchor near a partial page boundary',async()=>{
  delayPages=true
  values.set(prefix+':query',JSON.stringify(query))
  values.set(prefix+':anchor',JSON.stringify({id:'119',offset:0}))
  values.set(prefix+':position:'+query,JSON.stringify({id:'119',offset:0,index:119,kind:'image'}))
  const view=mount()
  await waitFor(()=>expect(nextPage).toBeTypeOf('function'))
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,30))})
  const container=view.container.querySelector('[data-gallery-grid]')!.parentElement!
  expect(container.scrollTop).toBe(0)
  await act(async()=>{nextPage!()})
  await waitFor(()=>expect(container.scrollTop).toBe(20+29*358.5))
})
it('flushes a pending anchor when changing collections and restores its independent position',async()=>{
  const view=mount('group=earth')
  await screen.findByRole('button',{name:'管理收藏夹'})
  await waitFor(()=>expect(view.container.querySelector('#asset-0')).toBeTruthy())
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,30))})
  const c=view.container.querySelector('[data-gallery-grid]')!.parentElement!
  act(()=>{c.scrollTop=358.50;fireEvent.scroll(c)})
  const key=prefix+':position:group=earth'
  expect(values.has(key)).toBe(false)
  await userEvent.setup().click(screen.getByRole('button',{name:/^全部图片\s*240$/}))
  await waitFor(()=>expect(c.scrollTop).toBe(0))
  const saved=JSON.parse(values.get(key)!)
  expect(saved).toMatchObject({id:expect.any(String)})
  await userEvent.setup().click(screen.getByRole('button',{name:/^地球\s*240$/}))
  await waitFor(()=>expect(c.scrollTop).toBe(20+Math.floor(Number(saved.id)/4)*358.5-saved.offset))
})

it('returns keyboard focus and the previous offset to a virtualized card after closing detail', async () => {
  const view = mount()
  const user = userEvent.setup()
  await waitFor(() => expect(view.container.querySelector('#asset-0')).toBeTruthy())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
  const container = view.container.querySelector('[data-gallery-grid]')!.parentElement!
  const position = 20 + 30 * 358.5 - 65
  act(() => { container.scrollTop = position; fireEvent.scroll(container) })
  const card = await screen.findByRole('button', { name: '打开 image 120' })
  card.focus()
  await user.keyboard('{Enter}')
  await screen.findByRole('button', { name: '关闭大图' })

  act(() => { container.scrollTop = 0; fireEvent.scroll(container) })
  await waitFor(() => expect(view.container.querySelector('#asset-120')).toBeNull())
  await user.keyboard('{Escape}')

  await waitFor(() => expect(document.activeElement?.id).toBe('asset-120'))
  expect(container.scrollTop).toBe(position)
})

function Back() {
  const navigate = useNavigate()
  return <button onClick={() => navigate(-1)}>浏览器返回</button>
}

it.each(['sidebar', 'back'])('restores the filtered gallery and scroll anchor after returning from trash via %s', async method => {
  const search = 'group=earth&q=image'
  const view = render(<MemoryRouter initialEntries={['/?' + search]}>
    <SessionProvider><RequireAuth><GalleryProvider>
      <Routes><Route path="/" element={<GalleryPage />} /><Route path="/trash" element={<TrashPage />} /></Routes>
      <Probe /><Back />
    </GalleryProvider></RequireAuth></SessionProvider>
  </MemoryRouter>)
  const user = userEvent.setup()
  const trash = await screen.findByRole('button', { name: /^回收站\s*0$/ })
  await screen.findByRole('button', { name: '管理收藏夹' })
  await waitFor(() => expect(view.container.querySelector('#asset-0')).toBeTruthy())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
  const getScroller = () => view.container.querySelector('[data-gallery-grid]')?.parentElement
  const scroller = getScroller()!
  act(() => { scroller.scrollTop = 358.5; fireEvent.scroll(scroller) })
  expect(values.has(prefix + ':position:' + search)).toBe(false)
  await user.click(trash)
  await screen.findByRole('heading', { name: '回收站' })
  const saved = JSON.parse(values.get(prefix + ':position:' + search) || 'null')
  expect(saved).toMatchObject({ id: expect.any(String) })
  await user.click(screen.getByRole('button', { name: method === 'sidebar' ? /^全部图片\s*240$/ : '浏览器返回' }))
  await screen.findByRole('button', { name: '管理收藏夹' })
  expect(screen.getByTestId('url').textContent).toBe('?' + search)
  await waitFor(() => expect(getScroller()?.scrollTop).toBe(20 + Math.floor(Number(saved.id) / 4) * 358.5 - saved.offset))
})

it('reflows a virtual gallery in both directions and keeps the visible image at the same offset', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() =>
    document.querySelector('aside') ? 776 : 1000,
  )
  const rowHeight = ((776 - 40 - 24) / 3) * 1.5 + 12
  const offset = 75
  const scrollTop = 20 + 40 * rowHeight + offset
  values.set(prefix + ':position:', JSON.stringify({ id: '120', index: 120, kind: 'image', offset: -offset }))

  const view = render(
    <MemoryRouter><SessionProvider><RequireAuth><GalleryProvider><SidebarProvider>
      <GalleryPage />
    </SidebarProvider></GalleryProvider></RequireAuth></SessionProvider></MemoryRouter>,
  )
  const user = userEvent.setup()
  await screen.findByRole('button', { name: '打开 image 120' })
  const grid = view.container.querySelector('[data-gallery-grid]')!
  const container = grid.parentElement!
  const rowLayout = () => (grid.firstElementChild as HTMLElement).style.gridTemplateColumns
  expect(rowLayout()).toBe('repeat(3,minmax(0,1fr))')

  expect(container.scrollTop).toBe(scrollTop)

  await user.click(screen.getByRole('button', { name: '收起侧边栏' }))
  expect(rowLayout()).toBe('repeat(4,minmax(0,1fr))')
  expect(container.scrollTop).toBe(20 + 30 * 358.5 + offset)
  expect(screen.getByRole('button', { name: '打开 image 120' })).toBeTruthy()

  await user.click(screen.getByRole('button', { name: '展开侧边栏' }))
  expect(rowLayout()).toBe('repeat(3,minmax(0,1fr))')
  expect(container.scrollTop).toBe(scrollTop)
})
