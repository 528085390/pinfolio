import { createReadStream } from 'node:fs'
import { createGunzip } from 'node:zlib'
import { t } from '../../../i18n.js'

export type TarEntry = { name: string; data: Buffer; mtime?: Date; mode?: number }
export type StreamTarEntry = {
  name: string
  size: number
  mtime?: Date
  mode?: number
  data?: Buffer
  filePath?: string
}

const BLOCK = 512

function octal(n: number, width: number): string {
  const s = Math.max(0, Math.floor(n)).toString(8)
  return s.padStart(width - 1, '0') + '\0'
}

function header(e: { name: string; size: number; mtime?: Date; mode?: number }): Buffer {
  const h = Buffer.alloc(BLOCK, 0)
  const name = Buffer.from(e.name, 'utf8')
  if (name.length > 100) throw new Error(t('tar 路径太长: ') + e.name)
  name.copy(h, 0)
  h.write(octal(e.mode ?? 0o644, 8), 100, 'latin1')
  h.write(octal(0, 8), 108, 'latin1')
  h.write(octal(0, 8), 116, 'latin1')
  h.write(octal(e.size, 12), 124, 'latin1')
  const mtime = Math.floor((e.mtime ?? new Date()).getTime() / 1000)
  h.write(octal(mtime, 12), 136, 'latin1')
  h.write('        ', 148, 'latin1')
  h.write('0', 156, 'latin1')
  h.write('ustar\0', 257, 'latin1')
  h.write('00', 263, 'latin1')
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += h[i]
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1')
  return h
}

function writeBuf(out: NodeJS.WritableStream, buf: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (err?: Error | null) => {
      if (settled) return
      settled = true
      out.off('error', onErr)
      out.off('close', onClose)
      out.off('drain', onDrain)
      if (err) reject(err)
      else resolve()
    }
    const onErr = (err: Error) => done(err)
    const onClose = () => done(new Error(t('tar 输出流提前关闭')))
    const onDrain = () => done()
    out.once('error', onErr)
    out.once('close', onClose)
    const ok = out.write(buf, (err) => {
      if (err) done(err)
      else if (ok) done()
    })
    if (!ok) out.once('drain', onDrain)
  })
}

async function pipeFileToStream(filePath: string, out: NodeJS.WritableStream): Promise<number> {
  let written = 0
  const rs = createReadStream(filePath)
  for await (const chunk of rs) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    await writeBuf(out, buf)
    written += buf.length
  }
  return written
}

export async function writeTarStream(entries: StreamTarEntry[], out: NodeJS.WritableStream): Promise<void> {
  for (const e of entries) {
    await writeBuf(out, header(e))
    if (e.filePath) {
      const actual = await pipeFileToStream(e.filePath, out)
      if (actual !== e.size) throw new Error(t('tar 成员大小变化: ') + e.name)
    } else if (e.data) {
      if (e.data.length !== e.size) throw new Error(t('tar 成员大小不匹配: ') + e.name)
      await writeBuf(out, e.data)
    } else if (e.size > 0) {
      throw new Error(t('tar 成员缺少数据源: ') + e.name)
    }
    const rest = e.size % BLOCK
    if (rest) await writeBuf(out, Buffer.alloc(BLOCK - rest, 0))
  }
  await writeBuf(out, Buffer.alloc(BLOCK * 2, 0))
}

export function createTar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = []
  for (const e of entries) {
    parts.push(header({ name: e.name, size: e.data.length, mtime: e.mtime, mode: e.mode }))
    parts.push(e.data)
    const rest = e.data.length % BLOCK
    if (rest) parts.push(Buffer.alloc(BLOCK - rest, 0))
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0))
  return Buffer.concat(parts)
}

function readString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8')
}

function readOctal(buf: Buffer, start: number, len: number): number {
  const s = readString(buf, start, len).trim()
  return s ? parseInt(s, 8) : 0
}

