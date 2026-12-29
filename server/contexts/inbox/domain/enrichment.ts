import { createHash } from 'node:crypto'
import { ConflictError, ValidationError } from '../../../shared/domain/errors.js'
import { id, type Input } from './inbox.js'

export type InboxAttachmentRole = 'source' | 'image' | 'document'
export type InboxAttachmentState = 'staging' | 'committed' | 'removed'
export type InboxUploadIntentState = 'pending' | 'completed' | 'failed' | 'cancelled'
export type ExtractStatus = 'none' | 'succeeded' | 'needs_review' | 'unsupported' | 'failed'

export type InboxUploadIntentView = {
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

export type LinkedTaskView = {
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
  items: LinkedTaskView[]
  total: number
  nextCursor: string | null
  defaultTaskId: number | null
}

export function defaultFollowUpKey(itemId: number, noteId: number): string {
  return `inbox-${itemId}-note-${noteId}-followup`
}

export type InboxAttachmentView = {
  id: number
  itemId: number
  attachmentId: number
  role: InboxAttachmentRole
  state: InboxAttachmentState
  name: string
  mime: string
  kind: string
  bytes: number
  sha256: string | null
  url: string
  extractStatus: ExtractStatus
  extractedPreview: string | null
  createdAt: string
  committedAt: string | null
}

export type EnrichmentMode = 'rules' | 'external' | 'llm'
export type EnrichmentStatus = 'not_requested' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'stale'
export type SuggestedAction = 'note' | 'task' | 'dismiss'
export type EnrichmentConfidence = 'low' | 'medium' | 'high'
export type ApplyField = 'title' | 'summary' | 'tags' | 'priority' | 'action' | 'reason'

export type EnrichmentExcerpt = {
  text: string
  source: string
  page?: number
}

export type EnrichmentResult = {
  sourceUrl: string | null
  capturedAt: string
  extractedAt: string
  excerpts: EnrichmentExcerpt[]
  suggestedTitle: string | null
  suggestedSummary: string | null
  suggestedTags: string[]
  candidateProjectIds: number[]
  candidateProjectNames: string[]
  suggestedAction: SuggestedAction
  reason: string
  confidence: EnrichmentConfidence
  needsReview: boolean
  warnings: string[]
}

export type AppliedRecord = {
  appliedAt: string
  selectedFields: ApplyField[]
  editedValues: Partial<Record<ApplyField, unknown>>
  rejectedFields: ApplyField[]
  itemVersionBefore: number
  itemVersionAfter: number
}

export type InboxEnrichmentView = {
  id: number
  itemId: number
  inputVersion: number
  contentHash: string
  mode: EnrichmentMode
  providerFingerprint: string
  status: EnrichmentStatus
  version: number
  attempts: number
  result: EnrichmentResult | null
  applied: AppliedRecord[]
  errorCode: string | null
  batchId: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  updatedAt: string
}

export const ENRICHMENT_MODES: readonly EnrichmentMode[] = ['rules', 'external', 'llm']
export const ENRICHMENT_STATUSES: readonly EnrichmentStatus[] = [
  'not_requested', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'stale',
]
export const SUGGESTED_ACTIONS: readonly SuggestedAction[] = ['note', 'task', 'dismiss']
export const APPLY_FIELDS: readonly ApplyField[] = ['title', 'summary', 'tags', 'priority', 'action', 'reason']
export const MAX_BATCH_ENRICHMENT = 24
export const ENRICHMENT_HISTORY_LIMIT = 10
export const MAX_EXCERPTS = 5
export const MAX_EXCERPT_LEN = 500
export const MAX_SUMMARY_LEN = 1000
export const MAX_SUGGESTED_TITLE_LEN = 200
export const MAX_SUGGESTED_TAGS = 10
export const MAX_CANDIDATE_PROJECTS = 5
export const MAX_REASON_LEN = 500
export const MAX_WARNINGS = 8
export const MAX_EXTRACTED_TEXT = 8000
export const MAX_PDF_SCAN_BYTES = 4 * 1024 * 1024
export const MAX_PDF_PAGES = 20
export const MAX_INBOX_ATTACHMENT_BYTES = 25 * 1024 * 1024
export const MAX_UPLOAD_INTENTS_PER_REQUEST = 20
export const STALE_UPLOAD_INTENT_TTL_MS = 30 * 60 * 1000

export function validateIntentKey(raw: unknown): string {
  if (typeof raw !== 'string') badInput('Invalid upload intent key')
  const key = raw.trim()
  if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) badInput('Invalid upload intent key')
  return key
}

