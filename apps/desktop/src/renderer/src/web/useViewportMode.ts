import { useEffect, useState } from 'react'
import { isWebRuntime } from './webIpcClient'

export type ViewportMode = 'mobile' | 'tablet' | 'desktop'
export type ViewportOrientation = 'portrait' | 'landscape'

export const COMPACT_LANDSCAPE_MAX_HEIGHT = 500
export const COMPACT_LANDSCAPE_MAX_WIDTH = 1024

export interface ViewportModeInfo {
  viewport: ViewportMode
  isMobile: boolean
  isTablet: boolean
  isDesktop: boolean
  width: number
  height: number
  orientation: ViewportOrientation
  isLandscape: boolean
  isCompactHeight: boolean
  useDrawerNav: boolean
}

export function classifyViewport(width: number): ViewportMode {
  if (width <= 768) return 'mobile'
  if (width <= 1024) return 'tablet'
  return 'desktop'
}

export function isCompactLandscapeViewport(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false
  return (
    width <= COMPACT_LANDSCAPE_MAX_WIDTH &&
    height <= COMPACT_LANDSCAPE_MAX_HEIGHT &&
    width > height
  )
}

export function resolveViewportLayout(width: number, height: number): ViewportModeInfo {
  const viewport = classifyViewport(width)
  const orientation: ViewportOrientation = width > height ? 'landscape' : 'portrait'
  const isCompactHeight = height <= COMPACT_LANDSCAPE_MAX_HEIGHT
  return {
    viewport,
    isMobile: viewport === 'mobile',
    isTablet: viewport === 'tablet',
    isDesktop: viewport === 'desktop',
    width,
    height,
    orientation,
    isLandscape: orientation === 'landscape',
    isCompactHeight,
    useDrawerNav: viewport === 'mobile' || isCompactLandscapeViewport(width, height),
  }
}

function readDimensions(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1280, height: 800 }
  const width = window.innerWidth
  const height = window.innerHeight
  return {
    width: typeof width === 'number' && Number.isFinite(width) ? width : 1280,
    height: typeof height === 'number' && Number.isFinite(height) ? height : 800,
  }
}

function syncViewportDataset(layout: ViewportModeInfo): void {
  if (!isWebRuntime() || typeof document === 'undefined') return
  const root = document.documentElement
  if (!root) return
  root.dataset.viewport = layout.viewport
  root.dataset.orientation = layout.orientation
  if (layout.isCompactHeight) root.dataset.compactHeight = '1'
  else delete root.dataset.compactHeight
  if (layout.useDrawerNav) root.dataset.drawerNav = '1'
  else delete root.dataset.drawerNav
}

function clearViewportDataset(): void {
  if (!isWebRuntime() || typeof document === 'undefined') return
  const root = document.documentElement
  if (!root) return
  delete root.dataset.viewport
  delete root.dataset.orientation
  delete root.dataset.compactHeight
  delete root.dataset.drawerNav
}

export function useViewportMode(): ViewportModeInfo {
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>(() => readDimensions())

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleChange = (): void => {
      const next = readDimensions()
      setDimensions((prev) => (prev.width === next.width && prev.height === next.height ? prev : next))
    }
    handleChange()
    window.addEventListener('resize', handleChange)
    window.addEventListener('orientationchange', handleChange)
    const visualViewport = window.visualViewport
    visualViewport?.addEventListener('resize', handleChange)
    return () => {
      window.removeEventListener('resize', handleChange)
      window.removeEventListener('orientationchange', handleChange)
      visualViewport?.removeEventListener('resize', handleChange)
    }
  }, [])

  const layout = resolveViewportLayout(dimensions.width, dimensions.height)

  useEffect(() => {
    syncViewportDataset(layout)
  }, [layout.viewport, layout.orientation, layout.isCompactHeight, layout.useDrawerNav])

  useEffect(() => () => {
    clearViewportDataset()
  }, [])

  return layout
}
