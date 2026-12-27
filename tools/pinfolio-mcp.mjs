#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { available, call, failure, tools, validate } from './agent-client.mjs'

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
let phase = 'new'
const object = x => !!x && typeof x === 'object' && !Array.isArray(x)
const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })

async function dispatch(line) {
  let req
  try { req = JSON.parse(line) } catch { return error(null, -32700, 'Parse error') }
  if (!object(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string' ||
      ('id' in req && typeof req.id !== 'string' && !Number.isSafeInteger(req.id))) {
    return error(null, -32600, 'Invalid request')
  }
  const { method, id, params = {} } = req
  if (id === undefined) {
    if (method === 'notifications/initialized' && phase === 'initializing') phase = 'ready'
    return
  }
  const ok = result => ({ jsonrpc: '2.0', id, result })
  const invalid = () => error(id, -32602, 'Invalid parameters')
  if (!object(params)) return invalid()
  if (method === 'ping') return ok({})
  if (method === 'initialize') {
    if (phase !== 'new' || typeof params.protocolVersion !== 'string' ||
        !object(params.capabilities) || !object(params.clientInfo)) return invalid()
    phase = 'initializing'
    return ok({
      protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'pinfolio', version: '1.0.0' },
    })
  }
  if (phase !== 'ready') return error(id, -32002, 'Not initialized')
  if (method === 'tools/list') {
    try { return ok({ tools: await available() }) }
    catch { return error(id, -32603, 'Cannot load Agent capabilities') }
  }
  if (method !== 'tools/call') return error(id, -32601, 'Method not found')
  const { name, arguments: args = {} } = params
  if (!tools.has(name)) return invalid()
  try { validate(name, args) } catch { return invalid() }
  const result = (value, isError) => ok({ content: [{ type: 'text', text: JSON.stringify(value) }], isError })
  // 即使客户端绕过 tools/list 直接调用，HTTP 服务仍按当前令牌校验并审计。
  try { return result(await call(name, args), false) }
  catch (err) { return result(failure(err).detail, true) }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const response = await dispatch(line)
  if (response && !process.stdout.write(JSON.stringify(response) + '\n')) await once(process.stdout, 'drain')
}
