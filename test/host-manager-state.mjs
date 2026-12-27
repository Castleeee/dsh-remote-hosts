import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import net from 'node:net'
import { openLab } from './support/browser.mjs'

const root = fileURLToPath(new URL('../',import.meta.url))
const directory = await mkdtemp(path.join(root,'.verification/manager-ui-'))
const home = path.join(directory,'home')
const profile = path.join(home,'profiles/web')
const sshConfigFile = path.join(directory,'ssh-config')
const configuration = 'Host unavailable\n HostName 127.0.0.1\n User root\n Port 1\n ConnectTimeout 1\n ServerAliveInterval 30\n'
const listener = net.createServer()
await new Promise(resolve => listener.listen(0,'127.0.0.1',resolve))
const localPort = listener.address().port
let child, browser
let output = ''
try {
  await mkdir(path.join(profile,'node_modules'),{recursive:true})
  await symlink(root,path.join(profile,'node_modules/dsh-remote-hosts'),'dir')
  await writeFile(sshConfigFile,configuration)
  await writeFile(path.join(profile,'package.json'),JSON.stringify({name:'dsh-profile-web',private:true,dependencies:{'dsh-remote-hosts':`link:${root}`},dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','dsh-remote-hosts']}}}))
  await writeFile(path.join(profile,'cordis.yml'),'[]\n')
  await writeFile(path.join(profile,'cordis.patch.yml'),JSON.stringify([{id:'remote-hosts',name:'dsh-remote-hosts',config:{gatewayPort:0,sshConfigFile,hosts:[{id:'unavailable',label:'unavailable',sshAlias:'root@unavailable',localPort,remotePort:18081,token:'unused-on-conflicted-port'}]}},{id:'ui-settings-general',name:'@deepseek-ai/dsh-client-ui-settings-general',config:{welcomeNoticeVersion:'2026-09-28.1'}}]))
  const executable = process.env.DSH_ELECTRON_PATH ?? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
  const entry = process.env.DSH_CLI_PATH ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
  child = spawn(executable,[entry,'web','--no-open','--port','0'],{cwd:directory,env:{...process.env,ELECTRON_RUN_AS_NODE:'1',DSH_HOME:home},stdio:['ignore','pipe','pipe']})
  child.stdout.on('data',chunk => {output += chunk})
  child.stderr.on('data',chunk => {output += chunk})
  const waitFor = async predicate => {
    const deadline = Date.now()+60000
    while (!await predicate()) {
      assert.equal(child.exitCode,null,'Official DSH exited during verification')
      assert(Date.now()<deadline,'Timed out waiting for official DSH')
      await new Promise(resolve => setTimeout(resolve,100))
    }
  }
  await waitFor(() => /http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+/.test(output))
  const url = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+/)[0]
  process.env.DSH_TEST_DISMISS_ONBOARDING = '1'
  const opened = await openLab(url)
  browser = opened.browser
  const {page,errors} = opened
  const machine = page.locator('[data-dsh-remote-row="host"]')
  await machine.waitFor()
  await page.getByRole('button',{name:'机器管理',exact:true}).click()
  let dialog = page.getByRole('dialog',{name:'远程机器管理'})
  let row = dialog.locator('[data-ssh-alias="unavailable"]')
  await row.getByText('连接失败',{exact:true}).waitFor()
  assert.equal(await row.getByRole('button',{name:'重新连接',exact:true}).isEnabled(),true)
  assert.equal(await row.getByRole('button',{name:'断开连接',exact:true}).isEnabled(),true)
  const dimensions = await dialog.evaluate(panel => {
    const close = panel.querySelector('[data-dsh-remote-hosts="hostManagerClose"]')
    const title = panel.querySelector('h3')
    const bounds = node => {const box=node.getBoundingClientRect();return {x:box.x,y:box.y,right:box.right,bottom:box.bottom}}
    return {panel:bounds(panel),close:bounds(close),title:bounds(title),border:getComputedStyle(close).borderTopWidth,svg:Boolean(close.querySelector('svg')),oldClose:panel.querySelectorAll('[data-dsh-remote-hosts="close"]').length}
  })
  assert.equal(dimensions.border,'0px')
  assert.equal(dimensions.svg,true)
  assert.equal(dimensions.oldClose,0)
  assert(dimensions.close.x>dimensions.title.right)
  assert(dimensions.panel.right-dimensions.close.right<20)
  assert(dimensions.close.y<=dimensions.title.y)
  console.log('PASS: official DSH dialog uses a borderless SVG close button at the upper right and reports the real failed tunnel')
  await row.getByRole('button',{name:'重新连接',exact:true}).click()
  await dialog.getByRole('status').filter({hasText:'occupied'}).waitFor()
  await row.getByText('连接失败',{exact:true}).waitFor()
  await row.getByRole('button',{name:'断开连接',exact:true}).click()
  await machine.waitFor({state:'detached'})
  await row.getByText('未连接',{exact:true}).waitFor()
  assert.equal(await row.getByRole('button',{name:'断开连接',exact:true}).count(),0)
  assert.equal(await readFile(sshConfigFile,'utf8'),configuration)
  await dialog.getByRole('button',{name:'关闭机器管理'}).click()
  await dialog.waitFor({state:'detached'})
  await page.getByRole('button',{name:'机器管理',exact:true}).click()
  dialog = page.getByRole('dialog',{name:'远程机器管理'})
  row = dialog.locator('[data-ssh-alias="unavailable"]')
  await row.getByText('未连接',{exact:true}).waitFor()
  await row.getByRole('button',{name:'连接',exact:true}).click()
  await row.getByText('连接失败',{exact:true}).waitFor()
  await row.getByRole('button',{name:'断开连接',exact:true}).click()
  await row.getByText('未连接',{exact:true}).waitFor()
  await page.reload({waitUntil:'domcontentloaded'})
  await page.waitForFunction(() => window.__DSH_REMOTE_HOSTS__?.snapshot().native?.patched)
  assert.equal(await machine.count(),0)
  const saved = JSON.parse(await readFile(path.join(home,'remote-hosts.json'),'utf8'))
  assert.deepEqual(saved.hosts,[])
  assert(saved.hiddenConfigHosts.includes('unavailable'))
  assert.deepEqual(errors,[])
  const version = await page.evaluate(() => window.__DSH_BOOT__.release.version)
  console.log(`PASS: DSH ${version} retries failed connections, removes disconnected machines from the actual sidebar, preserves SSH options, and keeps machines removed after page reload`)
} catch (error) {
  await writeFile(path.join(root,'.verification/manager-ui-error.log'),output)
  throw error
} finally {
  await browser?.close()
  if (child && child.exitCode === null) {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit',resolve))
  }
  await new Promise(resolve => listener.close(resolve))
  await rm(directory,{recursive:true,force:true})
}
