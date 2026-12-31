export type TargetProject = {
  id: number
  name: string
  archived: boolean
}

export type ProjectOption = {
  id: number
  name: string
  description?: string
  archived: boolean
  version: number
  missing?: boolean
}

export type CandidateProject = {
  id: number
  name: string
}

export type TargetTask = {
  id: number
  status: string
  assigneeKind: 'owner' | 'agent'
  assigneeId: string
  assigneeName: string
  queueEnabled: boolean
  queueState: string
  dueDate: string | null
  dueAt: string | null
}

export type NoteScope = 'normal' | 'project_only'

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
  targetProjects?: TargetProject[]
  targetScope?: NoteScope
  targetTask?: TargetTask
}

export type Page = { items: Item[]; nextCursor: string | null }
export type Receipt = {
  id: number
  version: number
  deduplicated?: boolean
  noteId?: number
  taskId?: number
  projectIds?: number[]
  scope?: NoteScope
  assigneeKind?: 'owner' | 'agent'
  assigneeId?: string
  assigneeName?: string
  queueEnabled?: boolean
  queueState?: string
}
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

export type InboxUploadIntentState = 'pending' | 'completed' | 'failed' | 'cancelled'

export type InboxUploadIntent = {
  id: number
  itemId: number
  key: string
  fileName: string
  expectedBytes: number
  mime: string
  state: InboxUploadIntentState
  attachmentId: number | null
  errorCode: string | null
  createdAt: string
  updatedAt: string
  finishedAt: string | null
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

export type LinkedTask = {
  id: number
  title: string
  status: string
  priority: string
  assigneeKind: string
  assigneeName: string
  sourceKind: string
  sourceId: number
  createdAt: string
  updatedAt: string
}

export type LinkedTasksPage = {
  items: LinkedTask[]
  total: number
  nextCursor: string | null
  defaultTaskId: number | null
}

export function defaultFollowUpKey(itemId: number, noteId: number): string {
  return `inbox-${itemId}-note-${noteId}-followup`
}

export const INBOX_ACCEPT =
  '.png,.jpg,.jpeg,.webp,.txt,.md,.markdown,.pdf,image/png,image/jpeg,image/webp,text/plain,text/markdown,application/pdf'
export const INBOX_MAX_BYTES = 25 * 1024 * 1024
export const INBOX_BATCH_LIMIT = 24