export function validateRegisterUploadIntents(raw: Input): Array<{
  key: string
  name: string
  bytes: number
  mime: string
}> {
  const list = raw.intents !== undefined ? raw.intents : [raw]
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_UPLOAD_INTENTS_PER_REQUEST) {
    badInput('Invalid upload intents list')
  }
  const seen = new Set<string>()
  return list.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) badInput('Invalid upload intent entry')
    const obj = entry as Input
    const allowed = ['key', 'name', 'bytes', 'mime']
    if (Object.keys(obj).some(k => !allowed.includes(k))) badInput('Unexpected upload intent field')
    const key = validateIntentKey(obj.key)
    if (seen.has(key)) badInput('Duplicate upload intent key')
    seen.add(key)
    const name = cleanStr(obj.name ?? '', 255).trim()
    const bytes = obj.bytes === undefined ? 0 : Number(obj.bytes)
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_INBOX_ATTACHMENT_BYTES) {
      badInput('Invalid upload intent bytes')
    }
    const mime = cleanStr(obj.mime ?? '', 128).trim().toLowerCase()
    return { key, name, bytes, mime }
  })
}

export const INBOX_ALLOWED_BINARY_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
])

export const INBOX_ALLOWED_TEXT_MIMES = new Set([
  'text/plain',
  'text/markdown',
])

export const INBOX_ALLOWED_TEXT_EXTS = new Set(['txt', 'md', 'markdown'])

export function badInput(message = 'Invalid enrichment input'): never {
  throw new ValidationError(message)
}

export function enrichmentConflict(message = 'Enrichment conflict. Refresh before continuing.'): never {
  throw new ConflictError(message)
}

function cleanStr(value: unknown, max: number, allowEmpty = true): string {
  if (typeof value !== 'string' || value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) {
    badInput('Invalid string field')
  }
  if (!allowEmpty && !value.trim()) badInput('Empty string field')
  if (value.length > max) badInput('String field exceeds limit')
  return value
}

export function cleanTagList(value: unknown, maxCount = MAX_SUGGESTED_TAGS): string[] {
  if (!Array.isArray(value) || value.length > maxCount) badInput('Invalid tag list')
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    const tag = cleanStr(raw, 64, false).trim().replace(/^#/, '')
    if (!/^[\p{L}\p{N}_/-]+$/u.test(tag)) badInput('Invalid tag name')
    const key = tag.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(tag)
    }
  }
  return out
}

export function classifyInboxAttachment(info: {
  sniffedMime: string | null
  declaredMime?: string | null
  name?: string | null
}): { allowed: boolean; role: InboxAttachmentRole; normalizedMime: string; kind: 'image' | 'file' } {
  const sniffed = (info.sniffedMime ?? '').toLowerCase()
  const declared = (info.declaredMime ?? '').split(';')[0].trim().toLowerCase()
  const ext = ((info.name ?? '').split('.').pop() ?? '').toLowerCase()

  if (INBOX_ALLOWED_BINARY_MIMES.has(sniffed)) {
    if (sniffed.startsWith('image/')) {
      return { allowed: true, role: 'image', normalizedMime: sniffed, kind: 'image' }
    }
    return { allowed: true, role: 'document', normalizedMime: sniffed, kind: 'file' }
  }

  // Reject any disguised binary (ZIP/EXE/GIF/SVG/HTML/etc.) when sniffing matched another type.
  if (sniffed && sniffed !== 'application/octet-stream') {
    return { allowed: false, role: 'source', normalizedMime: sniffed, kind: 'file' }
  }

  if (INBOX_ALLOWED_TEXT_EXTS.has(ext) || INBOX_ALLOWED_TEXT_MIMES.has(declared)) {
    // Reject obvious web executable extensions even if declared as text/plain.
    if (['html', 'htm', 'svg', 'xml', 'js', 'mjs', 'cjs', 'ps1', 'sh', 'bat', 'cmd', 'exe'].includes(ext)) {
      return { allowed: false, role: 'source', normalizedMime: declared || 'application/octet-stream', kind: 'file' }
    }
    const mime = ext === 'md' || ext === 'markdown' || declared === 'text/markdown' ? 'text/markdown' : 'text/plain'
    return { allowed: true, role: 'document', normalizedMime: mime, kind: 'file' }
  }

  return { allowed: false, role: 'source', normalizedMime: declared || sniffed || 'application/octet-stream', kind: 'file' }
}

