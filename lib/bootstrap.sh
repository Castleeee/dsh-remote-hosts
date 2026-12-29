set -eu
umask 077
base="$HOME/.local/share/dsh-remote-hosts"
dsh_version=0.4.0-rc.1
node_version=24.20.0
inspection_node=
inspectable_node() {
  "$1" -e 'process.exit(Number(process.versions.node.split(".")[0])>=20 ? 0 : 1)' >/dev/null 2>&1
}
if command -v node >/dev/null 2>&1 && inspectable_node "$(command -v node)"; then inspection_node=$(command -v node); fi
usable_node() {
  command -v node >/dev/null 2>&1 && node -e 'const [major,minor]=process.versions.node.split(".").map(Number);process.exit(major>24 || major===24 && minor>=9 ? 0 : 1)' >/dev/null 2>&1
}
if ! usable_node; then
  for candidate in "$HOME"/.nvm/versions/node/*/bin "$base/node/bin"; do
    if [ -z "$inspection_node" ] && [ -x "$candidate/node" ] && inspectable_node "$candidate/node"; then inspection_node="$candidate/node"; fi
    if [ -x "$candidate/node" ] && PATH="$candidate:$PATH" usable_node; then
      PATH="$candidate:$PATH"; export PATH; break
    fi
  done
fi
# 非交互 SSH 不加载用户的 Node.js 初始化脚本。
if ! usable_node && [ -d /proc ]; then
  for process_id in $(ps -u "$(id -u)" -o pid=); do
    candidate=$(readlink "/proc/$process_id/exe" 2>/dev/null || true)
    case "$candidate" in
      */node) candidate=${candidate%/node}
        if [ -z "$inspection_node" ] && inspectable_node "$candidate/node"; then inspection_node="$candidate/node"; fi
        if PATH="$candidate:$PATH" usable_node; then PATH="$candidate:$PATH"; export PATH; break; fi ;;
    esac
  done
