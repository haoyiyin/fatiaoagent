// Pure touch → desktop-input-event mapper for mobile Take Over in
// `DesktopViewPanel`. No DOM dependency: callers feed touch coordinates from
// React handlers and supply their own coordinate mapping + emit callback, so
// the gesture truth table is testable under plain Node.

export interface TouchPointLike {
  clientX: number
  clientY: number
}

export interface TouchInputMapperOptions {
  toPoint: (
    clientX: number,
    clientY: number,
  ) => { x: number; y: number } | null
  emit: (event: Record<string, unknown>) => void
  longPressMs?: number
  moveThresholdPx?: number
}

export interface TouchInputMapper {
  onTouchStart(touches: ArrayLike<TouchPointLike>): void
  onTouchMove(touches: ArrayLike<TouchPointLike>): void
  onTouchEnd(): void
  dispose(): void
}

const DEFAULT_LONG_PRESS_MS = 550
const DEFAULT_MOVE_THRESHOLD_PX = 10

export function createTouchInputMapper(
  opts: TouchInputMapperOptions,
): TouchInputMapper {
  const longPressMs = opts.longPressMs ?? DEFAULT_LONG_PRESS_MS
  const moveThresholdPx = opts.moveThresholdPx ?? DEFAULT_MOVE_THRESHOLD_PX

  let timer: ReturnType<typeof setTimeout> | null = null
  let active = false
  let disposed = false
  let scrolled = false
  let longPressed = false
  let startX = 0
  let startY = 0
  let lastX = 0
  let lastY = 0

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const reset = (): void => {
    clearTimer()
    active = false
    scrolled = false
    longPressed = false
  }

  const emitAt = (
    clientX: number,
    clientY: number,
    event: Record<string, unknown>,
  ): void => {
    const point = opts.toPoint(clientX, clientY)
    if (!point) return
    opts.emit({ ...event, x: point.x, y: point.y })
  }

  const fireRightClick = (): void => {
    if (disposed || !active || scrolled || longPressed) return
    longPressed = true
    emitAt(startX, startY, {
      type: 'mouse-down',
      button: 'right',
      clickCount: 1,
    })
    emitAt(startX, startY, {
      type: 'mouse-up',
      button: 'right',
      clickCount: 1,
    })
  }

  return {
    onTouchStart(touches: ArrayLike<TouchPointLike>): void {
      if (disposed) return
      reset()
      if (!touches || touches.length !== 1) return
      const touch = touches[0]
      active = true
      startX = touch.clientX
      startY = touch.clientY
      lastX = touch.clientX
      lastY = touch.clientY
      if (longPressMs > 0) {
        timer = setTimeout(() => {
          timer = null
          fireRightClick()
        }, longPressMs)
      }
    },

    onTouchMove(touches: ArrayLike<TouchPointLike>): void {
      if (disposed || !active) return
      if (!touches || touches.length !== 1) {
        clearTimer()
        return
      }
      const touch = touches[0]
      const dx = touch.clientX - startX
      const dy = touch.clientY - startY
      if (!scrolled) {
        if (Math.hypot(dx, dy) <= moveThresholdPx) return
        scrolled = true
        clearTimer()
      }
      // Natural touch scroll: dragging the finger up (decreasing clientY)
      // scrolls content down, i.e. positive deltaY.
      const deltaX = lastX - touch.clientX
      const deltaY = lastY - touch.clientY
      lastX = touch.clientX
      lastY = touch.clientY
      if (deltaX === 0 && deltaY === 0) return
      emitAt(touch.clientX, touch.clientY, {
        type: 'wheel',
        deltaX,
        deltaY,
      })
    },

    onTouchEnd(): void {
      if (disposed || !active) {
        clearTimer()
        return
      }
      clearTimer()
      const wasScrolled = scrolled
      const wasLongPressed = longPressed
      const endX = lastX
      const endY = lastY
      reset()
      if (wasScrolled || wasLongPressed) return
      emitAt(startX, startY, {
        type: 'mouse-down',
        button: 'left',
        clickCount: 1,
      })
      emitAt(endX, endY, {
        type: 'mouse-up',
        button: 'left',
        clickCount: 1,
      })
    },

    dispose(): void {
      disposed = true
      reset()
    },
  }
}
