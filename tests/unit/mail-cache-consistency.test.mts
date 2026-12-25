import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 邮件缓存一致性（B3）：
// 1. 内存缓存按账号/文件夹/UID 精确清理（\0 分隔，避免 INBOX 误伤 INBOX:Sub），
//    整段重置、按 UID 删除与账号变更均递增世代号（阻止在途旧请求回填）；
// 2. 身份变更判定（host 大小写等价、port / username / email 精确比对）；
// 3. 隔离临时库下，repo.deleteBodies(uids) 与 deleteLocalRead(folder, uids?) 精确删除；
// 4. 在途竞态回归：按 UID 删除期间在途 getMessage 不回填；身份变更期间在途 runSync 不落库；
// 5. 只读红线静态核查：server/mail/ 不得出现 IMAP STORE 命令，必须保持 readOnly: true。

const tmpData = mkdtempSync(join(tmpdir(), 'pinboard-mail-cache-test-'))
process.env.PINBOARD_DATA = tmpData

const {
  bodyCache, bodyKey, clearAccountCaches, clearFolderCaches, folderCache, folderEpoch,
} = await import('../../server/mail/cache.js')
const repo = await import('../../server/mail/repo.js')
const { dropAllConnections, getMessage } = await import('../../server/mail/client.js')
const { invalidateAccountSync, syncFolder } = await import('../../server/mail/sync.js')
const {
  createAccount, deleteLocalRead, localReadKeys, markLocalRead, sameMailboxIdentity,
} = await import('../../server/mail/store.js')
const { db } = await import('../../server/db.js')

test.after(() => {
  dropAllConnections()
  try { db.close() } catch { /* ignore */ }
  rmSync(tmpData, { recursive: true, force: true })
})

function fakeEntry(accountId: number, folder: string, uid: number, uidValidity = '100') {
  return {
    at: Date.now(),
    attachments: [],
    uidValidity,
    message: {
      accountId,
      folder,
      uid,
      subject: `subj-${uid}`,
      from: { name: 'a', address: 'a@example.com' },
      to: [],
      cc: [],
      date: new Date().toISOString(),
      messageId: `<${uid}@example.com>`,
      text: `body-${uid}`,
      html: null,
      attachments: [],
    },
  }
}

test('clearFolderCaches：按 UID 删只影响指定项，并递增世代号阻止在途旧 fetchBody 回填', () => {
  bodyCache.clear()
  bodyCache.set(bodyKey(1, 'INBOX', 10), fakeEntry(1, 'INBOX', 10))
  bodyCache.set(bodyKey(1, 'INBOX', 20), fakeEntry(1, 'INBOX', 20))
  bodyCache.set(bodyKey(1, 'Sent', 10), fakeEntry(1, 'Sent', 10))
  const e0 = folderEpoch(1, 'INBOX')

  clearFolderCaches(1, 'INBOX', [10])
  assert.equal(bodyCache.has(bodyKey(1, 'INBOX', 10)), false)
  assert.equal(bodyCache.has(bodyKey(1, 'INBOX', 20)), true)
  assert.equal(bodyCache.has(bodyKey(1, 'Sent', 10)), true)
  assert.notEqual(folderEpoch(1, 'INBOX'), e0)
})

test('clearFolderCaches：使用 \\0 分隔，清理 INBOX 不误伤 INBOX:Sub', () => {
  bodyCache.clear()
  bodyCache.set(bodyKey(1, 'INBOX', 1), fakeEntry(1, 'INBOX', 1))
  bodyCache.set(bodyKey(1, 'INBOX:Sub', 1), fakeEntry(1, 'INBOX:Sub', 1))

  clearFolderCaches(1, 'INBOX')
  assert.equal(bodyCache.has(bodyKey(1, 'INBOX', 1)), false)
  assert.equal(bodyCache.has(bodyKey(1, 'INBOX:Sub', 1)), true)
})

