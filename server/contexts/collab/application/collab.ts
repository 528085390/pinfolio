import {
  parseCreateProposal,
  parsePageFilter,
  parseProposalDecision,
  positiveId,
  type CollabStore,
  type Row,
} from '../domain/collab.js'

export class Collab {
  constructor(private store: CollabStore) {}

  overview() {
    return this.store.overview()
  }

  activities(input: Row) {
    return this.store.activities(parsePageFilter(input))
  }

  audit(input: Row) {
    return this.store.audit(parsePageFilter(input))
  }

  listProposals(input: Row) {
    return this.store.listProposals(parsePageFilter(input))
  }

  createProposal(input: Row, actor: { agentId?: number; requestId: string }) {
    return this.store.createProposal(parseCreateProposal(input), actor)
  }

  acknowledgeProposal(id: string, input: Row) {
    const { version } = parseProposalDecision(input)
    return this.store.decideProposal(positiveId(id), version, 'acknowledged')
  }

  dismissProposal(id: string, input: Row) {
    const { version } = parseProposalDecision(input)
    return this.store.decideProposal(positiveId(id), version, 'dismissed')
  }
}
