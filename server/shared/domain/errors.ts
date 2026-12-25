/**
 * 统一领域错误体系（纯领域层，零 HTTP / SQLite / FS 依赖）。
 *
 * 路由层或 app.onError 通过 server/shared/interfaces/http-error.ts 将 DomainError
 * 映射为对应的 HTTP 状态码与 JSON 响应体。
 */
export class DomainError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: Record<string, unknown>
  readonly headers?: Record<string, string>
  /** 是否在 JSON 响应体中携带 `code` 字段（兼容 services 既有契约） */
  readonly includeCode: boolean

  constructor(
    message: string,
    opts: {
      code?: string
      status?: number
      details?: Record<string, unknown>
      headers?: Record<string, string>
      includeCode?: boolean
      cause?: unknown
    } = {},
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined)
    this.name = new.target.name
    this.code = opts.code ?? 'domain_error'
    this.status = opts.status ?? 400
    this.details = opts.details
    this.headers = opts.headers
    this.includeCode = opts.includeCode ?? false
  }
}

export class ValidationError extends DomainError {
  constructor(
    message: string,
    opts: { code?: string; details?: Record<string, unknown>; includeCode?: boolean } = {},
  ) {
    super(message, { code: opts.code ?? 'invalid', status: 400, details: opts.details, includeCode: opts.includeCode })
  }
}

export class UnauthorizedError extends DomainError {
  constructor(message = 'unauthorized', opts: { code?: string; includeCode?: boolean } = {}) {
    super(message, { code: opts.code ?? 'unauthorized', status: 401, includeCode: opts.includeCode })
  }
}

export class ForbiddenError extends DomainError {
  constructor(message = 'forbidden', opts: { code?: string; includeCode?: boolean } = {}) {
    super(message, { code: opts.code ?? 'forbidden', status: 403, includeCode: opts.includeCode })
  }
}

export class NotFoundError extends DomainError {
  constructor(message: string, opts: { code?: string; includeCode?: boolean } = {}) {
    super(message, { code: opts.code ?? 'not_found', status: 404, includeCode: opts.includeCode })
  }
}

export class RequestTimeoutError extends DomainError {
  constructor(message: string, opts: { code?: string; includeCode?: boolean } = {}) {
    super(message, { code: opts.code ?? 'timeout', status: 408, includeCode: opts.includeCode })
  }
}

export class ConflictError extends DomainError {
  constructor(message: string, opts: { code?: string; details?: Record<string, unknown>; includeCode?: boolean } = {}) {
    super(message, { code: opts.code ?? 'conflict', status: 409, details: opts.details, includeCode: opts.includeCode })
  }
}

export class PayloadTooLargeError extends DomainError {
  constructor(message: string, opts: { code?: string; includeCode?: boolean } = {}) {
    super(message, { code: opts.code ?? 'payload_too_large', status: 413, includeCode: opts.includeCode })
  }
}

export class UnsupportedMediaTypeError extends DomainError {
  constructor(message = 'unsupported media type', opts: { code?: string; includeCode?: boolean } = {}) {
    super(message, { code: opts.code ?? 'unsupported_media_type', status: 415, includeCode: opts.includeCode })
  }
}

export class TooManyRequestsError extends DomainError {
  constructor(
    message: string,
    opts: { retryAfterSeconds?: number; code?: string; includeCode?: boolean } = {},
  ) {
    const headers = opts.retryAfterSeconds !== undefined
      ? { 'Retry-After': String(Math.max(1, Math.ceil(opts.retryAfterSeconds))) }
      : undefined
    super(message, { code: opts.code ?? 'rate_limited', status: 429, headers, includeCode: opts.includeCode })
  }
}

export class InsufficientStorageError extends DomainError {
  constructor(
    message: string,
    opts: { code?: string; details?: Record<string, unknown>; includeCode?: boolean } = {},
  ) {
    super(message, { code: opts.code ?? 'insufficient_storage', status: 507, details: opts.details, includeCode: opts.includeCode })
  }
}

export function isDomainError(err: unknown): err is DomainError {
  return err instanceof DomainError
}