test('clearFolderCaches：整段重置清空该文件夹并递增世代号，不影响其他文件夹与账号', () => {
  bodyCache.clear()
  bodyCache.set(bodyKey(1, 'INBOX', 1), fakeEntry(1, 'INBOX', 1))
  bodyCache.set(bodyKey(1, 'Sent', 1), fakeEntry(1, 'Sent', 1))
  bodyCache.set(bodyKey(2, 'INBOX', 1), fakeEntry(2, 'INBOX', 1))
  const eInbox1 = folderEpoch(1, 'INBOX')
  const eSent1 = folderEpoch(1, 'Sent')

  clearFolderCaches(1, 'INBOX')
  assert.equal(bodyCache.has(bodyKey(1, 'INBOX', 1)), false)
  assert.equal(bodyCache.has(bodyKey(1, 'Sent', 1)), true)
  assert.equal(bodyCache.has(bodyKey(2, 'INBOX', 1)), true)
  assert.notEqual(folderEpoch(1, 'INBOX'), eInbox1)
  assert.equal(folderEpoch(1, 'Sent'), eSent1)
})

test('clearAccountCaches：清掉该账号所有文件夹与 folderCache，并递增世代号', () => {
  bodyCache.clear()
  folderCache.clear()
  bodyCache.set(bodyKey(7, 'INBOX', 1), fakeEntry(7, 'INBOX', 1))
  bodyCache.set(bodyKey(7, 'Archive', 2), fakeEntry(7, 'Archive', 2))
  bodyCache.set(bodyKey(8, 'INBOX', 1), fakeEntry(8, 'INBOX', 1))
  folderCache.set('7', { at: Date.now(), folders: [] })
  folderCache.set('8', { at: Date.now(), folders: [] })
  const e7 = folderEpoch(7, 'INBOX')
  const e8 = folderEpoch(8, 'INBOX')

  clearAccountCaches(7)
  assert.equal(bodyCache.size, 1)
  assert.equal(bodyCache.has(bodyKey(8, 'INBOX', 1)), true)
  assert.equal(folderCache.has('7'), false)
  assert.equal(folderCache.has('8'), true)
  assert.notEqual(folderEpoch(7, 'INBOX'), e7)
  assert.equal(folderEpoch(8, 'INBOX'), e8)
})

test('sameMailboxIdentity：host 大小写等价，port/username/email 变化视为换邮箱', () => {
  const base = { host: 'imap.a.com', port: 993, username: 'u', email: 'u@a.com' }
  assert.equal(sameMailboxIdentity(base, { ...base }), true)
  assert.equal(sameMailboxIdentity(base, { ...base, host: 'IMAP.A.COM' }), true)
  assert.equal(sameMailboxIdentity(base, { ...base, host: 'imap.b.com' }), false)
  assert.equal(sameMailboxIdentity(base, { ...base, port: 143 }), false)
  assert.equal(sameMailboxIdentity(base, { ...base, username: 'u2' }), false)
  assert.equal(sameMailboxIdentity(base, { ...base, email: 'u2@a.com' }), false)
})

test('隔离库：deleteBodies 与 deleteLocalRead 支持按 UID 与整段清理', () => {
  const acc = createAccount({
    label: 'test', email: 't@example.com', host: '127.0.0.1', port: 1143,
    username: 't', password: 'pw', security: 'none', enabled: 1, sort: 0,
  })
  repo.putBody(fakeEntry(acc.id, 'INBOX', 1).message)
  repo.putBody(fakeEntry(acc.id, 'INBOX', 2).message)
  repo.putBody(fakeEntry(acc.id, 'Sent', 1).message)
  markLocalRead(acc.id, 'INBOX', 1)
  markLocalRead(acc.id, 'INBOX', 2)
  markLocalRead(acc.id, 'Sent', 1)

  // 只删 UID 1
  assert.equal(repo.deleteBodies(acc.id, 'INBOX', [1]), 1)
  assert.equal(deleteLocalRead(acc.id, 'INBOX', [1]), 1)
  assert.equal(repo.getBody(acc.id, 'INBOX', 1), undefined)
  assert.ok(repo.getBody(acc.id, 'INBOX', 2))
  assert.ok(repo.getBody(acc.id, 'Sent', 1))
  assert.deepEqual([...localReadKeys([acc.id], 'INBOX')], [`${acc.id}:2`])
  assert.deepEqual([...localReadKeys([acc.id], 'Sent')], [`${acc.id}:1`])

  // 空数组 no-op
  assert.equal(repo.deleteBodies(acc.id, 'INBOX', []), 0)
  assert.equal(deleteLocalRead(acc.id, 'INBOX', []), 0)

  // 整段清理 INBOX，不影响 Sent
  assert.equal(repo.deleteBodies(acc.id, 'INBOX'), 1)
  assert.equal(deleteLocalRead(acc.id, 'INBOX'), 1)
  assert.equal(repo.getBody(acc.id, 'INBOX', 2), undefined)
  assert.ok(repo.getBody(acc.id, 'Sent', 1))
  assert.deepEqual([...localReadKeys([acc.id], 'INBOX')], [])
  assert.deepEqual([...localReadKeys([acc.id], 'Sent')], [`${acc.id}:1`])
})