export function extractPlainTextBounded(data: Uint8Array, maxChars = MAX_EXTRACTED_TEXT): { status: ExtractStatus; text: string } {
  if (!data.byteLength) return { status: 'none', text: '' }
  const slice = data.byteLength > 512 * 1024 ? data.subarray(0, 512 * 1024) : data
  // Reject binary payloads containing NUL bytes.
  let nulCount = 0
  for (let i = 0; i < Math.min(slice.length, 4096); i++) {
    if (slice[i] === 0) nulCount++
  }
  if (nulCount > 0) return { status: 'unsupported', text: '' }
  let decoded = ''
  try {
    decoded = new TextDecoder('utf-8', { fatal: false }).decode(slice)
  } catch {
    return { status: 'failed', text: '' }
  }
  const cleaned = decoded
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim()
  if (!cleaned) return { status: 'none', text: '' }
  return { status: 'succeeded', text: cleaned.slice(0, maxChars) }
}

/**
 * Pure, bounded PDF literal-string extractor (zero shell/exec/script/macro).
 * Only extracts readable ASCII/Latin literal strings inside Tj/TJ operators within fixed CPU/byte bounds.
 * Compressed/scanned PDFs return needs_review so the user knows to review manually.
 */
export function extractPdfTextBounded(data: Uint8Array, maxChars = MAX_EXTRACTED_TEXT, maxPages = MAX_PDF_PAGES): { status: ExtractStatus; text: string; pages: number } {
  if (!data.byteLength) return { status: 'none', text: '', pages: 0 }
  const scan = data.byteLength > MAX_PDF_SCAN_BYTES ? data.subarray(0, MAX_PDF_SCAN_BYTES) : data
  const latin = new TextDecoder('latin1').decode(scan)
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g)
  const pages = Math.min(pageMatches ? pageMatches.length : 1, maxPages)

  const parts: string[] = []
  let totalLen = 0
  const maxIterations = 2500
  let iterations = 0
  const tokenRe = /\(((?:\\.|[^\\()])*)\)\s*Tj|\[((?:\\.|[^\]])*)\]\s*TJ/g
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(latin)) && totalLen < maxChars && ++iterations <= maxIterations) {
    const raw = m[1] ?? ''
    const arrRaw = m[2] ?? ''
    let piece = ''
    if (raw) {
      piece = decodePdfLiteral(raw)
    } else if (arrRaw) {
      const innerRe = /\(((?:\\.|[^\\()])*)\)/g
      let im: RegExpExecArray | null
      while ((im = innerRe.exec(arrRaw)) && piece.length < 400) {
        piece += decodePdfLiteral(im[1])
      }
    }
    const clean = piece.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').replace(/\s+/g, ' ').trim()
    if (clean.length >= 2 && /[A-Za-z0-9\u4e00-\u9fff]/.test(clean)) {
      parts.push(clean)
      totalLen += clean.length + 1
    }
  }
  const text = parts.join('\n').trim().slice(0, maxChars)
  if (!text) return { status: 'needs_review', text: '', pages }
  return { status: 'succeeded', text, pages }
}

