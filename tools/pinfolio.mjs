#!/usr/bin/env node
import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { parseArgs } from 'node:util'
import { call, ClientError, failure, login } from './agent-client.mjs'

const commands = new Map([
  ['tasks list', 'task_list'], ['tasks get', 'task_get'], ['tasks create', 'task_create'],
  ['tasks update', 'task_update'], ['tasks submit', 'task_submit'],
  ['inbox add', 'inbox_capture'], ['inbox get', 'inbox_get'], ['inbox list', 'inbox_list'],
  ['notes search', 'note_search'], ['notes get', 'note_get'],
  ['attachments download', 'attachment_download'], ['attachments upload', 'attachment_upload'],
  ['operations status', 'operation_status'], ['notes create', 'note_create'], ['notes update', 'note_update'],
  ['assets expiring', 'asset_expiring'], ['monitors status', 'monitor_status'], ['services list', 'service_list'],
  ['projects list', 'project_list'], ['projects get', 'project_get'],
])
async function main() {
  if (process.argv[2] === 'login' && process.argv.length === 3) return login()
  const usage = new ClientError('usage', 'Use projects list|get, tasks list|get|create|update|submit, inbox add|list|get, notes search|get|create|update, attachments upload|download, operations status, assets expiring, monitors status, services list or login')
  const string = { type: 'string' }
  let parsed
  try {
    parsed = parseArgs({ allowPositionals: true, options: {
      json: { type: 'boolean' }, q: string, days: string, limit: string, cursor: string,
      description: string, view: string, assignee: string, summary: string, 'result-note-id': string,
      'due-date': string, 'due-at': string, 'source-kind': string, 'source-id': string,
      title: string, tags: string, priority: string, status: string, tag: string, 'source-type': string, 'source-url': string,
      out: string, note: string, key: string, version: string, content: string,
    } })
  } catch { throw usage }
  const { values, positionals: [group, verb, value, ...extra] } = parsed
  const name = commands.get(group + ' ' + verb)
  if (!name || extra.length) throw usage
  const { json, out, note, ...args } = values
  for (const field of ['source-type', 'source-url', 'due-date','due-at','result-note-id','source-kind','source-id']) {
    if (args[field] !== undefined) {
      args[field.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = args[field]
      delete args[field]
    }
  }
  if (args.tags !== undefined) args.tags = args.tags.split(',').map(t => t.trim())
  if (name === 'attachment_download') {
    if (!note || !out) throw usage
    args.noteId = note
  } else if (out !== undefined || note !== undefined) throw usage
  if (value !== undefined) {
    if (name === 'note_search' && args.q === undefined) args.q = value
    else if (name === 'inbox_capture' && args.content === undefined) args.content = value
    else if (name === 'task_create' && args.title === undefined) args.title = value
    else if (['project_get','task_update','task_submit','task_get','inbox_get', 'note_update', 'note_get', 'attachment_download'].includes(name)) args.id = value
    else if (name === 'attachment_upload') {
      const file = await stat(value)
      if (!file.isFile() || file.size > 8 * 1024 * 1024) throw usage
      args.name = basename(value)
      args.base64 = (await readFile(value)).toString('base64')
    }
    else throw usage
  }
  for (const field of ['id', 'sourceId', 'resultNoteId', 'noteId', 'version', 'days', 'limit']) {
    if (args[field] === undefined) continue
    if (!/^[1-9]\d*$/.test(args[field])) throw usage
    args[field] = Number(args[field])
  }
  const result = await call(name, args)
  if (name === 'attachment_download') {
    await writeFile(out, Buffer.from(result.base64, 'base64'), { mode: 0o600, flag: 'wx' })
    delete result.base64
  }
  if (result.state === 'unconfirmed') process.exitCode = 5
  return result
}

try { console.log(JSON.stringify(await main())) } catch (error) {
  const { detail, exit } = failure(error)
  console.error(JSON.stringify(detail))
  process.exitCode = exit
}
