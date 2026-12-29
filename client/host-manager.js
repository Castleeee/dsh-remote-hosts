export function openSshManager({ gateway, mark, close, connected }) {
  const element = (tag, text, marker) => {
    const node = document.createElement(tag)
    if (text) node.textContent = text
    if (marker) node.setAttribute(mark,marker)
    return node
  }
  const backdrop = element('div','', 'dialogBackdrop')
  const panel = element('div','', 'hostManager')
  panel.setAttribute('role','dialog')
  panel.setAttribute('aria-modal','true')
  panel.setAttribute('aria-label','远程机器管理')
  const header = element('div','','hostManagerHeader')
  const dismiss = element('button','','hostManagerClose')
  dismiss.type = 'button'
  dismiss.setAttribute('aria-label','关闭机器管理')
  const icon = document.createElementNS('http://www.w3.org/2000/svg','svg')
  icon.setAttribute('viewBox','0 0 24 24')
  icon.setAttribute('width','20')
  icon.setAttribute('height','20')
  icon.setAttribute('aria-hidden','true')
  const cross = document.createElementNS('http://www.w3.org/2000/svg','path')
  cross.setAttribute('d','M6 6l12 12M18 6L6 18')
  cross.setAttribute('fill','none')
  cross.setAttribute('stroke','currentColor')
  cross.setAttribute('stroke-width','1.5')
  cross.setAttribute('stroke-linecap','round')
  icon.append(cross)
  dismiss.append(icon)
  header.append(element('h3','远程机器管理'),dismiss)
  dismiss.onclick = close
  const description = element('p','读取 SSH 配置，与 VS Code 共用机器和连接选项。','muted')
  const path = element('div','','hostManagerSubhead')
  const status = element('div','','hostManagerStatus')
  status.setAttribute('role','status')
  const list = element('div','','sshHosts')
  const form = element('form','','sshCommand')
  const input = element('input')
  input.placeholder = 'ssh root@hostname -p 22'
  input.setAttribute('aria-label','SSH 连接命令')
  input.autocomplete = 'off'
  const add = element('button','添加新机器')
  add.type = 'submit'
  const refresh = element('button','刷新配置')
  refresh.type = 'button'
  const challenge = element('form','','sshChallenge')
  challenge.hidden = true
  const prompt = element('label')
  const answer = element('input')
  answer.setAttribute('aria-label','SSH 认证输入')
  answer.autocomplete = 'off'
  const submit = element('button','确定')
  submit.type = 'submit'
  const cancel = element('button','取消连接')
  cancel.type = 'button'
  challenge.append(prompt,answer,submit,cancel)
  const installation = element('section','','installConfirmation')
  installation.hidden = true
  installation.setAttribute('role','group')
  installation.setAttribute('aria-label','安装确认')
  const installationTitle = element('h4','安装远端 DSH 与运行环境')
  const installationDetails = element('p')
  const installationPath = element('p','安装目录：~/.local/share/dsh-remote-hosts；会话与配置：~/.dsh。','muted')
  const backgroundHint = element('p','确认安装后，关闭此窗口仍会在后台继续；重新打开可查看进度或取消安装。','muted')
  const approve = element('button','安装并连接')
  approve.type = 'button'
  const decline = element('button','拒绝并断开')
  decline.type = 'button'
  installation.append(installationTitle,installationDetails,installationPath,backgroundHint,approve,decline)
  const upgrade = element('section','','upgradeConfirmation')
  upgrade.hidden = true
  upgrade.setAttribute('role','group')
  upgrade.setAttribute('aria-label','升级确认')
  const upgradeTitle = element('h4','升级远端 DSH')
  const upgradeDetails = element('p')
  const upgradeHome = element('p','','muted')
  const upgradeHint = element('p','确认后会在远端下载并安装新版本；升级期间其他正在使用的客户端会断开。关闭此窗口后继续在后台执行。','muted')
  const upgradeApprove = element('button','升级并连接')
  upgradeApprove.type = 'button'
  const upgradeDecline = element('button','暂不升级')
  upgradeDecline.type = 'button'
  upgrade.append(upgradeTitle,upgradeDetails,upgradeHome,upgradeHint,upgradeApprove,upgradeDecline)
  form.append(input,add,refresh)
  panel.append(header,description,path,status,list,form,challenge,installation,upgrade)
  backdrop.append(panel)
  backdrop.onclick = event => {if (event.target === backdrop) close()}
  backdrop.onkeydown = event => {
    if (event.key === 'Escape') {event.stopPropagation();close()}
    if (event.key === 'Tab') {
      const controls = [...panel.querySelectorAll('button,input')].filter(node => !node.disabled && node.getClientRects().length)
      const first = controls[0], last = controls.at(-1)
      if (event.shiftKey && document.activeElement === first) {event.preventDefault();last.focus()}
      else if (!event.shiftKey && document.activeElement === last) {event.preventDefault();first.focus()}
    }
  }
  document.body.append(backdrop)
  let timer
  let disposed = false
  let active
  let challengeId
  let installationId
  let installationDecision
  let upgradeId
  let upgradeDecision
  let lastHosts = ''
  let pollGeneration = 0
  let completed = new Set()
  const phases = {checking:'检查中…','awaiting-installation':'等待确认','awaiting-upgrade':'等待确认升级','awaiting-url':'等待认证地址',installing:'安装中…',upgrading:'升级 DSH 中…',restarting:'重启远端 DSH…',preparing:'启动中…',connecting:'连接中…',cancelling:'取消中…'}
  const request = async payload => {
    const response = await fetch(`${gateway}/manage/ssh`, {method:payload ? 'POST':'GET',headers:payload && {'content-type':'application/json'},body:payload && JSON.stringify(payload),signal:AbortSignal.timeout(20000)})
    const result = await response.json()
    if (!response.ok || !result.ok) throw new Error(result.error || `HTTP ${response.status}`)
    return result
  }
  const perform = async operation => {
    try { await operation() } catch(error) {status.textContent=error.message;status.dataset.error='true'}
  }
  const connect = async alias => {
    const result = await request({action:'connect',alias})
    active = result.operation.id
    if (disposed) {await request({action:'dismiss',id:active});return}
    status.dataset.error='false'
    status.textContent = `正在连接 ${alias}…`
    lastHosts = ''
    await poll()
  }
  const poll = async () => {
    if (disposed) return
    const generation = ++pollGeneration
    clearTimeout(timer)
    try {
      const data = await request()
      if (disposed || generation !== pollGeneration) return
      path.textContent = data.configFile
      const hostKey = JSON.stringify([data.hosts,data.operations.map(op => [op.id,op.alias,op.phase])])
      if (lastHosts !== hostKey) {
        lastHosts = hostKey
        list.replaceChildren()
        for (const host of data.hosts) {
          const row = element('div','','hostManagerRow')
          row.dataset.sshAlias = host.alias
          const label = element('span',host.alias)
          const meta = element('span',host.configFile,'muted')
          meta.className = 'meta'
          const actions = element('div')
          actions.className = 'actions'
          const button = element('button','连接')
          const operation = data.operations.findLast(op => op.alias === host.alias)
          const busy = Boolean(phases[operation?.phase])
          const needsUpgrade = host.versionStatus === 'outdated'
          const connectionState = busy ? operation.phase : host.connection?.state ?? (operation?.phase === 'failed' ? 'failed' : 'disconnected')
          const connection = element('span',phases[connectionState] || (needsUpgrade ? '版本过旧' : host.versionStatus === 'newer' ? '版本不兼容' : {connected:'已连接',failed:'连接失败',disconnected:'未连接'}[connectionState]),'hostConnectionStatus')
          connection.dataset.state = connectionState
          if (!busy && needsUpgrade) connection.dataset.state = 'outdated'
          connection.title = host.connection?.error || operation?.error || (needsUpgrade ? `远端 DSH ${host.remoteVersion} 需要升级` : '')
          button.disabled = Boolean(phases[operation?.phase])
          button.textContent = phases[operation?.phase] || (needsUpgrade ? '升级远端' : host.connection || ['ready','failed'].includes(operation?.phase) ? '重新连接' : '连接')
          button.onclick = () => perform(() => connect(host.alias))
          actions.append(button)
          if (!busy && (host.connection || operation?.phase === 'failed')) {
            const disconnect = element('button','断开连接')
            disconnect.type = 'button'
            disconnect.onclick = () => perform(async () => {
              disconnect.disabled = true
              button.disabled = true
              ++pollGeneration
              clearTimeout(timer)
              try {
                await request({action:'disconnect',alias:host.alias})
                active = undefined
                status.dataset.error = 'false'
                status.textContent = `已断开 ${host.alias}`
                challenge.hidden = true
                installation.hidden = true
                upgrade.hidden = true
                upgradeId = undefined
                lastHosts = ''
                await connected()
              } finally {lastHosts='';await poll()}
            })
            actions.prepend(disconnect)
          }
          if (operation?.phase === 'installing' || operation?.phase === 'upgrading') {
            const cancelInstall = element('button','×')
            cancelInstall.type = 'button'
            cancelInstall.setAttribute('aria-label',`取消 ${host.alias} 的${operation.phase === 'upgrading' ? '升级' : '安装'}`)
            cancelInstall.title = operation.phase === 'upgrading' ? '取消升级' : '取消安装'
            cancelInstall.onclick = () => perform(async () => {
              cancelInstall.disabled = true
              try {await request({action:'cancel',id:operation.id});active=operation.id;await poll()}
              finally {cancelInstall.disabled=false}
            })
            actions.append(cancelInstall)
          }
          row.append(label,connection,meta,actions)
          list.append(row)
        }
        if (!data.hosts.length) list.append(element('p','SSH 配置中还没有机器。','muted'))
      }
      const operation = data.operations.find(op => op.id === active) ?? data.operations.findLast(op => op.prompt || op.installation || op.upgrade || phases[op.phase]) ?? data.operations.at(-1)
      if (operation) {
        active = operation.id
        status.dataset.error='false'
        if (operation.prompt) {
          challenge.hidden = false
          if (challengeId !== operation.prompt.id) {
            challengeId = operation.prompt.id
            challenge.dataset.challengeId = challengeId
            prompt.textContent = operation.prompt.text
            answer.type = operation.prompt.secret ? 'password':'text'
            answer.setAttribute('aria-label',operation.prompt.kind === 'dsh-url' ? 'DSH 服务 URL' : 'SSH 认证输入')
            answer.value = ''
            answer.placeholder = operation.prompt.kind === 'dsh-url' ? 'http://127.0.0.1:端口/?token=…' : operation.prompt.secret ? '密码或密钥口令':'确认主机指纹后输入 yes'
            answer.focus()
          }
        } else {challenge.hidden=true;challengeId=undefined;answer.value=''}
        if (operation.installation) {
          installation.hidden = false
          if (installationId !== operation.installation.id) {
            installationId = operation.installation.id
            const plan = operation.installation
            const changes = []
            if (plan.installDsh) changes.push(`DSH ${plan.dshVersion} 及其 npm 包依赖`)
            if (plan.installNode) changes.push(`Node.js ${plan.nodeVersion}（包含 npm）`)
            installationDetails.textContent = `将通过 SSH 命令在 ${operation.alias} 上安装：\n${changes.join('\n')}\n${plan.installNode ? `现有 Node.js ${plan.existingNode ?? '未安装'}，准备环境需要 Node.js ≥24.9.0 和 npm；新运行环境单独安装。` : `复用已有 Node.js ${plan.existingNode}。`}\n确认后安装、启动 DSH 并连接；拒绝将结束本次连接。`
            approve.disabled = false
            decline.disabled = false
            approve.focus()
          }
        } else {installation.hidden=true;installationId=undefined}
        if (operation.upgrade) {
          upgrade.hidden = false
          if (upgradeId !== operation.upgrade.id) {
            upgradeId = operation.upgrade.id
            const plan = operation.upgrade
            upgradeDetails.textContent = `将通过 SSH 命令在 ${operation.alias} 上把 DSH ${plan.fromVersion} 升级到 ${plan.dshVersion}。\n${plan.running ? '升级期间会停止远端现有 DSH 服务，更新后在原 DSH_HOME 上重新启动；其他正在使用的客户端会断开。' : '升级后将启动并使用新的 DSH 服务。'}\n确认后才下载、安装并重启；暂不升级不会修改远端。`
            upgradeHome.textContent = `程序目录：${plan.installPath ?? '~/.local/share/dsh-remote-hosts/app'}；会话与配置：${plan.home ?? '~/.dsh'}（保留）。`
            upgradeApprove.disabled = false
            upgradeDecline.disabled = false
            upgradeApprove.focus()
          }
        } else {upgrade.hidden=true;upgradeId=undefined}
        if (operation.phase === 'checking') status.textContent=`正在检查 ${operation.alias} 上的 DSH 与运行环境…`
        if (operation.phase === 'awaiting-installation') status.textContent='等待确认安装；尚未执行安装。'
        if (operation.phase === 'awaiting-upgrade') status.textContent=`${operation.alias} 的 DSH 版本过旧，等待确认升级；尚未修改远端。`
        if (operation.phase === 'awaiting-url') status.textContent=`${operation.alias} 已有运行中的 DSH，等待认证地址。`
        if (operation.phase === 'preparing') status.textContent=`正在准备 ${operation.alias} 上的 DSH…`
        if (operation.phase === 'installing') status.textContent=`正在安装 ${operation.alias} 上的 DSH 与运行环境；关闭窗口后会继续在后台安装。`
        if (operation.phase === 'upgrading') status.textContent=`正在下载并升级 ${operation.alias} 上的 DSH；关闭窗口后会继续在后台升级。`
        if (operation.phase === 'restarting') status.textContent=`正在重启 ${operation.alias} 上的 DSH…`
        if (operation.phase === 'cancelling') status.textContent='正在取消并停止远端准备进程…'
        if (operation.phase === 'connecting') status.textContent=`正在连接 ${operation.alias}…`
        if (operation.phase === 'ready' && !completed.has(operation.id)) {
          completed.add(operation.id)
          await connected()
        }
        if (operation.phase === 'ready') {
          const current = data.hosts.find(host => host.alias === operation.alias)?.connection
          status.dataset.error = String(current?.state === 'failed')
          status.textContent = current?.state === 'connected' ? `已连接 ${operation.alias}` : current?.state === 'failed' ? `${operation.alias} 连接失败${current.error ? `：${current.error}` : ''}` : current ? `正在连接 ${operation.alias}…` : `已断开 ${operation.alias}`
        }
        if (operation.phase === 'failed' || operation.phase === 'cancelled') {status.dataset.error='true';status.textContent=operation.error || '连接已取消'}
      }
    } catch(error) {if (generation === pollGeneration) {status.textContent=error.message;status.dataset.error='true'}}
    finally {if (!disposed && generation === pollGeneration) timer=setTimeout(poll,700)}
  }
  form.onsubmit = event => {
    event.preventDefault()
    void perform(async () => {
      add.disabled=true
      try {
        const result = await request({action:'add',command:input.value})
        input.value=''
        await connect(result.alias)
      } finally {add.disabled=false}
    })
  }
  refresh.onclick = () => {lastHosts='';void poll()}
  challenge.onsubmit = event => {
    event.preventDefault()
    const value=answer.value
    answer.value=''
    void perform(async () => {await request({action:'answer',id:challengeId,answer:value});await poll()})
  }
  cancel.onclick = () => perform(async () => {await request({action:'cancel',id:active});status.textContent='连接已取消';await poll()})
  const decideInstallation = accepted => perform(async () => {
    approve.disabled = true
    decline.disabled = true
    try { await request({action:'confirm-installation',id:active,confirmationId:installationId,accepted});await poll() }
    finally {approve.disabled=false;decline.disabled=false}
  })
  approve.onclick = () => {installationDecision=decideInstallation(true)}
  decline.onclick = () => {installationDecision=decideInstallation(false)}
  const decideUpgrade = accepted => perform(async () => {
    upgradeApprove.disabled = true
    upgradeDecline.disabled = true
    try { await request({action:'confirm-upgrade',id:active,confirmationId:upgradeId,accepted});await poll() }
    finally {upgradeApprove.disabled=false;upgradeDecline.disabled=false}
  })
  upgradeApprove.onclick = () => {upgradeDecision=decideUpgrade(true)}
  upgradeDecline.onclick = () => {upgradeDecision=decideUpgrade(false)}
  backdrop.dispose = () => {
    disposed=true
    clearTimeout(timer)
    answer.value=''
    if (active && !completed.has(active)) void (async () => {
      await installationDecision
      await upgradeDecision
      await request({action:'dismiss',id:active})
    })().catch(error => console.warn('[remote-hosts]',error.message))
  }
  void poll()
  input.focus()
  return backdrop
}
