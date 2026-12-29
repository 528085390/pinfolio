#!/usr/bin/env node
import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { parseArgs } from 'node:util'
import { call, ClientError, failure, login } from './agent-client.mjs'

const commands = new Map([
  ['tasks list', 'task_list'], ['tasks get', 'task_get'], ['tasks create', 'task_create'],
  ['tasks update', 'task_update'], ['tasks submit', 'task_submit'],
  ['queue list', 'queue_list'], ['queue claim', 'queue_claim'], ['queue get', 'queue_get'],
  ['queue heartbeat', 'queue_heartbeat'], ['queue fail', 'queue_fail'], ['queue submit', 'queue_submit'],
  ['inbox add', 'inbox_capture'], ['inbox get', 'inbox_get'], ['inbox list', 'inbox_list'],
  ['notes search', 'note_search'], ['notes get', 'note_get'],
  ['attachments download', 'attachment_download'], ['attachments upload', 'attachment_upload'],
  ['operations status', 'operation_status'], ['notes create', 'note_create'], ['notes update', 'note_update'],
  ['assets expiring', 'asset_expiring'], ['monitors status', 'monitor_status'], ['services list', 'service_list'],
  ['relations list', 'relation_list'],
  ['projects list', 'project_list'], ['projects get', 'project_get'],
  ['events list', 'event_list'], ['events get', 'event_get'],
  ['events pull', 'event_pull'], ['events ack', 'event_ack'],
  ['events subscriptions list', 'event_sub_list'],
  ['events subscriptions create', 'event_sub_create'],
  ['events subscriptions reset', 'event_sub_reset'],
])
async function main() {
  if (process.argv[2] === 'login' && process.argv.length === 3) return login()
  const usage = new ClientError('usage', 'Use queue list|claim|get|heartbeat|fail|submit, events list|get|pull|ack|subscriptions list|create|reset, relations list --kind KIND --id ID, projects list|get, tasks list|get|create|update|submit, inbox add|list|get, notes search|get|create|update, attachments upload|download, operations status, assets expiring, monitors status, services list or login')
  const string = { type: 'string' }
  let parsed
  try {
    parsed = parseArgs({ allowPositionals: true, options: {
      json: { type: 'boolean' }, q: string, days: string, limit: string, cursor: string,
      kind: string, id: string, direction: string,
      description: string, view: string, assignee: string, summary: string, 'result-note-id': string,
      'due-date': string, 'due-at': string, 'source-kind': string, 'source-id': string,
      title: string, tags: string, priority: string, status: string, tag: string, 'source-type': string, 'source-url': string,
      out: string, note: string, key: string, version: string, content: string,
      'task-id': string, 'worker-id': string, 'operation-id': string, epoch: string, 'lease-proof': string,
      'task-version': string, progress: string, checkpoint: string, 'external-run-id': string,
      'failure-code': string, reason: string, 'retry-class': string,
      subscription: string, seq: string, 'after-seq': string, 'start-mode': string, 'from-seq': string,
      source: string, sources: string, type: string, types: string, severity: string, severities: string, name: string,
    } })
  } catch { throw usage }
  const { values, positionals: [group, verb, third, fourth, ...extra] } = parsed
  let key3 = group + ' ' + verb
  let value = third
  if (group === 'events' && verb === 'subscriptions') {
    key3 = group + ' ' + verb + ' ' + third
    value = fourth
  } else if (fourth !== undefined) {
    throw usage
  }
  const name = commands.get(key3)
  if (!name || extra.length || (values.id !== undefined && name !== 'relation_list')) throw usage
  const { json, out, note, subscription, ...args } = values
  for (const field of ['source-type', 'source-url', 'due-date','due-at','result-note-id','source-kind','source-id', 'after-seq', 'start-mode', 'from-seq', 'task-id', 'worker-id', 'operation-id', 'lease-proof', 'task-version', 'external-run-id', 'failure-code', 'retry-class']) {
    if (args[field] !== undefined) {
      args[field.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = args[field]
      delete args[field]
    }
  }
  if (args.epoch !== undefined) {
    args.fencingEpoch = args.epoch
    delete args.epoch
  }
  if (args.checkpoint !== undefined) {
    args.checkpointRef = args.checkpoint
    delete args.checkpoint
  }
  if (['queue_heartbeat', 'queue_fail', 'queue_submit'].includes(name) && args.leaseProof === undefined && process.env.PINFOLIO_LEASE_PROOF) {
    args.leaseProof = process.env.PINFOLIO_LEASE_PROOF
  }
  if (args.tags !== undefined) args.tags = args.tags.split(',').map(t => t.trim())
  if (args.sources !== undefined) args.sources = args.sources.split(',').map(t => t.trim()).filter(Boolean)
  if (args.types !== undefined) args.types = args.types.split(',').map(t => t.trim()).filter(Boolean)
  if (args.severities !== undefined) args.severities = args.severities.split(',').map(t => t.trim()).filter(Boolean)
  if (subscription !== undefined) {
    if (!['event_pull', 'event_ack', 'event_sub_reset'].includes(name)) throw usage
    args.id = subscription
  }
  if (name === 'attachment_download') {
    if (!note || !out) throw usage
    args.noteId = note
  } else if (out !== undefined || note !== undefined) throw usage
  if (value !== undefined) {
    if (name === 'note_search' && args.q === undefined) args.q = value
    else if (name === 'inbox_capture' && args.content === undefined) args.content = value
    else if (name === 'task_create' && args.title === undefined) args.title = value
    else if (['project_get','event_get','event_sub_reset','task_update','task_submit','task_get','queue_get','queue_heartbeat','queue_fail','queue_submit','inbox_get', 'note_update', 'note_get', 'attachment_download'].includes(name)) args.id = value
    else if (name === 'attachment_upload') {
      const file = await stat(value)
      if (!file.isFile() || file.size > 8 * 1024 * 1024) throw usage
      args.name = basename(value)
      args.base64 = (await readFile(value)).toString('base64')
    }
    else throw usage
  }
  for (const field of ['id', 'taskId', 'fencingEpoch', 'taskVersion', 'sourceId', 'resultNoteId', 'noteId', 'version', 'days', 'limit']) {
    if (args[field] === undefined) continue
    if (field === 'id' && name === 'relation_list' && ['service','host'].includes(args.kind)) continue
    if (!/^[1-9]\d*$/.test(String(args[field]))) throw usage
    args[field] = Number(args[field])
  }
  for (const field of ['seq', 'afterSeq', 'fromSeq']) {
    if (args[field] === undefined) continue
    if (!/^\d+$/.test(String(args[field]))) throw usage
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
