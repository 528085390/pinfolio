import { useEffect, useRef } from 'react'

/**
 * 页面可见性感知轮询：
 * - 切到后台（document.visibilityState === 'hidden'）时停止定时回调，节省网络与电量；
 * - 切回前台时立即补发一次回调，并在 enabled 为真期间恢复 intervalMs 周期；
 * - 卸载时完整清理定时器与 visibilitychange 监听，避免长会话内存泄漏。
 */
export function useVisibilityPoll(
  callback: () => void,
  intervalMs: number,
  enabled = true,
): void {
  const cbRef = useRef(callback)
  cbRef.current = callback

  useEffect(() => {
    if (!enabled || intervalMs <= 0) return

    let timer: ReturnType<typeof setInterval> | null = null

    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }

    const startTimer = () => {
      if (timer !== null) return
      timer = setInterval(() => {
        if (document.visibilityState === 'visible') {
          cbRef.current()
        }
      }, intervalMs)
    }

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        cbRef.current()
        startTimer()
      } else {
        stopTimer()
      }
    }

    if (document.visibilityState === 'visible') {
      startTimer()
    }
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      stopTimer()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [intervalMs, enabled])
}
