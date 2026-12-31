import { workId, workLabel, workStates, type WorkObservation, type WorkTrace } from '../../../../shared/kettu.js'
import { ValidationError } from '../../../shared/domain/errors.js'

// 两库复用 progress_summary，前缀只供服务端编码。普通进度和旧记录保留原义。
export const workPrefix = '@kettu/1 '

function invalid(): never {
  throw new ValidationError('Invalid Kettu work observation')
}

export function observation(input: unknown): WorkObservation {
  if (!input || typeof input !== 'object') invalid()
  const { status, sessionId, botId, host, botName = '', handle = '', hostLabel = '', project } = input as WorkObservation
  const result = { status, sessionId, botId, botName, handle, host, hostLabel, project }
  if (Object.keys(input).some(key => !Object.hasOwn(result, key)) || !workStates.includes(status) ||
      !workId(botId) || host !== 'local' || (sessionId !== null && !workId(sessionId)) ||
      !project || ![botName, handle, hostLabel, project].every(workLabel)) invalid()
  return result
}

export function decodeTrace(progress: string): WorkTrace | null {
  if (!progress.startsWith(workPrefix)) return null
  try {
    const { firstSeen, ...fields } = JSON.parse(progress.slice(workPrefix.length))
    const current = observation(fields)
    if (!firstSeen?.accepted || !firstSeen[current.status]) return null
    for (const [key, time] of Object.entries(firstSeen)) {
      if (!workStates.some(state => state === key) || typeof time !== 'string' ||
          new Date(time).toISOString() !== time) return null
    }
    return { ...current, firstSeen }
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
  if (!workId(requestId) || (attempt.external_run_id && requestId !== attempt.external_run_id)) invalid()
  if (previous) {
    if (current.botId !== previous.botId || current.project !== previous.project ||
        (previous.sessionId && previous.sessionId !== current.sessionId)) invalid()
  } else if (current.status !== 'accepted') invalid()
  const firstSeen = { ...previous?.firstSeen }
  firstSeen[current.status] ??= now
  const encoded = workPrefix + JSON.stringify({ ...current, firstSeen })
  if (encoded.length > 2000) invalid()
  return encoded
}
