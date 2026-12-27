import assert from 'node:assert/strict'
import test from 'node:test'
import { Packager } from 'electron-builder'
import { configureBuildCommand, createYargs, normalizeOptions } from 'electron-builder/out/builder.js'

// 走 builder 自己的参数解析和配置校验，不执行 build 或联网发布。
for (const version of [undefined, '1.2.3', '1.2.3-rc.1']) {
  test(`桌面发布：${version ?? '本地打包'} 跳过原生重建并保留唯一的 GitHub 更新源`, async () => {
    const args = ['--win', 'nsis', '--x64', '--publish', 'never']
    if (version) args.push(`--config.extraMetadata.version=${version}`)
    const options = normalizeOptions(configureBuildCommand(createYargs()).parseSync(args))
    const packager = new Packager(options)
    await packager.validateConfig()
    assert.equal(packager.config.npmRebuild, false)
    const publisher = packager.config.publish
    assert.ok(publisher && typeof publisher === 'object' && !Array.isArray(publisher))
    assert.equal(publisher.provider, 'github')
    assert.equal(publisher.owner, '528085390')
    assert.equal(publisher.repo, 'pinfolio')
    assert.equal(options.publish, 'never')
    assert.equal(packager.config.extraMetadata?.version, version)
    assert.equal(packager.config.extraMetadata?.main, 'dist-desktop/main.js')
  })
}
