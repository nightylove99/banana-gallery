import { createContext, useContext, useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useLocation } from 'react-router-dom'

const storageKey = 'banana-gallery:sidebar-collapsed'
const mobileQuery = '(max-width: 767px)'

function getIsMobile() {
  return typeof window !== 'undefined' && (window.matchMedia?.(mobileQuery).matches ?? false)
}

function subscribeToMobile(change: () => void) {
  const media = window.matchMedia?.(mobileQuery)
  media?.addEventListener('change', change)
  return () => media?.removeEventListener('change', change)
}

const noopSubscribe = () => () => {}
const getServerIsMobile = () => false

export function useSidebarState(enabled: boolean) {
  const location = useLocation()
  const isMobile = useSyncExternalStore(enabled ? subscribeToMobile : noopSubscribe, enabled ? getIsMobile : getServerIsMobile, getServerIsMobile)
  const [desktopCollapsed, setDesktopCollapsed] = useState(() => {
    if (!enabled) return false
    try { return window.localStorage.getItem(storageKey) === 'true' } catch { return false }
  })
  const [openAt, setOpenAt] = useState<typeof location | null>(null)
  const mobileOpen = isMobile && openAt === location
  if (openAt && !mobileOpen) setOpenAt(null)

  const triggerRef = useRef<HTMLButtonElement>(null)
  const collapseRef = useRef<HTMLButtonElement>(null)
  const mobileOpener = useRef<HTMLButtonElement>(null)
  const desktopFocus = useRef(false)
  const registerTrigger = useCallback((button: HTMLButtonElement | null) => { triggerRef.current = button }, [])
  const registerCollapse = useCallback((button: HTMLButtonElement | null) => { collapseRef.current = button }, [])

  useLayoutEffect(() => {
    if (!desktopFocus.current) return
    desktopFocus.current = false
    if (!isMobile) (desktopCollapsed ? triggerRef : collapseRef).current?.focus({ preventScroll: true })
  }, [desktopCollapsed, isMobile])

  return {
    desktopCollapsed, isMobile, mobileOpen, registerTrigger, registerCollapse,
    openMobile(opener: HTMLButtonElement) {
      if (!isMobile) return
      mobileOpener.current = opener
      setOpenAt(location)
    },
    closeMobile() {
      setOpenAt(null)
    },
    restoreMobileFocus() {
      const opener = mobileOpener.current
      mobileOpener.current = null
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    },
    toggleDesktop() {
      if (isMobile) return
      const next = !desktopCollapsed
      desktopFocus.current = true
      setDesktopCollapsed(next)
      try { window.localStorage.setItem(storageKey, String(next)) } catch { /* Session state still works. */ }
    },
  }
}

export const SidebarContext = createContext<ReturnType<typeof useSidebarState> | null>(null)

export function useSidebar() {
  const shared = useContext(SidebarContext)
  const fallback = useSidebarState(shared === null)
  return shared ?? fallback
}