function decodePdfLiteral(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\([()\\])/g, '$1')
    .replace(/\\([0-7]{1,3})/g, (_all, oct: string) => {
      const code = parseInt(oct, 8)
      return code >= 32 && code <= 126 ? String.fromCharCode(code) : ' '
    })
}

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+|previous\s+|prior\s+)+instructions/i,
  /disregard\s+(?:all\s+|previous\s+|prior\s+)+instructions/i,
  /\bsystem\s+prompt\b/i,
  /\bdeveloper\s+message\b/i,
  /忽略(?:之前|以上|所有)(?:的)?(?:指令|提示|规则)/,
  /执行(?:以下命令|脚本|删除|外发)/,
  /<\s*script\b/i,
  /\bjavascript\s*:/i,
  /\bonerror\s*=/i,
]

export function detectUntrustedInstructions(text: string): boolean {
  if (!text) return false
  return INJECTION_PATTERNS.some(re => re.test(text))
}

export function stripHtmlToText(html: string, maxChars = MAX_EXTRACTED_TEXT): string {
  const withoutScripts = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
  return withoutScripts
    .replace(/<\/(?:p|div|li|h[1-6]|tr|br|article|section)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars)
}

export function contentHashForEnrichment(
  item: { title: string; content: string; sourceUrl: string | null; tags: string[]; priority: string },
  attachments: Array<{ attachmentId: number; sha256: string | null; state: string }>,
): string {
  const activeAtts = attachments
    .filter(a => a.state !== 'removed')
    .map(a => `${a.attachmentId}:${a.sha256 ?? ''}`)
    .sort()
  const payload = JSON.stringify({
    title: item.title,
    content: item.content,
    sourceUrl: item.sourceUrl,
    tags: [...item.tags].sort(),
    priority: item.priority,
    attachments: activeAtts,
  })
  return createHash('sha256').update(payload).digest('hex')
}

export function isAllowedCitationUrl(raw: string | null, itemSourceUrl: string | null): boolean {
  if (raw === null) return true
  if (typeof raw !== 'string' || !raw.length || raw.length > 4096) return false
  if (itemSourceUrl && raw === itemSourceUrl) return true
  if (!/^https?:\/\//i.test(raw) || /[\s\\\x00-\x1f\x7f]/.test(raw)) return false
  let parsed: URL
  try { parsed = new URL(raw) } catch { return false }
  if (parsed.username || parsed.password) return false
  // For non-matching citations, reject localhost/private literals to prevent SSRF bait links.
  if (itemSourceUrl) return false
  return isPublicHttpHostSyntax(parsed.hostname)
}

export function isPublicHttpHostSyntax(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!h) return false
  if (h === 'localhost' || /(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa|lan)$/.test(h)) return false
  if (/^(?:127\.|10\.|0\.|169\.254\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h)) return false
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(h)) return false
  if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:') || h.startsWith('::ffff:')) return false
  return true
}

