import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { supportedHostVersions } from '../client/compatibility.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const directory = path.join(root, 'dist-pack')
await mkdir(directory, { recursive: true })
const [packed] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', directory], { cwd: root, encoding: 'utf8' }))
assert.equal(packed.name, manifest.name)
assert.equal(packed.version, manifest.version)
const files = new Set(packed.files.map(file => file.path))
for (const required of ['lib/index.js', 'lib/bootstrap.sh', 'lib/bootstrap-runner.sh', 'client/client.js', 'client/slot-adapter.js', 'cordis.patch.yml', 'LICENSE', 'package.json']) {
  assert(files.has(required), `发布包缺少 ${required}`)
}
for (const file of files) {
  assert(!file.startsWith('.verification/') && !file.startsWith('node_modules/') && !file.startsWith('test/'), `发布包包含开发文件 ${file}`)
  assert(!/(^|\/)(config\.local\.json|remote-hosts\.json|\.env(?:\..*)?)$/.test(file), `发布包包含本地配置 ${file}`)
}
const asset = packed.filename
const tag = `v${manifest.version}`
const repository = process.env.GITHUB_REPOSITORY ?? 'Castleeee/dsh-remote-hosts'
const commit = process.env.GITHUB_SHA ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const checksum = createHash('sha256').update(await readFile(path.join(directory, asset))).digest('hex')
await writeFile(path.join(directory, 'SHA256SUMS'), `${checksum}  ${asset}\n`)
const url = `https://github.com/${repository}/releases/download/${tag}/${asset}`
await writeFile(path.join(directory, 'RELEASE_NOTES.md'), [
  `构建提交：\`${commit}\`。`, '',
  `适配本地 DSH **${supportedHostVersions.join('、')}**，本地 Node.js **≥24.9.0**，需要系统 OpenSSH。`, '',
  '在 DSH 插件管理界面添加以下安装地址，安装完成后重启目标 profile：', '',
  '```text', url, '```', '',
  '也可以下载 tgz 文件，在插件管理界面安装本地文件。Desktop profile 由桌面应用管理。', '',
  '安装包包含构建后的客户端及 Host 插件，包管理器会安装运行依赖。机器配置、SSH 密码和测试日志不包含在安装包内。', '',
  '连接远端前检查已有安装和 Linux 上运行中的官方 DSH。目标版本 `0.4.0-rc.1` 的服务复用原端口、进程和配置；无法取得认证信息时输入服务启动 URL。缺少 DSH 或启动所需 Node.js 时展示安装内容和版本，经确认后执行。', '',
  '远端 DSH 版本过旧时展示升级确认，包含新旧版本、程序目录和保留的 `DSH_HOME`。确认后才下载目标版本、停止插件托管的单个旧服务、切换并重启；拒绝不会修改远端。升级需要远端已有 Node.js ≥`24.9.0` 和 npm，多个运行服务或非插件托管的运行服务需先手动处理。', '',
  '远端工作区行可确认移除工作区注册，不删除远端文件夹或会话；目录已不存在时也可移除，会话进入“未分组”。会话面板的环境与目录可用性读取远端工作区环境和远端检查，不使用本机路径判断远端目录。', '',
  '远端会话按 DSH 0.4 的引用 facet 与模型目录契约适配，修复标题和输入框显示但对话区白屏的问题。远端模型目录和凭据来自远端 DSH，插件不会同步本机 API Key；远端未配置模型时会提示选择模型。', '',
  '每次推送 main 会重新发布当前 package.json 版本；同版本的 Release 和安装地址会更新至该次提交。',
  '目前主要在独立 Web lab 验收，Desktop 和仍待验证的行为见仓库 PROGRESS.md 与 ROADMAP.md。', '',
  'SHA256SUMS 提供安装包的 SHA-256 校验值。', '',
].join('\n'))
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `tag=${tag}\nasset=${asset}\n`)
console.log(JSON.stringify({ tag, asset, files: files.size, sha256: checksum, url }))
