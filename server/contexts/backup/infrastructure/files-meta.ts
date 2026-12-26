import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

export const ROOT_CONFIGS = [
  'monitor-links.json',
  'monitor-actions.json',
  'host-services.json',
  'quick-links.json',
]

export async function fileHashAndSize(filePath: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256')
  let size = 0
  const rs = createReadStream(filePath)
  for await (const chunk of rs) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    hash.update(buf)
    size += buf.length
  }
  return { size, sha256: hash.digest('hex') }
}
