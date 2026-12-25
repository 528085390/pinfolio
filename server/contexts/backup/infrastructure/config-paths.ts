import { statSync } from 'node:fs'
import { join } from 'node:path'

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

export function resolveConfigPaths(names: string[], input: { dataDir: string; cwd: string }): string[] {
  const { dataDir, cwd } = input
  const found: string[] = []
  for (const name of names) {
    const inData = join(dataDir, name)
    if (isFile(inData)) {
      found.push(inData)
      continue
    }
    const inCwd = join(cwd, name)
    if (isFile(inCwd)) found.push(inCwd)
  }
  return found
}
