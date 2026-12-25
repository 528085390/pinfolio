export type Addr = { name: string; address: string }

export type MailRow = {
  accountId: number
  folder: string
  uid: number
  subject: string
  from: Addr | null
  to: Addr[]
  date: string | null
  snippet: string
  unread: boolean
  flagged: boolean
  size: number
  localRead?: boolean
}

export type MailAttachment = {
  index: number
  filename: string
  size: number
  contentType: string
  cid: string | null
}

export type MailMessage = {
  accountId: number
  folder: string
  uid: number
  subject: string
  from: Addr | null
  to: Addr[]
  cc: Addr[]
  date: string | null
  messageId: string | null
  text: string
  html: string | null
  attachments: MailAttachment[]
}

export type FolderInfo = {
  path: string
  name: string
  delimiter: string
  specialUse: string | null
}

export type ListResult = {
  items: MailRow[]
  total: number
  unseen: number
  hasMore: boolean
  errors: { accountId: number; label: string; error: string }[]
  partial: boolean
  fetchedAt: number
}

export type Security = 'ssl' | 'starttls' | 'none'

export type MailAccountRow = {
  id: number
  label: string
  email: string
  host: string
  port: number
  username: string
  password: string
  security: string
  proxy: string
  enabled: number
  sort: number
  created_at: string
  updated_at: string
  passwordError?: boolean
}

export type MailAccountPublic = Omit<MailAccountRow, 'password'> & {
  hasPassword: boolean
  passwordError: boolean
}

export type AccountInput = {
  label?: string
  email?: string
  host?: string
  port?: number | string
  username?: string
  password?: string
  security?: string
  proxy?: string
  enabled?: boolean | number | string
  sort?: number | string
}

export type NormalizedAccountInput = {
  host: string
  username: string
  port: number
  security: Security
  label: string
  email: string
  password?: string
  proxy?: string
  enabled: number
  sort: number
}

export type UidFlag = { uid: number; unread: number }

export type SyncStateRow = {
  account_id: number
  folder: string
  uid_validity: string
  uid_next: number
  total: number
  unseen: number
  done: number
  status: string
  error: string
  last_sync_at: string | null
  ms: number
}

export type SyncOutcome = {
  accountId: number
  folder: string
  added: number
  removed: number
  flags: number
  total: number
  unseen: number
  done: number
  partial: boolean
  ms: number
}

export type BodyEntry = {
  at: number
  message: MailMessage
  attachments: Buffer[]
  uidValidity?: string
}
