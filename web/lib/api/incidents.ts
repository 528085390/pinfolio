import type { IncidentDetail, IncidentFilter, IncidentPage } from '../../../shared/incidents'
import { request } from './http'

export const incidentsApi = {
  list(state: IncidentFilter, monitorId?: number, cursor?: number) {
    const params = new URLSearchParams({ state })
    if (monitorId) params.set('monitorId', String(monitorId))
    if (cursor) params.set('cursor', String(cursor))
    return request<IncidentPage>('/incidents?' + params)
  },
  detail: (id: number) => request<IncidentDetail>('/incidents/' + id),
  confirm: (id: number, content: string) => request<{ noteId: number }>('/incidents/' + id + '/note',
    { method: 'POST', body: JSON.stringify({ content }) }),
}
