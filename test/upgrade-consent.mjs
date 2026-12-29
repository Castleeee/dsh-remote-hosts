import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import { quote } from 'shell-quote'
import { chromium } from 'playwright-core'
import { createGateway } from '../lib/gateway.js'

const execute = promisify(execFile)
const root = new URL('../.verification/', import.meta.url)
await mkdir(root, { recursive:true })
const directory = await mkdtemp(new URL('upgrade-', root))
const user = `dshupgrade${randomBytes(3).toString('hex')}`
const home = `/home/${user}`
const base = `${home}/.local/share/dsh-remote-hosts`
const remoteDirectory = `/root/dsh-test/${user}`
const sshAlias = process.env.DSH_TEST_UPGRADE_SSH_ALIAS ?? 'root@jack-dirty-linux'
const oldApp = process.env.DSH_TEST_UPGRADE_OLD_APP ?? '/root/dsh-test/app'
const nodeSource = process.env.DSH_TEST_UPGRADE_NODE
assert(nodeSource, 'Set DSH_TEST_UPGRADE_NODE to a remote Node.js >=24.9 installation directory')
const temporaryLink = `upgrade-${randomBytes(3).toString('hex')}`
let gateway, browser, server, tunnel, userCreated = false, sshdStarted = false, oldPid, sshdPort, oldPort
const bridge = async (command, input) => {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-F',configFile,'-o','BatchMode=yes',temporaryLink,command], { stdio:['pipe','pipe','pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `SSH exited ${code}: ${command}`)))
    child.stdin.end(input)
  })
}
async function ssh(command, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-p','22','-o','BatchMode=yes',sshAlias,command], { stdio:['pipe','pipe','pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `SSH exited ${code}: ${command}`)))
    child.stdin.end(input)
  })
}
async function port() {
  const probe = net.createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const value = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return value
}
async function remotePort() {
  const value = await ssh(`python3 - <<'PY'\nimport socket\ns=socket.socket()\ns.bind(('127.0.0.1',0))\nprint(s.getsockname()[1])\ns.close()\nPY`)
  return Number(value.trim())
}
async function waitFor(condition, timeout = 30000, label = 'condition') {
  const deadline = Date.now() + timeout
  while (!await condition()) {
    assert(Date.now() < deadline, `${label} timed out`)
    await new Promise(resolve => setTimeout(resolve, 150))
  }
}
async function probeUser() {
  const source = await readFile(new URL('../lib/bootstrap.sh', import.meta.url), 'utf8')
  return JSON.parse((await bridge('sh -s -- probe', source)).trim())
}
async function version() {
  return JSON.parse(await ssh(quote(['cat',`${base}/app/node_modules/@deepseek-ai/dsh/package.json`]))).version
}
async function processAlive(pid) {
  try { await ssh(quote(['sh','-c',`test -d ${quote([`/proc/${pid}`])}`])); return true } catch { return false }
}
let configFile
try {
  await execute('ssh-keygen', ['-q','-t','ed25519','-N','','-f',`${directory}/key`])
  await ssh(quote(['mkdir','-m','700',remoteDirectory]))
  await ssh(quote(['ssh-keygen','-q','-t','ed25519','-N','','-f',`${remoteDirectory}/host-key`]))
  await ssh(quote(['useradd','-m','-s','/bin/sh',user]))
  userCreated = true
  await ssh('chpasswd', `${user}:${randomBytes(32).toString('hex')}\n`)
  await ssh(quote(['install','-d','-m','700','-o',user,'-g',user,`${home}/.ssh`]))
  await ssh(quote(['tee',`${home}/.ssh/authorized_keys`]), await readFile(`${directory}/key.pub`, 'utf8'))
  await ssh(quote(['chown',`${user}:${user}`,`${home}/.ssh/authorized_keys`]))
  sshdPort = await remotePort()
  const sshd = `Port ${sshdPort}\nListenAddress 127.0.0.1\nHostKey ${remoteDirectory}/host-key\nPidFile ${remoteDirectory}/sshd.pid\nPasswordAuthentication no\nPubkeyAuthentication yes\nUsePAM no\nAllowUsers ${user}\nAllowTcpForwarding yes\nPrintMotd no\nLogLevel ERROR\n`
  await ssh(quote(['tee',`${remoteDirectory}/sshd_config`]), sshd)
  await ssh(quote(['/usr/sbin/sshd','-f',`${remoteDirectory}/sshd_config`,'-E',`${remoteDirectory}/sshd.log`]))
  sshdStarted = true
  const forwarded = await port()
  tunnel = spawn('ssh', ['-p','22','-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-N','-L',`127.0.0.1:${forwarded}:127.0.0.1:${sshdPort}`,sshAlias], { stdio:'ignore' })
  await waitFor(() => new Promise(resolve => {
    const socket = net.connect(forwarded, '127.0.0.1')
    socket.once('connect', () => { socket.destroy();resolve(true) })
    socket.once('error', () => { socket.destroy();resolve(false) })
  }), 30000, 'SSH tunnel')
  configFile = `${directory}/config`
  await writeFile(configFile, `Host ${temporaryLink}\n HostName 127.0.0.1\n User ${user}\n Port ${forwarded}\n IdentityFile ${directory}/key\n IdentitiesOnly yes\n UserKnownHostsFile ${directory}/known_hosts\n StrictHostKeyChecking accept-new\n ServerAliveInterval 30\n`)
  await ssh(quote(['mkdir','-p',`${base}`]))
  await ssh(quote(['cp','-a',oldApp,`${base}/app`]))
  await ssh(quote(['cp','-a',nodeSource,`${base}/node`]))
  await ssh(quote(['chown','-R',`${user}:${user}`,home]))
  assert.equal(await version(), '0.2.2-rc.1')
  await ssh(quote(['sh','-c',`install -d -m 700 -o ${user} -g ${user} ${quote([`${home}/.dsh`])}`]))
  await ssh(quote(['sh','-c',`printf '%s' 'preserve-config-and-sessions' > ${quote([`${home}/.dsh/upgrade-marker`])} && chown ${user}:${user} ${quote([`${home}/.dsh/upgrade-marker`])}`]))
  oldPort = await remotePort()
  const launch = quote(['env',`HOME=${home}`,`DSH_HOME=${home}/.dsh`,`${base}/node/bin/node`,`${base}/app/node_modules/@deepseek-ai/dsh/lib/bin.js`,'--profile','web','--no-open','--port',String(oldPort)])
  oldPid = Number((await bridge(`cd ${quote([base])} && nohup ${launch} >${quote([`${base}/server.log`])} 2>&1 < /dev/null & echo $!`)).trim())
  await waitFor(async () => {
    try { return /https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?token=/.test(await ssh(quote(['cat',`${base}/server.log`]))) } catch { return false }
  }, 60000, 'old DSH startup')
  const before = await probeUser()
  assert.equal(before.discovery.runningDsh, true)
  assert.equal(before.discovery.runtime.version, '0.2.2-rc.1')
  assert.equal(before.discovery.runtime.pid, oldPid)
  assert.equal(before.discovery.runtime.home, `${home}/.dsh`)
  assert.deepEqual(before.discovery.services.map(service => service.pid), [oldPid])
  console.log('PASS: dedicated remote user runs the real official DSH 0.2.2-rc.1 service and a prepared DSH_HOME')

  gateway = createGateway({ hostsFile:`${directory}/hosts.json`, sshConfigFile:configFile }, { info(){},warn(){} })
  await gateway.start()
  const gatewayUrl = `http://127.0.0.1:${gateway.status().gatewayPort}`
  const module = await readFile(new URL('../client/host-manager.js', import.meta.url), 'utf8')
  server = http.createServer((req, res) => {
    if (req.url === '/host-manager.js') {res.setHeader('content-type','text/javascript');res.end(module);return}
    res.setHeader('content-type','text/html')
    res.end(`<html><body><script type="module">import {openSshManager} from '/host-manager.js';window.manager=openSshManager({gateway:'${gatewayUrl}',mark:'data-dsh-remote-hosts',close:()=>{window.manager.dispose();window.manager.remove()},connected:()=>{}})</script></body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  browser = await chromium.launch({ executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless:true })
  const page = await browser.newPage()
  page.setDefaultTimeout(60000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${server.address().port}`)
  const confirmation = page.getByRole('group', { name:'升级确认' })
  const connect = () => page.getByRole('button', { name:'连接', exact:true }).click()
  const management = async payload => {
    const response = await fetch(`${gatewayUrl}/manage/ssh`, {method:payload ? 'POST':'GET',headers:payload && {'content-type':'application/json'},body:payload && JSON.stringify(payload)})
    const result = await response.json()
    return {response,result}
  }

  await connect()
  await confirmation.waitFor()
  const details = await confirmation.innerText()
  assert(details.includes('0.2.2-rc.1'))
  assert(details.includes('0.4.0-rc.1'))
  assert(details.includes(`${home}/.dsh`))
  assert(details.includes('保留'))
  assert(details.includes('升级并连接'))
  assert(details.includes('暂不升级'))
  let current = await management()
  assert.equal(current.result.operations.at(-1).phase, 'awaiting-upgrade')
  assert.equal(current.result.operations.at(-1).upgrade.fromVersion, '0.2.2-rc.1')
  assert.equal(current.result.operations.at(-1).upgrade.running, true)
  assert(!JSON.stringify(current.result).includes('token'))
  assert.equal(await version(), '0.2.2-rc.1')
  assert.equal(await processAlive(oldPid), true)
  assert.equal(gateway.status().hosts.length, 0)
  const staging = await ssh(`find ${quote([base])} -maxdepth 1 \\( -name 'install-*' -o -name 'upgrade-*' \\) -print`)
  assert.equal(staging.trim(), '')
  const confirmationId = current.result.operations.at(-1).upgrade.id
  const stale = await management({action:'confirm-upgrade',id:current.result.operations.at(-1).id,confirmationId:'expired',accepted:true})
  assert.equal(stale.response.status, 400)
  assert.equal(await version(), '0.2.2-rc.1')
  assert.equal(gateway.status().hosts.length, 0)
  console.log('PASS: outdated detection shows both versions and the preserved DSH_HOME; stale confirmation cannot start an upgrade')

  await confirmation.getByRole('button', { name:'暂不升级' }).click()
  await page.getByRole('status').filter({ hasText:'已暂不升级，远端未修改' }).waitFor()
  assert.equal(await confirmation.isVisible(), false)
  assert.equal(await version(), '0.2.2-rc.1')
  assert.equal(await processAlive(oldPid), true)
  assert.equal(gateway.status().hosts.length, 0)
  assert.equal((await ssh(`find ${quote([base])} -maxdepth 1 \\( -name 'install-*' -o -name 'upgrade-*' \\) -print`)).trim(), '')
  console.log('PASS: declining the upgrade leaves the remote installation and service untouched and does not connect')

  await connect()
  await confirmation.waitFor()
  assert.equal(await confirmation.getByRole('button',{name:'升级并连接'}).isVisible(), true)
  await confirmation.getByRole('button', { name:'升级并连接' }).click()
  await page.getByRole('status').filter({ hasText:'已连接 upgrade-' }).waitFor({ timeout:600000 })
  const host = gateway.status().hosts[0]
  assert.equal(host.auth, 'ok')
  assert.equal(host.remoteVersion, '0.4.0-rc.1')
  assert.equal(host.versionStatus, 'current')
  assert.notEqual(host.remotePort, oldPort)
  const after = await probeUser()
  assert.equal(after.discovery.runningDsh, true)
  assert.equal(after.discovery.runtime.version, '0.4.0-rc.1')
  assert.notEqual(after.discovery.runtime.pid, oldPid)
  assert.equal(after.discovery.runtime.home, `${home}/.dsh`)
  assert.equal(await processAlive(oldPid), false)
  assert.equal(await version(), '0.4.0-rc.1')
  assert.equal((await ssh(quote(['cat',`${home}/.dsh/upgrade-marker`]))).trim(), 'preserve-config-and-sessions')
  assert.equal((await ssh(`find ${quote([base])} -maxdepth 1 \\( -name 'install-*' -o -name 'upgrade-*' \\) -print`)).trim(), '')
  current = await management()
  assert(!JSON.stringify(current.result).includes('token'))
  const response = await fetch(`${gatewayUrl}/host/${host.id}/api/session/list`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:randomUUID(),method:'session/list',payload:{args:{_request:{}}}})})
  assert.equal((await response.json()).result.ok, true)
  assert.deepEqual(errors, [])
  console.log('PASS: confirming the upgrade downloads official DSH 0.4.0-rc.1, restarts the managed service on the preserved DSH_HOME, reconnects, and reports the new version')
} finally {
  await browser?.close()
  gateway?.stop()
  tunnel?.kill('SIGTERM')
  if (server) await new Promise(resolve => server.close(resolve))
  if (userCreated) {
    await ssh(quote(['pkill','-KILL','-u',user])).catch(() => {})
    try { await waitFor(async () => (await ssh(`ps -u ${quote([user])} -o pid= | wc -l`)).trim() === '0', 10000, 'test user process cleanup') } catch {}
    await ssh(quote(['userdel','-r',user])).catch(error => console.error(error.message))
  }
  if (sshdStarted) await ssh(`if test -f ${quote([`${remoteDirectory}/sshd.pid`])}; then kill "$(cat ${quote([`${remoteDirectory}/sshd.pid`])})"; fi`).catch(() => {})
  await ssh(quote(['rm','-rf',remoteDirectory])).catch(() => {})
  await rm(directory, { recursive:true,force:true })
}
