import type { ReactNode } from 'react'
import { SidebarContext, useSidebarState } from '@/hooks/useSidebar'

export function SidebarProvider({ children }: { children: ReactNode }) {
  const sidebar = useSidebarState(true)
  return <SidebarContext.Provider value={sidebar}>{children}</SidebarContext.Provider>
}