export function validateEnrichmentResult(
  raw: unknown,
  ctx: {
    sourceUrl: string | null
    capturedAt: string
    knownProjectIds?: Set<number>
    allowedSourceLabels?: Set<string>
  },
): EnrichmentResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    badInput('Enrichment result must be an object')
  }
  const obj = raw as Input
  const allowedKeys = new Set([
    'sourceUrl', 'capturedAt', 'extractedAt', 'excerpts',
    'suggestedTitle', 'suggestedSummary', 'suggestedTags',
    'candidateProjectIds', 'candidateProjectNames',
    'suggestedAction', 'reason', 'confidence', 'needsReview', 'warnings',
  ])
  for (const k of Object.keys(obj)) {
    if (!allowedKeys.has(k)) badInput('Unexpected enrichment result field')
  }

  const sourceUrl = obj.sourceUrl === null || obj.sourceUrl === undefined
    ? ctx.sourceUrl
    : cleanStr(obj.sourceUrl, 4096)
  if (!isAllowedCitationUrl(sourceUrl, ctx.sourceUrl)) {
    badInput('Invalid sourceUrl citation')
  }

  const capturedAt = obj.capturedAt === undefined ? ctx.capturedAt : cleanStr(obj.capturedAt, 64, false)
  const extractedAt = obj.extractedAt === undefined ? new Date().toISOString() : cleanStr(obj.extractedAt, 64, false)
  if (!Number.isFinite(Date.parse(capturedAt)) || !Number.isFinite(Date.parse(extractedAt))) {
    badInput('Invalid timestamp in enrichment result')
  }

  if (!Array.isArray(obj.excerpts) || obj.excerpts.length > MAX_EXCERPTS) {
    badInput('Invalid excerpts array')
  }
  const excerpts: EnrichmentExcerpt[] = obj.excerpts.map(ex => {
    if (!ex || typeof ex !== 'object' || Array.isArray(ex)) badInput('Invalid excerpt entry')
    const eo = ex as Input
    const keys = Object.keys(eo)
    if (keys.some(k => k !== 'text' && k !== 'source' && k !== 'page')) badInput('Unexpected excerpt field')
    const text = cleanStr(eo.text, MAX_EXCERPT_LEN, false).trim()
    const source = cleanStr(eo.source, 200, false).trim()
    if (ctx.allowedSourceLabels && !ctx.allowedSourceLabels.has(source)) {
      badInput('Invalid excerpt source citation')
    }
    const page = eo.page === undefined ? undefined : id(eo.page)
    if (page !== undefined && page > 10000) badInput('Invalid excerpt page')
    return page === undefined ? { text, source } : { text, source, page }
  })

  const suggestedTitle = obj.suggestedTitle === null || obj.suggestedTitle === undefined
    ? null
    : cleanStr(obj.suggestedTitle, MAX_SUGGESTED_TITLE_LEN).trim() || null
  const suggestedSummary = obj.suggestedSummary === null || obj.suggestedSummary === undefined
    ? null
    : cleanStr(obj.suggestedSummary, MAX_SUMMARY_LEN).trim() || null
  const suggestedTags = obj.suggestedTags === undefined ? [] : cleanTagList(obj.suggestedTags, MAX_SUGGESTED_TAGS)

  const rawProjIds = obj.candidateProjectIds ?? []
  if (!Array.isArray(rawProjIds) || rawProjIds.length > MAX_CANDIDATE_PROJECTS) {
    badInput('Invalid candidateProjectIds')
  }
  const candidateProjectIds = [...new Set(rawProjIds.map(id))]
  if (ctx.knownProjectIds) {
    for (const pid of candidateProjectIds) {
      if (!ctx.knownProjectIds.has(pid)) badInput('Unknown candidate project reference')
    }
  }

  const rawProjNames = obj.candidateProjectNames ?? []
  if (!Array.isArray(rawProjNames) || rawProjNames.length > MAX_CANDIDATE_PROJECTS) {
    badInput('Invalid candidateProjectNames')
  }
  const candidateProjectNames = rawProjNames.map(n => cleanStr(n, 80, false).trim())

  const suggestedAction = typeof obj.suggestedAction === 'string' && (SUGGESTED_ACTIONS as readonly string[]).includes(obj.suggestedAction)
    ? obj.suggestedAction as SuggestedAction
    : badInput('Invalid suggestedAction')
  const reason = obj.reason === undefined ? '' : cleanStr(obj.reason, MAX_REASON_LEN).trim()
  const confidence = typeof obj.confidence === 'string' && ['low', 'medium', 'high'].includes(obj.confidence)
    ? obj.confidence as EnrichmentConfidence
    : 'low'

  const rawWarnings = obj.warnings ?? []
  if (!Array.isArray(rawWarnings) || rawWarnings.length > MAX_WARNINGS) badInput('Invalid warnings')
  const warnings = [...new Set(rawWarnings.map(w => cleanStr(w, 64, false).trim()))]

  const allText = [suggestedTitle, suggestedSummary, reason, ...excerpts.map(e => e.text)].filter(Boolean).join('\n')
  let needsReview = obj.needsReview === true
  if (detectUntrustedInstructions(allText)) {
    needsReview = true
    if (!warnings.includes('untrusted_instruction_detected') && warnings.length < MAX_WARNINGS) {
      warnings.push('untrusted_instruction_detected')
    }
  }

  return {
    sourceUrl,
    capturedAt,
    extractedAt,
    excerpts,
    suggestedTitle,
    suggestedSummary,
    suggestedTags,
    candidateProjectIds,
    candidateProjectNames,
    suggestedAction,
    reason,
    confidence,
    needsReview,
    warnings,
  }
}

