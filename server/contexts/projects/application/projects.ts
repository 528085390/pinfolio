import { ValidationError } from '../../../shared/domain/errors.js'
import {
  cleanText,
  normalizeLinkKind,
  normalizeResourceId,
  parseAddLink,
  parseCandidates,
  parseCreateProject,
  parseProjectListFilter,
  parseUpdateProject,
  parseVersionInput,
  positiveId,
  type ProjectStore,
  type Row,
} from '../domain/project.js'

export class Projects {
  constructor(private store: ProjectStore) {}

  list(input: Row, agentId?: number) {
    return this.store.list(parseProjectListFilter(input, agentId))
  }

  get(id: string, input: Row = {}, agentId?: number) {
    const q = input.q === undefined ? '' : cleanText(input.q, 200)
    return this.store.get(positiveId(id), { agentId, q })
  }

  create(input: Row) {
    const data = parseCreateProject(input)
    return this.store.create(data)
  }

  update(id: string, input: Row) {
    const { version, patch } = parseUpdateProject(input)
    return this.store.update(positiveId(id), version, patch)
  }

  archive(id: string, input: Row) {
    return this.store.setArchived(positiveId(id), parseVersionInput(input), true)
  }

  restore(id: string, input: Row) {
    return this.store.setArchived(positiveId(id), parseVersionInput(input), false)
  }

  addLink(id: string, input: Row) {
    const { kind, resourceId } = parseAddLink(input)
    return this.store.addLink(positiveId(id), kind, resourceId)
  }

  removeLink(id: string, linkId?: string, query: Row = {}) {
    const projectId = positiveId(id)
    if (linkId !== undefined) {
      return this.store.removeLink(projectId, { linkId: positiveId(linkId) })
    }
    if (!query.kind || !query.resourceId) throw new ValidationError('Specify linkId or kind and resourceId')
    const kind = normalizeLinkKind(query.kind)
    const resourceId = normalizeResourceId(kind, query.resourceId)
    return this.store.removeLink(projectId, { kind, resourceId })
  }

  candidates(id: string, query: Row) {
    return this.store.candidates(positiveId(id), parseCandidates(query))
  }

  suggest(id: string, query: Row = {}) {
    const tag = query.tag === undefined ? undefined : cleanText(query.tag, 80)
    return this.store.suggest(positiveId(id), tag || undefined)
  }
}