async function startStubImap(handlers: {
  onUidFetch?: () => Promise<void>
  onUidSearch?: () => Promise<void>
}) {
  const rawMsg = Buffer.from(
    'From: a@example.com\r\nTo: b@example.com\r\nSubject: Race Test\r\n' +
    'Date: Fri, 25 Dec 2026 10:00:00 +0000\r\nMessage-ID: <race@example.com>\r\n\r\nhello race\r\n',
    'utf8',
  )
  const server = createServer((socket) => {
    socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] stub ready\r\n')
    let buf = ''
    socket.on('data', async (chunk) => {
      buf += chunk.toString('utf8')
      let idx: number
      while ((idx = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const m = line.match(/^(\S+)\s+(.*)$/)
        if (!m) continue
        const [, tag, rest] = m
        const upper = rest.toUpperCase()
        if (upper.startsWith('CAPABILITY')) {
          socket.write('* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n')
          socket.write(`${tag} OK CAPABILITY completed\r\n`)
        } else if (upper.startsWith('LOGIN')) {
          socket.write(`${tag} OK LOGIN completed\r\n`)
        } else if (upper.startsWith('EXAMINE') || upper.startsWith('SELECT')) {
          socket.write('* FLAGS (\\Seen)\r\n')
          socket.write('* 1 EXISTS\r\n')
          socket.write('* 0 RECENT\r\n')
          socket.write('* OK [UIDVALIDITY 100] UIDs valid\r\n')
          socket.write('* OK [UIDNEXT 2] Predicted next UID\r\n')
          socket.write(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
        } else if (upper.startsWith('UID SEARCH')) {
          if (handlers.onUidSearch) await handlers.onUidSearch()
          socket.write(upper.includes('UNSEEN') ? '* SEARCH 1\r\n' : '* SEARCH 1\r\n')
          socket.write(`${tag} OK SEARCH completed\r\n`)
        } else if (upper.startsWith('UID FETCH')) {
          if (handlers.onUidFetch) await handlers.onUidFetch()
          if (upper.includes('BODY.PEEK[]') || upper.includes('SOURCE')) {
            socket.write(`* 1 FETCH (UID 1 BODY[] {${rawMsg.length}}\r\n`)
            socket.write(rawMsg)
            socket.write(')\r\n')
          } else {
            socket.write('* 1 FETCH (UID 1 FLAGS () RFC822.SIZE 128 INTERNALDATE "25-Dec-2026 10:00:00 +0000" ENVELOPE ("Fri, 25 Dec 2026 10:00:00 +0000" "Race Test" (("a" NIL "a" "example.com")) (("a" NIL "a" "example.com")) (("a" NIL "a" "example.com")) (("b" NIL "b" "example.com")) NIL NIL NIL "<race@example.com>") BODY[TEXT]<0> {10}\r\nhello race)\r\n')
          }
          socket.write(`${tag} OK FETCH completed\r\n`)
        } else if (upper.startsWith('LOGOUT')) {
          socket.write('* BYE\r\n')
          socket.write(`${tag} OK LOGOUT completed\r\n`)
          socket.end()
        } else {
          socket.write(`${tag} OK ignored\r\n`)
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('H2 回归：fetchBodyFromImap 在途期间按 UID 删除，返回后不写回 mail_bodies 与 bodyCache', async () => {
  bodyCache.clear()
  let deleteDuringFetch!: () => void
  const stub = await startStubImap({
    onUidFetch: async () => {
      deleteDuringFetch()
    },
  })
  try {
    const acc = createAccount({
      label: 'h2', email: 'h2@example.com', host: '127.0.0.1', port: stub.port,
      username: 'h2', password: 'pw', security: 'none', enabled: 1, sort: 0,
    })
    repo.insertRows(acc.id, 'INBOX', [{
      accountId: acc.id, folder: 'INBOX', uid: 1, subject: 'old', from: null, to: [],
      date: new Date().toISOString(), snippet: 'old', unread: true, flagged: false, size: 128,
    }])
    deleteDuringFetch = () => {
      repo.deleteRows(acc.id, 'INBOX', [1])
      repo.deleteBodies(acc.id, 'INBOX', [1])
      deleteLocalRead(acc.id, 'INBOX', [1])
      clearFolderCaches(acc.id, 'INBOX', [1])
    }

    const entry = await getMessage(acc, 'INBOX', 1)
    assert.equal(entry.message.uid, 1)
    assert.equal(repo.getBody(acc.id, 'INBOX', 1), undefined)
    assert.equal(bodyCache.has(bodyKey(acc.id, 'INBOX', 1)), false)
  } finally {
    dropAllConnections()
    await stub.close()
  }
})

test('M3 回归：身份变更使在途 runSync 失效，purgeAccount 后不落库', async () => {
  bodyCache.clear()
  let switchIdentityDuringSync!: () => void
  let fired = false
  const stub = await startStubImap({
    onUidSearch: async () => {
      if (!fired) {
        fired = true
        switchIdentityDuringSync()
      }
    },
  })
  try {
    const acc = createAccount({
      label: 'm3', email: 'm3@example.com', host: '127.0.0.1', port: stub.port,
      username: 'm3', password: 'pw', security: 'none', enabled: 1, sort: 0,
    })
    switchIdentityDuringSync = () => {
      clearAccountCaches(acc.id)
      invalidateAccountSync(acc.id)
      repo.purgeAccount(acc.id)
      deleteLocalRead(acc.id, 'INBOX')
    }

    await syncFolder(acc, 'INBOX')
    assert.equal(repo.countRows(acc.id, 'INBOX'), 0)
    assert.equal(repo.getState(acc.id, 'INBOX'), undefined)
  } finally {
    dropAllConnections()
    await stub.close()
  }
})

test('H3 回归：syncFolder 内部 runSync 拒绝时不触发 unhandledRejection', async () => {
  const closedServer = createServer()
  await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', resolve))
  const deadPort = (closedServer.address() as AddressInfo).port
  await new Promise<void>((resolve) => closedServer.close(() => resolve()))

  const acc = createAccount({
    label: 'h3', email: 'h3@example.com', host: '127.0.0.1', port: deadPort,
    username: 'h3', password: 'pw', security: 'none', enabled: 1, sort: 0,
  })
  let unhandled: unknown = null
  const onUnhandled = (reason: unknown) => { unhandled = reason }
  process.once('unhandledRejection', onUnhandled)
  try {
    const p = syncFolder(acc, 'INBOX')
    let rejected = false
    await p.catch(() => { rejected = true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(rejected, true, 'syncFolder 应正常向上拒绝')
    assert.equal(unhandled, null, '不应触发 unhandledRejection')
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
})

test('只读红线：server/mail/ 与 server/contexts/mail/ 不含 IMAP STORE 调用且保持 readOnly: true', () => {
  const walkTs = (dir: string): string[] => {
    const out: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...walkTs(full))
      else if (entry.name.endsWith('.ts')) out.push(full)
    }
    return out
  }
  const files = [
    ...walkTs(join(process.cwd(), 'server', 'mail')),
    ...walkTs(join(process.cwd(), 'server', 'contexts', 'mail')),
  ]
  let sawReadOnlyLock = false
  for (const full of files) {
    const src = readFileSync(full, 'utf8')
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
    assert.doesNotMatch(code, /\.(?:messageFlagsAdd|messageFlagsRemove|messageFlagsSet|messageDelete|messageMove|messageCopy|append)\s*\(/, full)
    assert.doesNotMatch(code, /['"`]\s*STORE\b/i, full)
    if (code.includes('getMailboxLock') && code.includes('readOnly: true')) sawReadOnlyLock = true
  }
  assert.equal(sawReadOnlyLock, true, '必须保持 getMailboxLock(..., { readOnly: true })')
})
