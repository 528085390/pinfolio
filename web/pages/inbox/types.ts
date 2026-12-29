export type Item = {
  id: number
  version: number
  title: string
  content: string
  tags: string[]
  priority: string
  sourceType: string
  sourceUrl: string | null
  capturedAt: string
  createdByKind: string
  createdByName: string
  createdById: string
  status: string
  targetKind: string | null
  targetId: number | null
  originItemId: number | null
}

export type Page = { items: Item[]; nextCursor: string | null }
export type Receipt = { id: number; version: number; deduplicated?: boolean; noteId?: number; taskId?: number }
export type Attempt = { path: string; method: string; body: string; key: string }

export type InboxAttachment = {
  id: number
  itemId: number
  attachmentId: number
  role: 'source' | 'image' | 'document'
  state: 'staging' | 'committed' | 'removed'
  name: string
  mime: string
  kind: string
  bytes: number
  sha256: string | null
  url: string
  extractStatus: 'none' | 'succeeded' | 'needs_review' | 'unsupported' | 'failed'
  extractedPreview: string | null
  createdAt: string
  committedAt: string | null
}

export type EnrichmentStatus =
  | 'not_requested'
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'stale'

export type EnrichmentResult = {
  sourceUrl: string | null
  capturedAt: string
  extractedAt: string
  excerpts: Array<{ text: string; source: string; page?: number }>
  suggestedTitle: string | null
  suggestedSummary: string | null
  suggestedTags: string[]
  candidateProjectIds: number[]
  candidateProjectNames: string[]
  suggestedAction: 'note' | 'task' | 'dismiss'
  reason: string
  confidence: 'low' | 'medium' | 'high'
  needsReview: boolean
  warnings: string[]
}

export type InboxEnrichment = {
  id: number
  itemId: number
  inputVersion: number
  contentHash: string
  mode: 'rules' | 'external' | 'llm'
  providerFingerprint: string
  status: EnrichmentStatus
  version: number
  attempts: number
  result: EnrichmentResult | null
  applied: Array<{
    appliedAt: string
    selectedFields: string[]
    itemVersionBefore: number
    itemVersionAfter: number
  }>
  errorCode: string | null
  batchId: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  updatedAt: string
}

export type DuplicateCandidate = {
  id: number
  title: string
  status: string
  reasons: Array<'fingerprint' | 'attachment_sha256' | 'similar_text'>
  similarity: number
}

export const INBOX_ACCEPT =
  '.png,.jpg,.jpeg,.webp,.txt,.md,.markdown,.pdf,image/png,image/jpeg,image/webp,text/plain,text/markdown,application/pdf'
export const INBOX_MAX_BYTES = 25 * 1024 * 1024
export const INBOX_BATCH_LIMIT = 24
