import test from 'node:test'
import assert from 'node:assert/strict'
import { installRemoteWorkspaceEnvironments } from '../client/remote-workspace-environments.js'

test('remote workspace environments, resource checks and updates stay on the selected remote host', () => {
  const localEnvironment = { environmentId: 'local-env', resources: [{ kind: 'dir', path: '/local/workspace' }] }
  const remoteEnvironment = { environmentId: 'remote-env', resources: [{ kind: 'dir', path: '/remote/workspace' }] }
  const selectionListeners = new Set()
  const environmentListeners = new Set()
  const unavailableListeners = new Set()
  let selected = 'local-session'
  let localChecks = 0
  let localUpdates = 0
  let environmentNotifications = 0
  let unavailableNotifications = 0
  const remoteCalls = []
  let remoteResources = []
  const environments = { getSnapshot: () => [localEnvironment] }
  const unavailableDirectories = { getSnapshot: () => new Set(['/local/missing']) }
  const selection = {
    getSnapshot: () => ({ sessionId: selected }),
    subscribe: listener => { selectionListeners.add(listener); return () => selectionListeners.delete(listener) },
  }
  const model = {
    listeners: new Set([() => { environmentNotifications++ }]),
    unavailableListeners: new Set([() => { unavailableNotifications++ }]),
  }
  const workspaces = {
    model,
    environments,
    unavailableDirectories,
    checkResources: async () => { localChecks++; return true },
    updateEnvironment: async () => { localUpdates++; return {} },
  }
  const record = {
    hostId: 'host',
    environments: [remoteEnvironment],
    environmentSnapshot: undefined,
    unavailablePaths: new Set(),
    directoryCheckSeq: 0,
    directoryCheckedBy: new Map(),
    get environmentSource() {
      return {
        getSnapshot: () => this.environments.map(environment => ({ ...environment, environmentId: `remote:host:${environment.environmentId}` })),
        subscribe: listener => { environmentListeners.add(listener); return () => environmentListeners.delete(listener) },
      }
    },
    get unavailableSource() {
      return {
        getSnapshot: () => this.unavailablePaths,
        subscribe: listener => { unavailableListeners.add(listener); return () => unavailableListeners.delete(listener) },
      }
    },
    applyEnvironment(environment) {
      this.environments = [environment]
      for (const listener of environmentListeners) listener()
    },
    setUnavailablePaths(paths) {
      this.unavailablePaths = paths
      for (const listener of unavailableListeners) listener()
    },
  }
  const transport = {
    remote: {
      workspace: {
        async checkResources(request) {
          remoteCalls.push(['check', request.resources])
          return { ok: true, value: { unavailable: request.resources.filter(resource => remoteResources.includes(resource.path)) } }
        },
        async updateEnvironment(request) {
          remoteCalls.push(['update', request.environmentId, request.resources])
          return { ok: true, value: { environment: { ...remoteEnvironment, environmentId: request.environmentId, resources: request.resources } } }
        },
      },
    },
  }
  const disposers = []
  const patches = {
    defer: dispose => disposers.push(dispose),
    wrap(target, name, intercept) {
      const original = target[name]
      const wrapped = function (...args) {
        return intercept.call(this, (...values) => original.apply(this, values), ...args)
      }
      target[name] = wrapped
      disposers.push(() => { if (target[name] === wrapped) target[name] = original })
    },
  }
  const ctx = { workspaces, uiWorkspace: { selection } }
  installRemoteWorkspaceEnvironments(ctx, patches, () => record, () => transport)

  assert.equal(environments.getSnapshot()[0].environmentId, 'local-env')
  assert.deepEqual([...unavailableDirectories.getSnapshot()], ['/local/missing'])
  assert.equal(record.environmentSource.getSnapshot()[0].environmentId, 'remote:host:remote-env')

  selected = 'remote:host:session'
  for (const listener of [...selectionListeners]) listener()
  assert.equal(environments.getSnapshot()[0].environmentId, 'remote:host:remote-env')
  assert.deepEqual([...unavailableDirectories.getSnapshot()], [])
  assert(environmentNotifications > 0)
  assert(unavailableNotifications > 0)

  return (async () => {
    assert.equal(await workspaces.checkResources([{ kind: 'dir', path: '/remote/workspace' }]), true)
    assert.equal(localChecks, 0)
    assert.equal(remoteCalls.at(-1)[0], 'check')
    assert.deepEqual([...unavailableDirectories.getSnapshot()], [])
    remoteResources = ['/remote/missing']
    assert.equal(await workspaces.checkResources([{ kind: 'dir', path: '/remote/workspace' }, { kind: 'dir', path: '/remote/missing' }]), true)
    assert.deepEqual([...unavailableDirectories.getSnapshot()], ['/remote/missing'])

    const updated = await workspaces.updateEnvironment('remote:host:remote-env', [{ kind: 'dir', path: '/remote/workspace' }, { kind: 'dir', path: '/remote/extra' }])
    assert.equal(localUpdates, 0)
    assert.equal(updated.environmentId, 'remote:host:remote-env')
    assert.equal(updated.resources.length, 2)
    assert.equal(environments.getSnapshot()[0].resources.length, 2)
    assert.deepEqual(remoteCalls.at(-1), ['update', 'remote-env', [{ kind: 'dir', path: '/remote/workspace' }, { kind: 'dir', path: '/remote/extra' }]])

    selected = 'local-session'
    for (const listener of [...selectionListeners]) listener()
    assert.equal(environments.getSnapshot()[0].environmentId, 'local-env')
    assert.deepEqual([...unavailableDirectories.getSnapshot()], ['/local/missing'])
    assert.equal(await workspaces.checkResources([{ kind: 'dir', path: '/local/workspace' }]), true)
    assert.equal(localChecks, 1)

    for (const dispose of disposers.reverse()) dispose()
    assert.equal(environments.getSnapshot()[0].environmentId, 'local-env')
    assert.equal(selectionListeners.size, 0)
  })()
})
