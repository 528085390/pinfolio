import assert from 'node:assert/strict'
import test from 'node:test'
import { Packager } from 'electron-builder'
import { configureBuildCommand, createYargs, normalizeOptions } from 'electron-builder/out/builder.js'

// 走 builder 自己的参数解析和配置校验，不执行 build 或联网发布。
for (const releaseType of [undefined, 'release', 'prerelease']) {
  test(`桌面发布：${releaseType ?? '本地打包'} 跳过原生重建并保留唯一的 GitHub 更新源`, async () => {
    const args = ['--win', 'nsis', '--x64', '--publish', releaseType ? 'always' : 'never']
    if (releaseType) args.push(`--config.publish.releaseType=${releaseType}`)
    const options = normalizeOptions(configureBuildCommand(createYargs()).parseSync(args))
    const packager = new Packager(options)
    await packager.validateConfig()
    assert.equal(packager.config.npmRebuild, false)
    const publisher = packager.config.publish
    assert.ok(publisher && typeof publisher === 'object' && !Array.isArray(publisher))
    assert.equal(publisher.provider, 'github')
    assert.equal(publisher.owner, '528085390')
    assert.equal(publisher.repo, 'pinfolio')
    assert.equal(publisher.releaseType, releaseType)
  })
}
