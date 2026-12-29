import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile, readdir, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

test('bootstrap inspects the real runtime and rejects unapproved installation before writing', async t => {
  const root = new URL('../.verification/', import.meta.url)
  await mkdir(root, { recursive:true })
  const directory = await mkdtemp(new URL('bootstrap-consent-', root))
  t.after(() => rm(directory, { recursive:true,force:true }))
  const home=path.join(directory,'home'), bin=path.join(directory,'bin')
  await mkdir(home)
  await mkdir(bin)
  await symlink(process.execPath,path.join(bin,'node'))
  await symlink(path.join(path.dirname(process.execPath),'npm'),path.join(bin,'npm'))
  const source = await readFile(new URL('../lib/bootstrap.sh', import.meta.url), 'utf8')
  function run(args) {
    return new Promise((resolve, reject) => {
      const child = spawn('sh', ['-s','--',...args], { env:{ ...process.env,HOME:home,DSH_HOME:'',PATH:`${bin}:/usr/bin:/bin:/usr/sbin:/sbin` },stdio:['pipe','pipe','pipe'] })
      let stdout = '', stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.on('close', code => resolve({code,stdout,stderr}))
      child.stdin.end(source)
    })
  }
  const probe = await run(['probe'])
  assert.equal(probe.code, 0, probe.stderr)
  const plan = JSON.parse(probe.stdout)
  assert.equal(plan.existingNode, process.versions.node)
  assert.equal(plan.installNode, false)
  assert.equal(plan.installDsh, true)
  assert.deepEqual(await readdir(home), [])
  const denied = await run(['prepare','false','false'])
  assert.equal(denied.code, 1)
  assert.match(denied.stderr, /重新连接并确认安装/)
  assert.deepEqual(await readdir(home), [])
})

test('bootstrap reports an older official installation for upgrade and rejects an unconfirmed upgrade without writing', async t => {
  const root = new URL('../.verification/', import.meta.url)
  await mkdir(root, { recursive:true })
  const directory = await mkdtemp(new URL('bootstrap-upgrade-consent-', root))
  t.after(() => rm(directory, { recursive:true,force:true }))
  const home=path.join(directory,'home'), bin=path.join(directory,'bin')
  const base=path.join(home,'.local','share','dsh-remote-hosts')
  const app=path.join(base,'app')
  const packageDirectory=path.join(app,'node_modules','@deepseek-ai','dsh')
  await mkdir(path.join(packageDirectory,'lib'), { recursive:true })
  await mkdir(path.join(app,'node_modules','.bin'), { recursive:true })
  await mkdir(bin)
  await symlink(process.execPath,path.join(bin,'node'))
  await symlink(path.join(path.dirname(process.execPath),'npm'),path.join(bin,'npm'))
  await writeFile(path.join(packageDirectory,'package.json'), JSON.stringify({ name:'@deepseek-ai/dsh', version:'0.2.2-rc.1' }))
  await writeFile(path.join(packageDirectory,'lib','bin.js'), '#!/usr/bin/env node\n')
  await symlink(path.join(packageDirectory,'lib','bin.js'), path.join(app,'node_modules','.bin','dsh'))
  const source = await readFile(new URL('../lib/bootstrap.sh', import.meta.url), 'utf8')
  function run(args) {
    return new Promise((resolve, reject) => {
      const child = spawn('sh', ['-s','--',...args], { env:{ ...process.env,HOME:home,DSH_HOME:'',PATH:`${bin}:/usr/bin:/bin:/usr/sbin:/sbin` },stdio:['pipe','pipe','pipe'] })
      let stdout = '', stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.on('close', code => resolve({code,stdout,stderr}))
      child.stdin.end(source)
    })
  }
  const probe = await run(['probe'])
  assert.equal(probe.code, 0, probe.stderr)
  const plan = JSON.parse(probe.stdout)
  assert.equal(plan.dshVersion, '0.4.0-rc.1')
  assert.equal(plan.installDsh, false)
  assert.equal(plan.discovery.runtime.version, '0.2.2-rc.1')
  assert.equal(plan.discovery.runningDsh, false)
  const denied = await run(['upgrade-download','0.4.0-rc.1','test-upgrade','false'])
  assert.equal(denied.code, 1)
  assert.match(denied.stderr, /尚未确认升级/)
  assert.deepEqual(await readdir(base), ['app'])
  const switchDenied = await run(['upgrade-switch','0.4.0-rc.1','test-upgrade','false'])
  assert.equal(switchDenied.code, 1)
  assert.match(switchDenied.stderr, /尚未确认升级/)
  assert.deepEqual(await readdir(base), ['app'])
})
