// 由两条工作流在同一标签的 concurrency 组内调用。仅依赖 Node 24。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, openAsBlob } from 'node:fs'
import { join } from 'node:path'

type Asset = { id: number, name: string, state: string, size: number, digest: string, updated_at: string }
type Release = { id: number, tag_name: string, draft: boolean, prerelease: boolean, body: string, assets: Asset[] }

async function desktopFiles(tag: string, directory: string) {
  const installer = `pinfolio-Setup-${tag.slice(1)}.exe`
  // 先确认三份文件都可读，最后才发布更新清单。
  return Promise.all([installer, installer + '.blockmap', 'latest.yml'].map(async name => {
    const path = join(directory, name)
    const blob = await openAsBlob(path)
    if (!blob.size) throw new Error(`Empty asset: ${name}`)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    const digest = 'sha256:' + hash.digest('hex')
    const matches = (asset?: Asset) =>
      asset?.state === 'uploaded' && asset.size === blob.size && asset.digest === digest
    return { name, blob, matches }
  }))
}

export async function publishRelease(
  repo: string, tag: string, body: string, token: string, desktopDir?: string, request = fetch,
) {
  const base = `https://api.github.com/repos/${repo}`
  const files = desktopDir ? await desktopFiles(tag, desktopDir) : []
  const metadata = { name: tag, body, draft: false, prerelease: tag.includes('-') }

  async function api(path: string, method = 'GET', data?: object) {
    const binary = data instanceof Blob
    const response = await request((binary ? base.replace('api.github.com', 'uploads.github.com') : base) + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': binary ? 'application/octet-stream' : 'application/json',
      },
      body: binary ? data : JSON.stringify(data),
    })
    if (!response.ok) {
      throw new Error(`${method} ${path} HTTP ${response.status}: ${await response.text()}`, { cause: response.status })
    }
    return response
  }

  // /releases/tags 只返回一条，会掩盖历史重复记录。分页查全，包括草稿。
  async function findRelease(expectedId?: number) {
    const matches = new Map<number, Release>()
    for (let page = 1; ; page++) {
      const response = await api(`/releases?per_page=100&page=${page}`)
      const releases: Release[] = await response.json()
      for (const release of releases) {
        if (release.tag_name === tag) matches.set(release.id, release)
      }
      if (!response.headers.get('link')?.includes('rel="next"')) break
    }
    if (matches.size > 1) {
      throw new Error(`Duplicate releases for ${tag}, IDs: ${[...matches.keys()].join(', ')}. Reconcile assets by ID before rerunning (docs/release.md).`)
    }
    const release = matches.values().next().value
    if (expectedId !== undefined && release?.id !== expectedId) {
      throw new Error(`Expected release ${expectedId} for ${tag}, found ${release?.id ?? 'none'}`)
    }
    return release
  }

  async function ensureRelease(): Promise<Release> {
    let existing = await findRelease()
    if (!existing) {
      // 保留 --verify-tag 的约束，避免在标签已删除时由 API 自动创建标签。
      await api(`/git/ref/tags/${tag}`)
      try {
        return (await api('/releases', 'POST', { tag_name: tag, ...metadata })).json()
      } catch (error) {
        // 外部发布者抢先创建时仅复查一次，任何情况下都不重复 POST。
        if (!(error instanceof Error && error.cause === 422)) throw error
        existing = await findRelease()
        if (!existing) throw error
      }
    }
    // PATCH 不传 tag_name，也不触碰已有附件。
    const result: Release = await (await api(`/releases/${existing.id}`, 'PATCH', metadata)).json()
    if (result.id !== existing.id) throw new Error(`Unexpected release ID for ${tag}`)
    return result
  }

  const release = await ensureRelease()
  if (release.tag_name !== tag || !Number.isSafeInteger(release.id)) throw new Error(`Unexpected release for ${tag}`)
  console.log(`${tag} release ID ${release.id}`)

  if (files.length) {
    const current = await findRelease(release.id)
    if (!current) throw new Error(`Missing release for ${tag}`)
    for (const file of files) {
      const old = current.assets.find(asset => asset.name === file.name)
      if (file.matches(old)) continue
      if (old) await api(`/releases/assets/${old.id}`, 'DELETE')
      await api(`/releases/${release.id}/assets?name=${encodeURIComponent(file.name)}`, 'POST', file.blob)
    }
  }

  const final = await findRelease(release.id)
  if (!final || final.draft || final.prerelease !== metadata.prerelease || final.body?.trim() !== body) {
    throw new Error(`Release metadata mismatch for ${tag} (${release.id})`)
  }
  for (const file of files) {
    const asset = final.assets.find(asset => asset.name === file.name)
    if (!asset || !file.matches(asset)) throw new Error(`Missing or mismatched asset on ${tag} (${release.id}): ${file.name}`)
    console.log(`Verified ${file.name} size=${asset.size} updated_at=${asset.updated_at}`)
  }
}

if (import.meta.main) {
  const mode = process.argv[2]
  const { GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: tag, GH_TOKEN: token } = process.env
  if (!repo || !tag || !token || (mode !== 'desktop' && mode !== 'service')) {
    throw new Error('Expected service or desktop, GITHUB_REPOSITORY, GITHUB_REF_NAME and GH_TOKEN')
  }
  const body = execFileSync(process.execPath, ['tools/release-notes.mjs', tag, '--for-release'], { encoding: 'utf8' }).trim()
  await publishRelease(repo, tag, body, token, mode === 'desktop' ? 'release' : undefined)
}
