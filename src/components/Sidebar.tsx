import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { useLocation, useNavigate } from 'react-router-dom'
import { Folder, LayoutGrid, Plus, PanelLeftClose, Heart, Images, LogOut, Settings, Sparkles, Tag, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { useSession } from '@/auth/useSession'
import { useSidebar } from '@/hooks/useSidebar'
import { useGallery } from '@/hooks/useGallery'
import { galleryBrowserQueryFromParams, galleryQueryToParams } from '@/lib/gallery-query'
import { fetchAccountSummary } from '@/api'
import type { AccountSummary, ViewFilter } from '@/types'

interface SidebarProps {
  collectionId?: string
  overview?: boolean
  onOverview?: () => void
  onOpenCollection?: (id: string) => void
  onNewCollection?: () => void
  onOpenTrash?: () => void
  beforeDesktopToggle?: () => void
  currentPage: 'gallery' | 'generate' | 'settings' | 'trash'
  filter?: ViewFilter
  onFilterChange?: (filter: ViewFilter) => void
  accountSummary?: AccountSummary | null
  onSignOut?: () => Promise<void> | void
}

export function Sidebar({
  currentPage, collectionId, overview, onOverview, onOpenCollection, onNewCollection, onOpenTrash,
  filter = 'all', onFilterChange, accountSummary, onSignOut, beforeDesktopToggle,
}: SidebarProps) {
  const gallery = useGallery()
  const { isMobile, desktopCollapsed, mobileOpen, registerCollapse, closeMobile, restoreMobileFocus, toggleDesktop } = useSidebar()
  const navigate = useNavigate()
  const location = useLocation()
  const { session, signOut } = useSession()
  const [loadedAccount, setLoadedAccount] = useState<{ key: string; value: AccountSummary } | null>(null)
  const sessionKey = session ? JSON.stringify([session.user.id, session.workspace.id]) : null
  useEffect(() => {
    if (accountSummary !== undefined || !sessionKey) return
    let active = true
    void fetchAccountSummary().then(value => { if (active) setLoadedAccount({ key: sessionKey, value }) }).catch(() => {})
    return () => { active = false }
  }, [accountSummary, sessionKey])
  const viewKey = session ? `banana-gallery-view:${JSON.stringify([session.user.id, session.workspace.id])}:query` : null
  let savedQuery = galleryBrowserQueryFromParams(new URLSearchParams())
  try { if (viewKey) savedQuery = galleryBrowserQueryFromParams(new URLSearchParams(JSON.parse(window.localStorage.getItem(viewKey) || '""'))) } catch { /* Optional browser preference. */ }
  const returnQuery = currentPage === 'trash' ? (location.state as { gallerySearch?: string } | null)?.gallerySearch : undefined
  if (returnQuery) savedQuery = galleryBrowserQueryFromParams(new URLSearchParams(returnQuery))
  const collections = useMemo(() => {
    const ids = new Set(gallery.allImages.map(image => image.id))
    return gallery.groups.map(group => ({ id: group.id, name: group.name, count: group.imageIds.filter(id => ids.has(id)).length }))
  }, [gallery.allImages, gallery.groups])
  const resolvedAccount = accountSummary === undefined ? (loadedAccount?.key === sessionKey ? loadedAccount.value : null) : accountSummary

  const canSignOut = currentPage !== 'settings' && !!session && resolvedAccount?.runtimeMode === 'personal-remote'

  const openFilter = (nextFilter: ViewFilter) => {
    if (onFilterChange) {
      onFilterChange(nextFilter)
      return
    }
    const query = nextFilter === 'all'
      ? savedQuery
      : { favorites: nextFilter === 'favorites', tags: nextFilter.startsWith('tag:') ? [nextFilter.slice(4)] : [] }
    navigate({ pathname: '/', search: galleryQueryToParams(query).toString() }, { replace: !!returnQuery && nextFilter === 'all' })
  }

  if (!isMobile && desktopCollapsed) return null

  const content = (
    <aside onClick={event => { if (isMobile && (event.target as HTMLElement).closest('button')) closeMobile() }} className="flex h-dvh w-56 max-w-[85vw] shrink-0 flex-col border-r border-[#1E2336] bg-[#0d0d14]">
      {/* Brand */}
      <div className="flex items-center gap-2 px-3 py-5">
        <img src="/icon.svg" alt="" className="h-7 w-7 rounded-lg" />
        <span className="whitespace-nowrap text-base font-semibold text-white">Banana Gallery</span>
        {!isMobile && (
          <button ref={registerCollapse} type="button" aria-label="收起侧边栏" title="收起侧边栏" aria-expanded={true}
            onClick={() => { beforeDesktopToggle?.(); toggleDesktop() }}
            className="ml-auto inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-indigo-400 motion-reduce:transition-none">
            <PanelLeftClose size={17} aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="px-3 pb-3">
        {currentPage === 'generate' ? (
          <div
            aria-current="page"
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-500 px-3 py-3 text-sm font-medium text-white shadow-lg shadow-indigo-950/40"
          >
            <Sparkles size={16} />
            生成图片
          </div>
        ) : (
          <button
            onClick={() => navigate('/generate')}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-3 py-3 text-sm font-medium text-white shadow-lg shadow-indigo-950/40 transition-colors hover:bg-indigo-500"
          >
            <Sparkles size={16} />
            生成图片
          </button>
        )}
      </div>

      {/* Main nav */}
      <nav className="flex flex-1 flex-col gap-1 overflow-y-auto px-2 pb-4">
        <NavItem
          icon={<LayoutGrid size={16} />}
          label="概览"
          active={currentPage === 'gallery' && !!overview}
          onClick={onOverview ?? (() => navigate('/?view=overview'))}
        />
        <NavItem
          icon={<Images size={16} />}
          label="全部图片"
          count={gallery.loadingMore ? gallery.total : gallery.allImages.length}
          active={currentPage === 'gallery' && !overview && !collectionId && filter === 'all'}
          onClick={() => openFilter('all')}
        />
        <NavItem
          icon={<Heart size={16} />}
          label="喜欢"
          count={gallery.favoriteCount}
          active={currentPage === 'gallery' && !collectionId && filter === 'favorites'}
          onClick={() => openFilter('favorites')}
        />
        <NavItem
          icon={<Trash2 size={16} />}
          label="回收站"
          count={gallery.trashCount}
          pageLink
          active={currentPage === 'trash'}
          onClick={() => {
            if (currentPage !== 'trash') (onOpenTrash ?? (() => navigate('/trash')))()
          }}
        />
        <NavItem
          icon={<Settings size={16} />}
          label="设置"
          active={currentPage === 'settings'}
          onClick={() => navigate('/settings')}
        />

        <div className="mt-4 mb-1 flex items-center justify-between px-2 text-xs font-medium text-zinc-500">
          <span>收藏夹</span>
          <button aria-label="新建收藏夹" title="新建收藏夹" className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white" onClick={() => onNewCollection ? onNewCollection() : navigate('/', { state: { newCollection: true } })}><Plus size={15} /></button>
        </div>
        {collections.length ? collections.map(collection => <NavItem key={collection.id} icon={<Folder size={15} />} label={collection.name} count={collection.count} active={currentPage === 'gallery' && collectionId === collection.id} onClick={() => onOpenCollection ? onOpenCollection(collection.id) : navigate(`/?${galleryQueryToParams({ groupId: collection.id })}`)} />) : gallery.groupsLoading ? <p className="px-2 text-xs text-zinc-600">正在读取收藏夹…</p> : <p className="px-2 text-xs text-zinc-600">点击 ＋ 新建一个系列</p>}
        {currentPage !== 'gallery' && gallery.groupsError && <p role="alert" className="px-2 text-xs text-amber-300">{gallery.groupsError}<button onClick={() => void gallery.reloadGroups().catch(() => {})} className="ml-1 underline">重试收藏夹</button></p>}
        {/* Tags section */}
        <div className="mt-4 mb-1 px-2 text-xs font-medium text-zinc-500 uppercase tracking-wider">
          标签
        </div>
        {gallery.tags.length === 0 ? (
          <p className="px-2 text-xs text-zinc-600 italic">暂无标签</p>
        ) : (
          gallery.tags.map((tag) => (
            <NavItem
              key={tag}
              icon={<Tag size={14} />}
              label={tag}
              active={currentPage === 'gallery' && !collectionId && filter === `tag:${tag}`}
              onClick={() => openFilter(`tag:${tag}` as ViewFilter)}
            />
          ))
        )}
      </nav>

      {canSignOut && (
        <div className="border-t border-[#1E2336] p-2">
          <button type="button" onClick={async () => {
            try { await (onSignOut ?? signOut)() }
            catch (error) { toast.error(error instanceof Error ? error.message : '退出登录失败') }
          }} className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-zinc-400 hover:bg-white/5 hover:text-white focus-visible:outline-2 focus-visible:outline-indigo-400">
            <LogOut size={15} aria-hidden="true" />
            退出登录
          </button>
        </div>
      )}
    </aside>
  )
  if (!isMobile) return content
  return (
    <Dialog open={mobileOpen} onOpenChange={open => { if (!open) closeMobile() }}>
      <DialogContent className="left-0 top-0 h-dvh w-56 max-w-[85vw] translate-x-0 translate-y-0 gap-0 border-[#1E2336] bg-[#0d0d14] p-0"
        onCloseAutoFocus={event => {
          event.preventDefault()
          restoreMobileFocus()
        }}>
        <DialogTitle className="sr-only">导航</DialogTitle>
        <DialogDescription className="sr-only">图库、生成、设置与分类</DialogDescription>
        {content}
      </DialogContent>
    </Dialog>
  )
}

function NavItem({
  icon,
  label,
  count,
  pageLink,
  active,
  onClick,
}: {
  icon: ReactNode
  label: string
  count?: number
  pageLink?: boolean
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      aria-current={active ? (pageLink ? 'page' : 'true') : undefined}
      className={cn(
        'flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors',
        active
          ? 'bg-zinc-800 text-white'
          : 'text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200'
      )}
    >
      <span className={cn(active ? 'text-white' : 'text-zinc-500')}>{icon}</span>
      <span className="flex-1 truncate">{label}</span>
      {count !== undefined && (
        <span className="text-xs tabular-nums text-zinc-500">{count}</span>
      )}
    </button>
  )
}
