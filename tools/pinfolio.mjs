#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { call, ClientError, failure, login } from './agent-client.mjs'

const commands = new Map([
  ['notes search', 'search'], ['notes create', 'note_create'], ['notes update', 'note_update'],
  ['assets expiring', 'asset_expiring'], ['monitors status', 'monitor_status'], ['services list', 'service_list'],
])
async function main() {
  if (process.argv[2] === 'login' && process.argv.length === 3) return login()
  const usage = new ClientError('usage', 'Use notes search|create|update, assets expiring, monitors status, services list or login')
  const string = { type: 'string' }
  let parsed
  try {
    parsed = parseArgs({ allowPositionals: true, options: {
      json: { type: 'boolean' }, q: string, days: string, limit: string, cursor: string,
      key: string, version: string, content: string,
    } })
  } catch { throw usage }
  const { values, positionals: [group, verb, value, ...extra] } = parsed
  const name = commands.get(group + ' ' + verb)
  if (!name || extra.length) throw usage
  const { json, ...args } = values
  if (value !== undefined) {
    if (name === 'search' && args.q === undefined) args.q = value
    else if (name === 'note_update') args.id = value
    else throw usage
  }
  for (const field of ['id', 'version', 'days', 'limit']) {
    if (args[field] === undefined) continue
    if (!/^[1-9]\d*$/.test(args[field])) throw usage
    args[field] = Number(args[field])
  }
  return call(name, args)
}

try { console.log(JSON.stringify(await main())) } catch (error) {
  const { detail, exit } = failure(error)
  console.error(JSON.stringify(detail))
  process.exitCode = exit
}
