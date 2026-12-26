import { Component, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react'
import { Button } from './ui'
import { t } from '../lib/i18n'

const CHUNK_ERROR_RE =
  /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk [\w-]+ failed/i

export function isChunkLoadError(err: unknown): boolean {
  if (!err) return false
  const name = typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name ?? '') : ''
  const msg = err instanceof Error ? err.message : String(err)
  return CHUNK_ERROR_RE.test(`${name} ${msg}`)
}

export interface ErrorBoundaryProps {
  readonly children: ReactNode
  /** 切换路由等关键标识变化时自动清除错误状态。 */
  readonly resetKey?: string
  /** root = 整页兜底；page = 单个业务页面隔离卡片。 */
  readonly scope?: 'root' | 'page'
  readonly onReset?: () => void
}

interface ErrorBoundaryState {
  hasError: boolean
  error: Error | null
  isChunkError: boolean
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    error: null,
    isChunkError: false,
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      error,
      isChunkError: isChunkLoadError(error),
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ErrorBoundary]', this.props.scope ?? 'page', error, info.componentStack)
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null, isChunkError: false })
    }
  }

  private readonly handleRetry = (): void => {
    this.setState({ hasError: false, error: null, isChunkError: false })
    this.props.onReset?.()
  }

  private readonly handleReload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload()
    }
  }

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children
    }
    const isRoot = this.props.scope === 'root'
    const isChunk = this.state.isChunkError
    const title = isChunk
      ? t('检测到新版本发布，请安全刷新')
      : isRoot
        ? t('应用遇到异常')
        : t('当前页面渲染失败')
    const detail = isChunk
      ? t('页面资源已更新，刷新后即可继续使用最新版本。')
      : t('已隔离当前错误，你可以重试或切换到其他页面。')

    return (
      <div className={isRoot ? 'err-boundary err-boundary-root' : 'err-boundary'} role="alert">
        <div className="card err-boundary-card">
          <div className="err-boundary-head">
            <AlertTriangle size={18} />
            <strong>{title}</strong>
          </div>
          <p className="err-boundary-desc">{detail}</p>
          {this.state.error?.message ? (
            <pre className="err-boundary-msg mono">{this.state.error.message}</pre>
          ) : null}
          <div className="err-boundary-actions">
            {isChunk ? (
              <Button size="sm" variant="primary" onClick={this.handleReload}>
                <RefreshCw size={13} /> {t('安全刷新')}
              </Button>
            ) : (
              <>
                <Button size="sm" variant="primary" onClick={this.handleRetry}>
                  <RotateCcw size={13} /> {t('重试')}
                </Button>
                <Button size="sm" variant="ghost" onClick={this.handleReload}>
                  <RefreshCw size={13} /> {t('刷新页面')}
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    )
  }
}