const DOMAIN_TAG_HINTS: Array<[RegExp, string]> = [
  [/(?:^|\.)github\.com$/i, 'dev'],
  [/(?:^|\.)gitlab\.com$/i, 'dev'],
  [/(?:^|\.)arxiv\.org$/i, 'research'],
  [/(?:^|\.)news\.ycombinator\.com$/i, 'reading'],
  [/(?:^|\.)youtube\.com$|(?:^|\.)youtu\.be$|(?:^|\.)bilibili\.com$/i, 'video'],
  [/(?:^|\.)docs?\./i, 'docs'],
]

const TASK_KEYWORD_RE = /\b(?:todo|fixme|deadline|asap|bug|fix|deploy|review|follow[- ]?up|action required)\b|待办|截止|修复|跟进|排查|上线|记得|需要处理/i
const DISMISS_KEYWORD_RE = /\b(?:unsubscribe|newsletter confirmation|no[- ]?reply test|spam)\b|退订|广告|测试邮件/i

export type RuleEnrichmentInput = {
  item: {
    id: number
    title: string
    content: string
    sourceUrl: string | null
    sourceType: string
    tags: string[]
    priority: string
    capturedAt: string
  }
  attachments: Array<{
    name: string
    mime: string
    kind: string
    extractStatus: ExtractStatus
    extractedText: string | null
  }>
  existingTags: string[]
  existingProjects: Array<{ id: number; name: string }>
  now?: string
}