fi
install_node=false
if ! usable_node; then install_node=true; fi
node_ready=false
if [ "$install_node" = false ]; then node_ready=true; fi
npm_ready=false
if command -v npm >/dev/null 2>&1; then npm_ready=true; fi
if [ "$install_node" = false ]; then inspection_node=$(command -v node); fi
export DSH_REMOTE_BASE="$base"
export DSH_REMOTE_TARGET="$dsh_version"
discovery='{"installDsh":true,"runningDsh":false}'
if [ -n "$inspection_node" ]; then
  discovery=$("$inspection_node" --input-type=module <<'DSH_DISCOVER'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
const missing = error => ['ENOENT','EACCES','EPERM','ESRCH','ENOTDIR'].includes(error.code)
async function optional(operation) {
  try { return await operation() } catch (error) { if (!missing(error)) throw error }
}
async function installation(executable) {
  const file = await optional(() => realpath(executable))
  if (!file) return
  let directory = path.dirname(file)
  while (directory !== path.dirname(directory)) {
    const contents = await optional(() => readFile(path.join(directory,'package.json'),'utf8'))
    if (contents) {
      const manifest = JSON.parse(contents)
      if (manifest.name === '@deepseek-ai/dsh') return {executable:file,version:manifest.version}
    }
    directory = path.dirname(directory)
  }
}
const active = []
const installs = []
const processes = await optional(() => readdir('/proc')) ?? []
for (const pid of processes.filter(name => /^\d+$/.test(name))) {
  const directory = `/proc/${pid}`
  const owner = await optional(() => stat(directory))
  if (owner?.uid !== process.getuid()) continue
  const raw = await optional(() => readFile(`${directory}/cmdline`,'utf8'))
  const args = raw?.split('\0').filter(Boolean)
  if (!args || !/^(node|nodejs)$/.test(path.basename(args[0] ?? '')) || !args[1]) continue
  if (!/(?:^|\/)(?:dsh|bin\.js)$/.test(args[1])) continue
  const environment = await optional(() => readFile(`${directory}/environ`,'utf8'))
  const values = Object.fromEntries((environment ?? '').split('\0').filter(Boolean).map(entry => {const index=entry.indexOf('=');return [entry.slice(0,index),entry.slice(index+1)]}))
  if (values.HOME !== process.env.HOME) continue
  const cwd = await optional(() => realpath(`${directory}/cwd`))
  if (!cwd) continue
  const app = await installation(path.resolve(cwd,args[1]))
  if (!app) continue
  const home = path.resolve(cwd,values.DSH_HOME || path.join(values.HOME,'.dsh'))
  installs.push({...app,home})
  const options = args.slice(2)
  if (options[0] !== 'web' && !(options[0] === '--profile' && options[1] === 'web')) continue
  const index = options.indexOf('--port')
  const port = Number(index >= 0 ? options[index+1] : options.find(value => value.startsWith('--port='))?.slice(7))
  active.push({...app,home,pid:Number(pid),port:Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined})
}
const candidates = process.env.PATH.split(path.delimiter).map(directory => path.join(directory,'dsh'))
candidates.push(path.join(process.env.DSH_REMOTE_BASE,'app/node_modules/.bin/dsh'))
for (const executable of candidates) {
  const app = await installation(executable)
  if (app && !installs.some(value => value.executable === app.executable)) installs.push({...app,home:process.env.DSH_HOME || path.join(process.env.HOME,'.dsh')})
}
const selected = active.length ? active : [...installs].sort((left,right) => Number(right.version === process.env.DSH_REMOTE_TARGET) - Number(left.version === process.env.DSH_REMOTE_TARGET))
async function authenticated(endpoint) {
  if (!Number.isInteger(endpoint?.port) || endpoint.port < 1 || endpoint.port > 65535 || typeof endpoint.token !== 'string') return false
  if (!active.some(service => service.port === endpoint.port)) return false
  try {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}/?token=${encodeURIComponent(endpoint.token)}`,{redirect:'manual',signal:AbortSignal.timeout(3000)})
    await response.body?.cancel()
    return response.headers.getSetCookie().some(cookie => cookie.startsWith('dsh-auth-'))
  } catch (error) { if (error.name !== 'TimeoutError' && !error.cause?.code?.startsWith('ECONN')) throw error; return false }
}
let endpoint
const state = await optional(() => readFile(path.join(process.env.DSH_REMOTE_BASE,'server.json'),'utf8'))
if (state) {
  const saved = JSON.parse(state)
  if (await authenticated(saved)) endpoint = {port:saved.port,token:saved.token}
}
for (const service of active.length === 1 ? active : []) {
  if (endpoint) break
  const log = await optional(() => realpath(`/proc/${service.pid}/fd/1`))
  if (!log) continue
  const info = await optional(() => stat(log))
  if (!info?.isFile() || info.size > 4*1024*1024) continue
  const contents = await optional(() => readFile(log,'utf8'))
  for (const match of (contents ?? '').matchAll(/https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)\/\?token=([\w-]+)/g)) {
    const found = {port:Number(match[1]),token:match[2]}
    if (await authenticated(found)) {endpoint=found;break}
  }
}
console.log(JSON.stringify({installDsh:!selected.length,runningDsh:Boolean(active.length),services:active,runtime:selected[0],nodeExecutable:process.execPath,nodeVersion:process.versions.node,endpoint}))
DSH_DISCOVER
  )
fi
install_dsh=true
case "$discovery" in *'"installDsh":false'*) install_dsh=false ;; esac
case "$discovery" in *'"runningDsh":true'*) install_node=false ;; esac
export DSH_REMOTE_DISCOVERY="$discovery"
if [ "$install_dsh" = true ] && [ "$install_node" = false ] && ! command -v npm >/dev/null 2>&1; then
  echo '已有 Node.js，但没有 npm；请为该运行环境安装 npm 后重新连接。' >&2; exit 1
fi
if [ "${1:-prepare}" = probe ]; then
  existing_node=null
  if [ -n "$inspection_node" ]; then existing_node=$("$inspection_node" -p 'JSON.stringify(process.versions.node)'); fi
  printf '{"dshVersion":"%s","nodeVersion":"%s","installDsh":%s,"installNode":%s,"nodeReady":%s,"npmReady":%s,"existingNode":%s,"discovery":%s}\n' "$dsh_version" "$node_version" "$install_dsh" "$install_node" "$node_ready" "$npm_ready" "$existing_node" "$discovery"
  exit 0
fi
action="${1:-prepare}"
if [ "$action" = upgrade-download ] || [ "$action" = upgrade-switch ]; then
  target="${2:-}"
  upgrade_id="${3:-}"
  [ "$target" = "$dsh_version" ] || { echo "只能升级到插件指定的 DSH $dsh_version。" >&2; exit 1; }
  case "$upgrade_id" in ''|*[!A-Za-z0-9-]*) echo '升级标识无效' >&2; exit 1 ;; esac
  [ "${4:-false}" = true ] || { echo '尚未确认升级，未修改远端。' >&2; exit 1; }
  if [ "$node_ready" != true ] || [ -z "$inspection_node" ]; then
    echo '升级远端 DSH 需要 Node.js ≥24.9.0 和 npm，当前运行环境不满足。' >&2
    exit 1
  fi
  PATH="$(dirname "$inspection_node"):$PATH"; export PATH
  mkdir -p "$base"
  upgrade="$base/upgrade-$upgrade_id"
  if [ "$action" = upgrade-download ]; then
    if ! command -v npm >/dev/null 2>&1; then
      echo '当前 Node.js 运行环境没有 npm，无法升级远端 DSH。' >&2
      exit 1
    fi
    stage="$base/install-$$"
    trap 'rm -rf "$stage"' EXIT
    mkdir -p "$stage/app"
    npm install --prefix "$stage/app" --no-audit --no-fund "@deepseek-ai/dsh@$dsh_version" >&2
    "$inspection_node" -e 'const manifest=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));if(manifest.name!=="@deepseek-ai/dsh"||manifest.version!==process.argv[2])process.exit(1)' "$stage/app/node_modules/@deepseek-ai/dsh/package.json" "$dsh_version" || {
      echo "安装完成的 DSH 版本与目标 $dsh_version 不一致。" >&2
      exit 1
    }
    rm -rf "$upgrade"
    mkdir -p "$upgrade"
    mv "$stage/app" "$upgrade/app"
    printf '%s\n' "$upgrade/app"
    exit 0
  fi
  "$inspection_node" -e 'const manifest=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));if(manifest.name!=="@deepseek-ai/dsh"||manifest.version!==process.argv[2])process.exit(1)' "$upgrade/app/node_modules/@deepseek-ai/dsh/package.json" "$dsh_version" || {
    echo "待切换的 DSH 升级包缺失或版本不符，请重新连接并确认升级。" >&2
    exit 1
  }
  export DSH_REMOTE_UPGRADE_ID="$upgrade_id"
  export DSH_REMOTE_UPGRADE_TARGET="$dsh_version"
  export DSH_REMOTE_UPGRADE_NODE="$inspection_node"
  "$inspection_node" --input-type=module <<'DSH_UPGRADE'
import { readFile, writeFile, rename, rm } from 'node:fs/promises'
import { existsSync, openSync, closeSync } from 'node:fs'
import { spawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'

const base = process.env.DSH_REMOTE_BASE
const id = process.env.DSH_REMOTE_UPGRADE_ID
const target = process.env.DSH_REMOTE_UPGRADE_TARGET
const nodeExecutable = process.env.DSH_REMOTE_UPGRADE_NODE
const app = path.join(base, 'app')
const staging = path.join(base, `upgrade-${id}`)
const stagedApp = path.join(staging, 'app')
const previous = path.join(staging, 'previous-app')
const stateFile = path.join(base, 'server.json')
const log = path.join(base, 'server.log')
const discovery = JSON.parse(process.env.DSH_REMOTE_DISCOVERY)
const services = Array.isArray(discovery.services) ? discovery.services : []
const runtime = discovery.runtime
const home = runtime?.home ?? process.env.DSH_HOME ?? path.join(process.env.HOME, '.dsh')
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
const under = (child, parent) => {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}
const alive = pid => {
  try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' }
}

const appServices = services.filter(service => under(service.executable, app))
if (services.length !== appServices.length || appServices.length > 1) {
  throw new Error('检测到多个或不归当前安装管理的 DSH 服务，本次未停止服务或修改安装；请先手动停止其他服务后重试。')
}

async function stopService(service) {
  if (!service || !Number.isInteger(service.pid) || service.pid <= 1) return
  if (!alive(service.pid)) return
  const raw = await readFile(`/proc/${service.pid}/cmdline`, 'utf8').catch(() => undefined)
  if (raw === undefined) throw new Error('无法确认旧 DSH 进程身份，本次未停止服务或修改安装。')
  const args = raw.split('\0').filter(Boolean)
  if (!args.some(argument => argument.includes('@deepseek-ai/dsh') && under(argument, app))) {
    throw new Error('旧 DSH 进程与探测结果不一致，本次未停止服务或修改安装。')
  }
  let group = false
  try {
    const processStat = await readFile(`/proc/${service.pid}/stat`, 'utf8')
    group = Number(processStat.slice(processStat.lastIndexOf(')') + 2).split(' ')[2]) === service.pid
  } catch {}
  const signal = name => {
    try { group ? process.kill(-service.pid, name) : process.kill(service.pid, name) } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  signal('SIGTERM')
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (!alive(service.pid)) return
    await sleep(500)
  }
  signal('SIGKILL')
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!alive(service.pid)) return
    await sleep(250)
  }
  throw new Error('旧 DSH 服务未能停止，本次未修改安装。')
}

async function freePort() {
  const probe = net.createServer()
  await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve) })
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}

async function startDsh(executable) {
  await rm(stateFile, { force: true })
  const port = await freePort()
  const descriptor = openSync(log, 'w', 0o600)
  let child
  try {
    child = spawn(nodeExecutable, [executable, '--profile', 'web', '--no-open', '--port', String(port)], {
      cwd: base,
      detached: true,
      stdio: ['ignore', descriptor, descriptor],
      env: { ...process.env, DSH_HOME: home },
    })
  } finally {
    closeSync(descriptor)
  }
  child.on('error', () => {})
  child.unref()
  const deadline = Date.now() + 90000
  try {
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`远端 DSH 启动后退出（${child.exitCode ?? child.signalCode}）。请检查 ${base}/server.log`)
      }
      let contents = ''
      try { contents = await readFile(log, 'utf8') } catch {}
      const match = contents.match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?token=([\w-]+)/)
      if (match) {
        const token = match[1]
        try {
          const response = await fetch(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`, { redirect: 'manual', signal: AbortSignal.timeout(3000) })
          await response.body?.cancel()
          if (response.headers.getSetCookie().some(cookie => cookie.startsWith('dsh-auth-'))) {
            await writeFile(stateFile, JSON.stringify({ port, token }), { mode: 0o600 })
            return { port, token }
          }
        } catch {}
      }
      await sleep(250)
    }
    throw new Error(`远端 DSH 启动超时，请检查 ${base}/server.log`)
  } catch (error) {
    try { process.kill(-child.pid, 'SIGTERM') } catch {}
    throw error
  }
}

