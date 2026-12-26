import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 定位项目根目录（pinboard/）。
 * 同时兼容 tsx 源码运行（server/shared/infrastructure/paths.ts）与 esbuild 打包运行（dist/server.js）。
 * 纯只读定位，模块导入零目录创建与数据库副作用。
 */
export function resolveProjectRoot(fromUrl: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(fromUrl))
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'package.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return resolve(dirname(fileURLToPath(fromUrl)), '..', '..', '..')
}

export function resolveDataDir(env: NodeJS.ProcessEnv = process.env, root: string = ROOT): string {
  return env.PINBOARD_DATA ? resolve(env.PINBOARD_DATA) : join(root, 'data')
}

export const ROOT = resolveProjectRoot()
export const DATA_DIR = resolveDataDir(process.env, ROOT)
export const DB_PATH = join(DATA_DIR, 'pinboard.db')