export function buildRuleEnrichment(input: RuleEnrichmentInput): EnrichmentResult {
  const { item, attachments, existingTags, existingProjects } = input
  const now = input.now ?? new Date().toISOString()
  const warnings: string[] = []
  let needsReview = false

  const excerpts: EnrichmentExcerpt[] = []
  const bodyClean = item.content.replace(/\r\n?/g, '\n').trim()
  if (bodyClean && bodyClean !== item.sourceUrl) {
    excerpts.push({ text: bodyClean.slice(0, MAX_EXCERPT_LEN), source: 'content' })
  }
  if (item.sourceUrl) {
    excerpts.push({ text: item.sourceUrl.slice(0, MAX_EXCERPT_LEN), source: 'url' })
  }
  for (const att of attachments) {
    if (excerpts.length >= MAX_EXCERPTS) break
    if (att.kind === 'image') {
      needsReview = true
      if (!warnings.includes('image_ocr_unavailable')) warnings.push('image_ocr_unavailable')
    } else if (att.extractStatus === 'needs_review') {
      needsReview = true
      if (!warnings.includes('attachment_needs_review')) warnings.push('attachment_needs_review')
    } else if (att.extractedText && att.extractedText.trim()) {
      const label = (att.name || 'attachment').slice(0, 200)
      excerpts.push({
        text: att.extractedText.trim().slice(0, MAX_EXCERPT_LEN),
        source: label,
        ...(att.mime === 'application/pdf' ? { page: 1 } : {}),
      })
    }
  }

  const combinedText = [
    item.title,
    bodyClean,
    item.sourceUrl ?? '',
    ...attachments.map(a => a.extractedText ?? ''),
  ].filter(Boolean).join('\n')

  if (detectUntrustedInstructions(combinedText)) {
    needsReview = true
    if (!warnings.includes('untrusted_instruction_detected')) warnings.push('untrusted_instruction_detected')
  }

  // Title suggestion: prefer first meaningful line when title looks like raw host/empty
  let suggestedTitle: string | null = item.title.trim() || null
  if (item.sourceUrl) {
    try {
      const host = new URL(item.sourceUrl).hostname.toLowerCase()
      const firstLine = bodyClean && bodyClean !== item.sourceUrl ? bodyClean.split('\n')[0].trim() : ''
      if (!suggestedTitle || suggestedTitle.toLowerCase() === host) {
        if (firstLine) suggestedTitle = firstLine.slice(0, 120)
        else {
          const attDoc = attachments.find(a => a.extractedText && a.extractedText.trim())
          if (attDoc?.extractedText) suggestedTitle = attDoc.extractedText.trim().split('\n')[0].slice(0, 120)
        }
      }
    } catch { /* ignore invalid URL */ }
  }
  if (!suggestedTitle) {
    const firstAtt = attachments[0]
    suggestedTitle = firstAtt?.name ? firstAtt.name.slice(0, 120) : null
  }
  if (suggestedTitle) suggestedTitle = suggestedTitle.slice(0, MAX_SUGGESTED_TITLE_LEN)

  // Summary: concise local rule summary mentioning domain/date/keywords (never fakes unseen content)
  const summaryParts: string[] = []
  let domain = ''
  if (item.sourceUrl) {
    try { domain = new URL(item.sourceUrl).hostname.toLowerCase() } catch { /* ignore */ }
  }
  if (domain) summaryParts.push(`来源域名：${domain}`)
  const dateMatch = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(combinedText)
  if (dateMatch) summaryParts.push(`提及日期：${dateMatch[1]}`)
  const firstMeaningful = (bodyClean && bodyClean !== item.sourceUrl ? bodyClean : attachments.find(a => a.extractedText)?.extractedText ?? '')
    .split('\n')
    .map(l => l.trim())
    .find(l => l.length > 0 && l !== item.sourceUrl)
  if (firstMeaningful) summaryParts.push(firstMeaningful.slice(0, 220))
  if (attachments.some(a => a.kind === 'image')) summaryParts.push('包含图片附件（未执行 OCR，建议人工复核）')
  const suggestedSummary = summaryParts.join('；').slice(0, MAX_SUMMARY_LEN) || null

  // Tags: match owner's existing tags first, plus conservative domain hints
  const tagCandidates: string[] = []
  const lowerCombined = combinedText.toLowerCase()
  for (const existing of existingTags) {
    const clean = existing.trim()
    if (!clean || clean.length < 2) continue
    if (lowerCombined.includes(clean.toLowerCase())) tagCandidates.push(clean)
    if (tagCandidates.length >= MAX_SUGGESTED_TAGS) break
  }
  if (domain) {
    for (const [re, hint] of DOMAIN_TAG_HINTS) {
      if (re.test(domain) && !tagCandidates.some(t => t.toLowerCase() === hint)) {
        tagCandidates.push(hint)
      }
    }
  }
  const suggestedTags = cleanTagList(
    tagCandidates.filter(t => /^[\p{L}\p{N}_/-]+$/u.test(t)).slice(0, MAX_SUGGESTED_TAGS),
    MAX_SUGGESTED_TAGS,
  )

  // Candidate projects by name match
  const matchedProjects = existingProjects
    .filter(p => p.name.trim().length >= 2 && lowerCombined.includes(p.name.trim().toLowerCase()))
    .slice(0, MAX_CANDIDATE_PROJECTS)

  // Suggested action & editable reason
  let suggestedAction: SuggestedAction = 'note'
  let reason = '规则建议：适合先作为资料保留为便签，保留原始来源。'
  if (TASK_KEYWORD_RE.test(combinedText) || Boolean(dateMatch && /截止|due|deadline/i.test(combinedText))) {
    suggestedAction = 'task'
    reason = '规则建议：文本包含待办/截止/修复关键词，建议转为任务跟进。'
  } else if (DISMISS_KEYWORD_RE.test(combinedText) && !attachments.length) {
    suggestedAction = 'dismiss'
    reason = '规则建议：内容疑似通知/退订或测试消息，可考虑忽略。'
  } else if (domain) {
    reason = `规则建议：来自 ${domain}，可按需归档为便签${suggestedTags.length ? '并标记 #' + suggestedTags.slice(0, 3).join(' #') : ''}。`
  }

  return {
    sourceUrl: item.sourceUrl,
    capturedAt: item.capturedAt,
    extractedAt: now,
    excerpts: excerpts.slice(0, MAX_EXCERPTS),
    suggestedTitle,
    suggestedSummary,
    suggestedTags,
    candidateProjectIds: matchedProjects.map(p => p.id),
    candidateProjectNames: matchedProjects.map(p => p.name.slice(0, 80)),
    suggestedAction,
    reason: reason.slice(0, MAX_REASON_LEN),
    confidence: needsReview ? 'low' : (suggestedTags.length || matchedProjects.length ? 'medium' : 'low'),
    needsReview,
    warnings: warnings.slice(0, MAX_WARNINGS),
  }
}