export function readFileHeader(h: Buffer) {
  if (h.length !== BLOCK) throw new Error('Incomplete tar header')
  if (h.every(b => b === 0)) return null
  if (h[156] !== 0 && h[156] !== 48) throw new Error('Unsupported tar member type')
  const octal = readString(h, 124, 12).trim()
  if (!/^[0-7]+$/.test(octal)) throw new Error('Invalid tar member size')
  const size = parseInt(octal, 8)
  return { name: readString(h, 0, 100), size, padded: Math.ceil(size / BLOCK) * BLOCK }
}

export function readTar(buf: Buffer, strict = false): TarEntry[] {
  const out: TarEntry[] = []
  let off = 0
  while (off + BLOCK <= buf.length) {
    const h = buf.subarray(off, off + BLOCK)
    const header = readFileHeader(h)
    if (!header) {
      if (strict && (buf.length % BLOCK || buf.length - off < 2 * BLOCK || buf.subarray(off).some(Boolean))) {
        throw new Error('Invalid tar end marker')
      }
      return out
    }
    const { name, size, padded } = header
    if (strict) {
      // 收集器只写短文件名。拒绝 USTAR 前缀、隐藏在 NUL 后的路径和损坏的头。
      const raw = h.subarray(0, 100)
      if (!Buffer.from(name).equals(raw.subarray(0, Buffer.byteLength(name))) ||
          raw.subarray(Buffer.byteLength(name)).some(Boolean) || h.subarray(345, 500).some(Boolean)) {
        throw new Error('非法路径或不支持的 tar 路径前缀')
      }
      const sum = h.reduce((s, b, i) => s + (i >= 148 && i < 156 ? 32 : b), 0)
      if (readOctal(h, 148, 8) !== sum) throw new Error('Invalid tar header checksum')
    }
    const mtime = readOctal(h, 136, 12)
    const dataStart = off + BLOCK
    if (dataStart + padded > buf.length) {
      throw new Error('Invalid tar member size')
    }
    const data = buf.subarray(dataStart, dataStart + size)
    out.push({ name, data: Buffer.from(data), mtime: new Date(mtime * 1000) })
    off = dataStart + padded
  }
  if (strict) throw new Error('Missing tar end marker')
  return out
}

export async function readManifestEntryFromTarGz(filePath: string): Promise<string | null> {
  const rs = createReadStream(filePath)
  const gunzip = createGunzip()
  // M5：保持双方 error 监听，避免提前返回销毁流后 rs 报错转发给无监听器的 gunzip
  const noopErr = () => {}
  rs.on('error', (err) => {
    if (!gunzip.destroyed) gunzip.destroy(err)
  })
  gunzip.on('error', noopErr)
  rs.pipe(gunzip)

  let buf: Buffer = Buffer.alloc(0)
  let stage: 'header' | 'data' | 'skip' = 'header'
  let currentName = ''
  let currentSize = 0
  let currentPad = 0
  let dataParts: Buffer[] = []

  try {
    for await (const raw of gunzip) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      while (true) {
        if (stage === 'header') {
          if (buf.length < BLOCK) break
          const h = buf.subarray(0, BLOCK)
          buf = buf.subarray(BLOCK)
          if (h.every((b) => b === 0)) return null
          currentName = readString(h, 0, 100)
          currentSize = readOctal(h, 124, 12)
          currentPad = Math.ceil(currentSize / BLOCK) * BLOCK - currentSize
          if (currentName === 'manifest.json') {
            stage = 'data'
            dataParts = []
            if (currentSize > 16 * 1024 * 1024) return null
          } else {
            stage = 'skip'
            currentSize += currentPad
            currentPad = 0
          }
        } else if (stage === 'data') {
          if (currentSize === 0) return Buffer.concat(dataParts).toString('utf8')
          if (!buf.length) break
          const take = Math.min(currentSize, buf.length)
          dataParts.push(Buffer.from(buf.subarray(0, take)))
          buf = buf.subarray(take)
          currentSize -= take
          if (currentSize === 0) return Buffer.concat(dataParts).toString('utf8')
        } else {
          if (!buf.length) break
          const take = Math.min(currentSize, buf.length)
          buf = buf.subarray(take)
          currentSize -= take
          if (currentSize === 0) stage = 'header'
        }
      }
    }
    return null
  } finally {
    rs.unpipe(gunzip)
    rs.destroy()
    gunzip.destroy()
  }
}
