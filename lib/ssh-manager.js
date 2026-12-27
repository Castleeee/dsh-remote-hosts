import { randomUUID, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { quote } from 'shell-quote'
import { addSshHost, defaultConfigFile, effectiveSshConfig, listSshHosts } from './ssh-config.js'

export function createSshManager({ directory, gatewayPort, configFile = defaultConfigFile, findHost, connectionStatus, connectHost, disconnectHost }) {
  const operations = new Map()
  const disconnecting = new Set()
  const launcher = path.join(directory, 'ssh-askpass')
  const challenges = new Map()
  let stopped = false

  async function start() {
    await mkdir(directory, {recursive:true,mode:0o700})
    await writeFile(launcher, `#!/bin/sh\nexec ${quote([process.execPath, fileURLToPath(new URL('askpass.mjs', import.meta.url))])} "$@"\n`, {mode:0o700})
    await chmod(launcher,0o700)
  }

  function snapshot(operation) {
    return { id:operation.id, alias:operation.alias, phase:operation.phase, error:operation.error, hostId:operation.hostId, installation:operation.installation && { id:operation.installation.id, ...operation.installation.plan }, prompt:operation.prompt && { id:operation.prompt.id, text:operation.prompt.text, secret:operation.prompt.secret,kind:operation.prompt.kind } }
  }

  function environment(operation) {
    const port = typeof gatewayPort === 'function' ? gatewayPort() : gatewayPort
    return {...process.env,SSH_ASKPASS:launcher,SSH_ASKPASS_REQUIRE:'force',DISPLAY:process.env.DISPLAY || 'dsh:0',DSH_SSH_GATEWAY:`http://127.0.0.1:${port}`,DSH_SSH_CHALLENGE:operation.secret}
  }

  function run(operation, args, input, controlled = false) {
    operation.controller.signal.throwIfAborted()
    return new Promise((resolve,reject) => {
      const child = spawn('ssh', [...(configFile === defaultConfigFile ? [] : ['-F',configFile]),...args], {env:environment(operation),stdio:['pipe','pipe','pipe'],signal:controlled ? undefined : operation.controller.signal})
      let cancelDeadline
      const abort = () => {
        child.stdin.end('cancel\n')
        cancelDeadline = setTimeout(() => child.kill('SIGTERM'),5000)
      }
      if (controlled) operation.controller.signal.addEventListener('abort',abort,{once:true})
      let stdout = ''
      let stderr = ''
      child.stdout.on('data',chunk => {stdout += chunk; if (stdout.length > 1024*1024) child.kill()})
      child.stderr.on('data',chunk => {stderr = (stderr+chunk).slice(-6000)})
      child.on('error',reject)
      child.on('close',code => {clearTimeout(cancelDeadline);operation.controller.signal.removeEventListener('abort',abort);child.stdin.destroy();code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `SSH 已退出（${code}）`))})
      child.stdin.on('error',error => {if (error.code !== 'EPIPE') reject(error)})
      if (!controlled) child.stdin.end(input)
    })
  }

  function begin(alias) {
    if (stopped) throw new Error('SSH 管理已停止')
    if (disconnecting.has(alias)) throw new Error('此机器正在断开连接')
    if ([...operations.values()].some(op => op.alias === alias && !['ready','failed','cancelled'].includes(op.phase))) throw new Error('此机器正在连接')
    const operation = {id:randomUUID(),secret:randomBytes(32).toString('hex'),alias,phase:'connecting',controller:new AbortController()}
    operations.set(operation.id,operation)
    const deadline=setTimeout(() => {operation.timedOut=true;operation.controller.abort()},10*60*1000)
    operation.finished = (async () => {
      const effective = await effectiveSshConfig(alias,configFile)
      const existing = findHost(alias,effective)
      let endpoint = existing && {port:existing.remotePort,token:existing.token}
      if (!endpoint?.token) {
        operation.phase = 'checking'
        const script = await readFile(new URL('bootstrap.sh',import.meta.url),'utf8')
        const {discovery, ...plan} = JSON.parse((await run(operation,[alias,'sh -s -- probe'],script)).trim())
        if (typeof plan.installNode !== 'boolean' || typeof plan.installDsh !== 'boolean' || typeof plan.dshVersion !== 'string' || typeof plan.nodeVersion !== 'string') throw new Error('远端返回了无效的安装计划')
        if (discovery?.runningDsh) {
          endpoint = discovery.endpoint
          if (!endpoint) {
            operation.phase = 'awaiting-url'
            const answer = await prompt(operation, {text:'已发现运行中的 DSH。请粘贴该服务启动时显示的完整 URL（包含 ?token=）；通过 SSH 连接已有服务，无需安装或重启。',secret:true,kind:'dsh-url'})
            let url
            try { url = new URL(answer) } catch { throw new Error('请输入 DSH 启动时显示的完整 URL') }
            const port = Number(url.port || 80)
            if (url.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.hash || url.searchParams.getAll('token').length !== 1 || !url.searchParams.get('token')) throw new Error('需要远端 DSH 的本机 HTTP 地址和 token；连接将通过 SSH 转发')
            const knownPorts = discovery.services.map(service => service.port)
            if (knownPorts.every(Boolean) && !knownPorts.includes(port)) throw new Error('URL 端口与检测到的 DSH 服务不一致')
            endpoint = {port,token:url.searchParams.get('token')}
            const authenticate = `const endpoint=${JSON.stringify(endpoint)};
const response=await fetch('http://127.0.0.1:'+endpoint.port+'/?token='+encodeURIComponent(endpoint.token),{redirect:'manual',signal:AbortSignal.timeout(5000)});
await response.body?.cancel();
if(!response.headers.getSetCookie().some(value=>value.startsWith('dsh-auth-'))){console.error('DSH 认证地址无效或已过期，请重新取得当前服务的启动 URL');process.exit(1)}`
            await run(operation,[alias,quote([discovery.nodeExecutable,'--input-type=module'])],authenticate)
          }
        } else {
          if (plan.installNode || plan.installDsh) {
            operation.phase = 'awaiting-installation'
            const accepted = await confirmInstallation(operation, plan)
            if (!accepted) { operation.installationRejected = true; throw new Error('已拒绝安装，未连接') }
          }
          operation.controller.signal.throwIfAborted()
          operation.background = true
          operation.phase = plan.installNode || plan.installDsh ? 'installing' : 'preparing'
          const runner = await readFile(new URL('bootstrap-runner.sh',import.meta.url),'utf8')
          const command = quote(['sh','-c',runner,'sh',`${script}\n`, 'prepare',String(plan.installNode),String(plan.installDsh)])
          endpoint = JSON.parse((await run(operation,[alias,command],undefined,true)).trim())
        }
        if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 || typeof endpoint.token !== 'string' || !endpoint.token) throw new Error('远端 DSH 返回了无效的连接信息')
      }
      operation.phase = 'connecting'
      const host = await connectHost(alias,endpoint,existing,environment(operation),operation.controller.signal)
      operation.hostId = host.id
      operation.phase = 'ready'
    })().catch(error => {operation.error = operation.timedOut ? 'SSH 连接准备超时' : operation.controller.signal.aborted ? operation.cancelMessage || '连接已取消' : error.message;operation.phase = operation.controller.signal.aborted || operation.installationRejected ? 'cancelled' : 'failed'}).finally(() => {
      clearTimeout(deadline)
      if (operation.prompt) {operation.prompt.reject(new Error('连接已结束'));challenges.delete(operation.prompt.id);operation.prompt = undefined}
      // 密码只存在于单次认证请求中。
      if (operation.phase !== 'ready') operation.secret = undefined
    })
    return snapshot(operation)
  }

  function confirmInstallation(operation, plan) {
    operation.controller.signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const abort = () => settle(undefined, new Error('连接已取消'))
      const settle = (accepted, error) => {
        operation.controller.signal.removeEventListener('abort', abort)
        operation.installation = undefined
        error ? reject(error) : resolve(accepted)
      }
      operation.installation = { id:randomUUID(), plan, resolve:accepted => settle(accepted) }
      operation.controller.signal.addEventListener('abort', abort, { once:true })
    })
  }

  function prompt(operation, {text,secret,kind}) {
    operation.controller.signal.throwIfAborted()
    if (operation.prompt) throw new Error('正在等待上一个认证请求')
    return new Promise((resolve,reject) => {
      const prompt = {id:randomUUID(),text,secret,kind,resolve,reject}
      operation.prompt = prompt
      challenges.set(prompt.id,operation)
      const timeout = setTimeout(() => settle(undefined,new Error('认证输入超时')),180000)
      const abort = () => settle(undefined,new Error('连接已取消'))
      const settle = (answer,error) => {
        clearTimeout(timeout)
        operation.controller.signal.removeEventListener('abort',abort)
        challenges.delete(prompt.id)
        if (operation.prompt === prompt) operation.prompt = undefined
        error ? reject(error) : resolve(answer)
      }
      prompt.resolve = answer => settle(answer)
      prompt.reject = error => settle(undefined,error)
      operation.controller.signal.addEventListener('abort',abort,{once:true})
    })
  }

  async function askpass(secret, body) {
    const operation = [...operations.values()].find(item => item.secret === secret && secret)
    if (!operation || operation.controller.signal.aborted) throw new Error('认证请求已失效')
    return prompt(operation, {text:String(body.prompt ?? 'SSH 认证'),secret:body.hint !== 'confirm'})
  }

  async function action(body) {
    if (body.action === 'add') return {alias:await addSshHost(body.command,configFile)}
    if (body.action === 'connect') {
      const hosts = await listSshHosts(configFile)
      if (!hosts.some(host => host.alias === body.alias)) throw new Error('SSH 配置中没有此机器，请刷新列表')
      return {operation:begin(body.alias)}
    }
    if (body.action === 'disconnect') {
      if (typeof body.alias !== 'string' || !body.alias) throw new Error('需要指定 SSH 机器')
      if (disconnecting.has(body.alias)) throw new Error('此机器正在断开连接')
      disconnecting.add(body.alias)
      try {
        const effective = await effectiveSshConfig(body.alias,configFile)
        const pending = [...operations.values()].filter(op => op.alias === body.alias)
        for (const operation of pending) operation.controller.abort()
        await Promise.all(pending.map(op => op.finished))
        const host = findHost(body.alias,effective)
        if (host) await disconnectHost(host.id)
        for (const operation of pending) operations.delete(operation.id)
        return {}
      } finally {disconnecting.delete(body.alias)}
    }
    if (body.action === 'answer') {
      const operation = challenges.get(body.id)
      if (!operation?.prompt || typeof body.answer !== 'string' || /[\r\n\x00]/.test(body.answer)) throw new Error('认证请求已失效或输入无效')
      operation.prompt.resolve(body.answer)
      return {}
    }
    if (body.action === 'confirm-installation') {
      const operation = operations.get(body.id)
      if (!operation?.installation || operation.installation.id !== body.confirmationId || operation.controller.signal.aborted || typeof body.accepted !== 'boolean') throw new Error('安装确认已失效或输入无效')
      operation.background = body.accepted
      operation.installation.resolve(body.accepted)
      return {}
    }
    if (body.action === 'cancel' || body.action === 'dismiss') {
      const operation = operations.get(body.id)
      if (!operation) throw new Error('连接请求不存在')
      if (['ready','failed','cancelled','cancelling'].includes(operation.phase) || body.action === 'dismiss' && operation.background) return {}
      const installing = operation.phase === 'installing'
      operation.cancelMessage = installing ? '安装已取消' : '连接已取消'
      operation.controller.abort()
      operation.phase='cancelling'
      operation.error=operation.cancelMessage
      return {}
    }
    throw new Error('未知 SSH 操作')
  }

  return {
    start, action, askpass,
    needsAuth: () => [...operations.values()].some(operation => operation.prompt),
    list: async () => {
      const configured = await listSshHosts(configFile)
      const hosts = await Promise.all(configured.map(async host => {
        const existing = findHost(host.alias,await effectiveSshConfig(host.alias,configFile))
        return {...host,connection:existing ? connectionStatus(existing) : undefined}
      }))
      return {configFile,hosts,operations:[...operations.values()].slice(-30).map(snapshot)}
    },
    stop: () => {stopped=true;for (const op of operations.values()) op.controller.abort()},
  }
}