export function validateApplyInput(raw: Input): {
  version: number
  jobVersion?: number
  selectedFields: ApplyField[]
  editedValues: Partial<Record<ApplyField, unknown>>
} {
  const allowed = ['version', 'jobVersion', 'selectedFields', 'editedValues']
  if (Object.keys(raw).some(k => !allowed.includes(k))) badInput('Unexpected field in apply input')
  const version = id(raw.version)
  const jobVersion = raw.jobVersion === undefined ? undefined : id(raw.jobVersion)
  if (!Array.isArray(raw.selectedFields) || !raw.selectedFields.length || raw.selectedFields.length > APPLY_FIELDS.length) {
    badInput('selectedFields must be a non-empty array')
  }
  const selectedFields = [...new Set(raw.selectedFields.map(f => {
    if (typeof f !== 'string' || !(APPLY_FIELDS as readonly string[]).includes(f)) badInput('Invalid selectedField')
    return f as ApplyField
  }))]
  const editedValuesRaw = raw.editedValues ?? {}
  if (!editedValuesRaw || typeof editedValuesRaw !== 'object' || Array.isArray(editedValuesRaw)) {
    badInput('editedValues must be an object')
  }
  const editedValues: Partial<Record<ApplyField, unknown>> = {}
  for (const [k, v] of Object.entries(editedValuesRaw as Input)) {
    if (!(APPLY_FIELDS as readonly string[]).includes(k)) badInput('Invalid editedValues key')
    if (k === 'title') editedValues.title = cleanStr(v, MAX_SUGGESTED_TITLE_LEN, false).trim()
    else if (k === 'summary') editedValues.summary = cleanStr(v, MAX_SUMMARY_LEN).trim()
    else if (k === 'tags') editedValues.tags = cleanTagList(v, 30)
    else if (k === 'priority') {
      if (typeof v !== 'string' || !['low', 'normal', 'high'].includes(v)) badInput('Invalid priority')
      editedValues.priority = v
    } else if (k === 'action') {
      if (typeof v !== 'string' || !(SUGGESTED_ACTIONS as readonly string[]).includes(v)) badInput('Invalid action')
      editedValues.action = v
    } else if (k === 'reason') {
      editedValues.reason = cleanStr(v, MAX_REASON_LEN).trim()
    }
  }
  return { version, jobVersion, selectedFields, editedValues }
}

export function validateBatchEnrichmentInput(raw: Input): { itemIds: number[]; mode: EnrichmentMode; key?: string } {
  const allowed = ['itemIds', 'mode', 'key']
  if (Object.keys(raw).some(k => !allowed.includes(k))) badInput('Unexpected batch enrichment field')
  if (!Array.isArray(raw.itemIds) || !raw.itemIds.length) badInput('itemIds must be a non-empty array')
  if (raw.itemIds.length > MAX_BATCH_ENRICHMENT) badInput(`Batch size exceeds limit (${MAX_BATCH_ENRICHMENT})`)
  const itemIds = [...new Set(raw.itemIds.map(id))]
  const mode = raw.mode === undefined ? 'rules' : raw.mode
  if (typeof mode !== 'string' || !(ENRICHMENT_MODES as readonly string[]).includes(mode)) badInput('Invalid enrichment mode')
  const key = raw.key === undefined ? undefined : cleanStr(raw.key, 128, false)
  if (key && !/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) badInput('Invalid idempotency key')
  return { itemIds, mode: mode as EnrichmentMode, key }
}

export function tokenizeForSimilarity(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const tokens = new Set<string>()
  for (const word of normalized.split(/\s+/)) {
    if (word.length >= 2) tokens.add(word)
    // Also emit 2-grams for CJK chunks without spaces
    if (/[\u4e00-\u9fff]{3,}/.test(word)) {
      const chars = Array.from(word)
      for (let i = 0; i < Math.min(chars.length - 1, 20); i++) {
        tokens.add(chars[i] + chars[i + 1])
      }
    }
  }
  return tokens
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let intersection = 0
  for (const t of a) if (b.has(t)) intersection++
  return intersection / (a.size + b.size - intersection)
}
