import { useEffect, useState } from 'react'

export type ViewportMode = 'mobile' | 'tablet' | 'desktop'

export interface ViewportModeInfo {
  viewport: ViewportMode
  isMobile: boolean
  isTablet: boolean
  isDesktop: boolean
  width: number
}

export function classifyViewport(width: number): ViewportMode {
  if (width <= 768) return 'mobile'
  if (width <= 1024) return 'tablet'
  return 'desktop'
}

function readWidth(): number {
  if (typeof window === 'undefined') return 1280
  const width = window.innerWidth
  return typeof width === 'number' && Number.isFinite(width) ? width : 1280
}

export function useViewportMode(): ViewportModeInfo {
  const [width, setWidth] = useState<number>(() => readWidth())

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleResize = (): void => {
      setWidth(readWidth())
    }
    setWidth(readWidth())
    window.addEventListener('resize', handleResize)
    return () => {
      window.removeEventListener('resize', handleResize)
    }
  }, [])

  const viewport = classifyViewport(width)
  return {
    viewport,
    isMobile: viewport === 'mobile',
    isTablet: viewport === 'tablet',
    isDesktop: viewport === 'desktop',
    width,
  }
}
