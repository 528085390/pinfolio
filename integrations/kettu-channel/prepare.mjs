// 只复制运行文件到一个全新的目录。安装包不读取凭证，也不修改工作树中的域名。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [origin, output] = process.argv.slice(2)
if (!output || !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(origin)
    || origin.length > 261 || new URL(origin).origin !== origin || origin.endsWith('.invalid')) {
  throw new Error('Usage: node prepare.mjs https://pinfolio.example.org NEW_DIRECTORY')
}
await mkdir(output)
await mkdir(join(output, 'sh.kettu'))
for (const file of ['plugin.json', 'sh.kettu/main.js', 'README.md', 'README.zh.md']) {
  const source = await readFile(new URL(file, import.meta.url), 'utf8')
  await writeFile(join(output, file), file.endsWith('.md') ? source : source.replaceAll('pinfolio.invalid', origin.slice(8)), { flag: 'wx' })
}
