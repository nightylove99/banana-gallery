import { Menu, PanelLeftOpen } from 'lucide-react'
import { useSidebar } from '@/hooks/useSidebar'

export function SidebarTrigger({ beforeDesktopToggle }: { beforeDesktopToggle?: () => void }) {
  const { isMobile, desktopCollapsed, mobileOpen, registerTrigger, openMobile, toggleDesktop } = useSidebar()
  if (!isMobile && !desktopCollapsed) return null
  const label = isMobile ? '打开导航' : '展开侧边栏'
  const Icon = isMobile ? Menu : PanelLeftOpen
  return (
    <button
      key={label}
      ref={registerTrigger}
      type="button"
      aria-label={label}
      title={label}
      aria-expanded={isMobile && mobileOpen}
      aria-haspopup={isMobile ? 'dialog' : undefined}
      onClick={event => {
        if (isMobile) {
          openMobile(event.currentTarget)
        } else {
          beforeDesktopToggle?.()
          toggleDesktop()
        }
      }}
      className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-indigo-400 motion-reduce:transition-none"
    >
      <Icon size={18} aria-hidden="true" />
    </button>
  )
}
