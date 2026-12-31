import { deliveryStages, workErrorCode, workId, workLabel, workStates, type WorkObservation, type WorkTrace } from '../../../../shared/kettu.js'
import { ValidationError } from '../../../shared/domain/errors.js'

// 两库复用 progress_summary，前缀只供服务端编码。普通进度和旧记录保留原义。
export const workPrefix = '@kettu/1 '

function invalid(): never {
  throw new ValidationError('Invalid Kettu work observation')
}

const isIsoUtc = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).toISOString() === value
}

export function observation(input: unknown): WorkObservation {
  if (!input || typeof input !== 'object') invalid()
  const raw = input as Record<string, unknown>
  const {
    status, sessionId, botId, host,
    botName = '', handle = '', hostLabel = '', project,
    deliveryStage, deliveryError,
  } = input as WorkObservation
  const allowedKeys = new Set([
    'status', 'sessionId', 'botId', 'botName', 'handle', 'host', 'hostLabel', 'project',
    'deliveryStage', 'deliveryError',
  ])
  if (Object.keys(raw).some(key => !allowedKeys.has(key)) || !workStates.includes(status) ||
      !workId(botId) || host !== 'local' || (sessionId !== null && !workId(sessionId)) ||
      !project || ![botName, handle, hostLabel, project].every(workLabel)) invalid()
  const hasStage = deliveryStage !== undefined && deliveryStage !== null
  const hasError = deliveryError !== undefined && deliveryError !== null
  if (hasStage !== hasError) invalid()
  if (hasStage) {
    if ((status !== 'delivered' && status !== 'completed') ||
        !deliveryStages.includes(deliveryStage!) ||
        !workErrorCode(deliveryError)) invalid()
  }
  const result: WorkObservation = { status, sessionId, botId, botName, handle, host, hostLabel, project }
  if (hasStage) {
    result.deliveryStage = deliveryStage
    result.deliveryError = deliveryError
  }
  return result
}

export function decodeTrace(progress: string): WorkTrace | null {
  if (!progress.startsWith(workPrefix)) return null
  try {
    const { firstSeen, deliveryFailedAt, ...fields } = JSON.parse(progress.slice(workPrefix.length))
    const current = observation(fields)
    if (!firstSeen?.accepted || !firstSeen[current.status]) return null
    for (const [key, time] of Object.entries(firstSeen)) {
      if (!workStates.some(state => state === key) || !isIsoUtc(time)) return null
    }
    if (deliveryFailedAt !== undefined && deliveryFailedAt !== null) {
      if (!current.deliveryError || !isIsoUtc(deliveryFailedAt)) return null
    }
    return {
      ...current,
      firstSeen,
      ...(current.deliveryError && deliveryFailedAt ? { deliveryFailedAt } : {}),
    }
  } catch { return null }
}

export function nextProgress(attempt: Record<string, unknown>, progress: string | undefined,
  requestId: string | null, current: WorkObservation | undefined, now: string): string {
  const stored = String(attempt.progress_summary ?? '')
  const previous = decodeTrace(stored)
  if (!current) {
    if (previous && (requestId !== attempt.external_run_id || progress !== undefined)) invalid()
    return progress ?? stored
  }
  const validated = observation(current)
  if (!workId(requestId) || (attempt.external_run_id && requestId !== attempt.external_run_id)) invalid()
  if (previous) {
    if (validated.botId !== previous.botId || validated.project !== previous.project ||
        (previous.sessionId && previous.sessionId !== validated.sessionId)) invalid()
  } else if (validated.status !== 'accepted') invalid()
  const firstSeen = { ...previous?.firstSeen }
  firstSeen[validated.status] ??= now
  const deliveryFailedAt = validated.deliveryStage && validated.deliveryError
    ? (previous?.deliveryStage === validated.deliveryStage && previous?.deliveryError === validated.deliveryError && previous.deliveryFailedAt
        ? previous.deliveryFailedAt
        : now)
    : undefined
  const encoded = workPrefix + JSON.stringify({
    ...validated,
    firstSeen,
    ...(deliveryFailedAt ? { deliveryFailedAt } : {}),
  })
  if (encoded.length > 2000) invalid()
  return encoded
}