let hadApp = false
let installed = false
let stopped = false
try {
  if (appServices.length === 1) {
    await stopService(appServices[0])
    stopped = true
  }
  await rm(previous, { recursive: true, force: true })
  if (existsSync(app)) {
    await rename(app, previous)
    hadApp = true
  }
  try {
    await rename(stagedApp, app)
    installed = true
  } catch (error) {
    if (hadApp) {
      await rename(previous, app)
      hadApp = false
    }
    throw error
  }
  const executable = path.join(app, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
  if (!existsSync(executable)) throw new Error(`升级包缺少 ${executable}`)
  const manifest = JSON.parse(await readFile(path.join(app, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8'))
  if (manifest.version !== target) throw new Error(`远端 DSH 升级包版本为 ${manifest.version}，不是预期 ${target}`)
  const endpoint = await startDsh(executable)
  try { await rm(staging, { recursive: true, force: true }) } catch {}
  console.log(JSON.stringify(endpoint))
} catch (error) {
  let rollback = ''
  try {
    if (installed) {
      await rm(app, { recursive: true, force: true })
      installed = false
    }
    if (hadApp) {
      await rename(previous, app)
      hadApp = false
    }
    try { await rm(staging, { recursive: true, force: true }) } catch {}
    if (stopped) {
      const oldExecutable = appServices[0]?.executable ?? path.join(app, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
      await startDsh(oldExecutable)
      rollback = ' 已恢复旧版 DSH 服务。'
    }
  } catch (rollbackError) {
    rollback = ` 自动恢复旧版失败：${rollbackError.message}。请检查 ${base}/server.log 后手动处理。`
  }
  console.error(`升级远端 DSH 失败：${error.message}.${rollback}`)
  process.exit(1)
}
DSH_UPGRADE
  exit 0
fi
case "$discovery" in *'"runningDsh":true'*)
  "$inspection_node" -e 'const result=JSON.parse(process.env.DSH_REMOTE_DISCOVERY);if(result.endpoint)console.log(JSON.stringify(result.endpoint));else {console.error("远端已有运行中的 DSH，请使用该服务的认证 URL 连接。");process.exit(1)}'
  exit 0 ;;
esac
if [ "$action" != prepare ]; then echo '未知远端准备操作' >&2; exit 1; fi
if { [ "$install_node" = true ] && [ "${2:-false}" != true ]; } || { [ "$install_dsh" = true ] && [ "${3:-false}" != true ]; }; then
  echo '远端需要安装 DSH 或运行环境，请重新连接并确认安装。' >&2
  exit 1
fi
mkdir -p "$base"
stage="$base/install-$$"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage"
if [ "$install_node" = true ]; then
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) platform=linux-x64 ;;
    Linux-aarch64) platform=linux-arm64 ;;
    *) echo '此机器需要预先安装 Node.js ≥24.9.0 和 npm。' >&2; exit 1 ;;
  esac
  mkdir -p "$stage/download"
  cd "$stage/download"
  curl -fsSLO "https://nodejs.org/dist/v$node_version/SHASUMS256.txt"
  archive=$(awk -v suffix="-$platform.tar.xz" 'index($2,suffix) && substr($2,length($2)-length(suffix)+1)==suffix {print $2; exit}' SHASUMS256.txt)
  test -n "$archive"
  curl -fsSLO "https://nodejs.org/dist/v$node_version/$archive"
  awk -v archive="$archive" '$2==archive { print }' SHASUMS256.txt | sha256sum -c - >&2
  mkdir -p "$stage/node"
  tar -xJf "$archive" --strip-components=1 -C "$stage/node"
  rm "$archive" SHASUMS256.txt
  if [ -e "$base/node" ]; then mv "$base/node" "$stage/previous-node"; fi
  mv "$stage/node" "$base/node"
  PATH="$base/node/bin:$PATH"; export PATH
fi
if [ "$install_dsh" = true ]; then
  npm install --prefix "$stage/app" --no-audit --no-fund "@deepseek-ai/dsh@$dsh_version" >&2
  if [ -e "$base/app" ]; then mv "$base/app" "$stage/previous-app"; fi
  mv "$stage/app" "$base/app"
fi
cd "$base"
node --input-type=module <<'DSH_NODE'
import { readFile, writeFile } from 'node:fs/promises'
import { openSync, closeSync } from 'node:fs'
import { spawn } from 'node:child_process'
import net from 'node:net'
const base = process.env.DSH_REMOTE_BASE
const runtime = JSON.parse(process.env.DSH_REMOTE_DISCOVERY).runtime
const log = `${base}/server.log`
const stateFile = `${base}/server.json`
let existing
try { existing = JSON.parse(await readFile(stateFile, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
if (existing) {
  try {
    const response = await fetch(`http://127.0.0.1:${existing.port}/?token=${encodeURIComponent(existing.token)}`, {redirect:'manual',signal:AbortSignal.timeout(3000)})
    if (response.headers.getSetCookie().some(cookie => cookie.startsWith('dsh-auth-'))) { console.log(JSON.stringify(existing)); process.exit(0) }
  } catch (error) { if (error.name !== 'TimeoutError' && !error.cause?.code?.startsWith('ECONN')) throw error }
}
const probe = net.createServer()
await new Promise((resolve,reject) => {probe.once('error',reject);probe.listen(0,'127.0.0.1',resolve)})
const port = probe.address().port
await new Promise(resolve => probe.close(resolve))
const descriptor = openSync(log,'w',0o600)
const child = spawn(process.execPath, [runtime?.executable ?? `${base}/app/node_modules/.bin/dsh`,'--profile','web','--no-open','--port',String(port)], {detached:true,stdio:['ignore',descriptor,descriptor],env:{...process.env,DSH_HOME:runtime?.home ?? process.env.DSH_HOME ?? `${process.env.HOME}/.dsh`}})
closeSync(descriptor)
child.on('error', error => { console.error(error.message);process.exit(1) })
child.unref()
const deadline = Date.now()+90000
while (Date.now()<deadline) {
  const contents = await readFile(log,'utf8')
  const match = contents.match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?token=([\w-]+)/)
  if (match) {
    const result = {port,token:match[1]}
    await writeFile(stateFile,JSON.stringify(result),{mode:0o600})
    console.log(JSON.stringify(result));process.exit(0)
  }
  await new Promise(resolve => setTimeout(resolve,250))
}
throw new Error('远端 DSH 启动超时，请检查 ~/.local/share/dsh-remote-hosts/server.log')
DSH_NODE
