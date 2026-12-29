import { remoteIdentity } from './transport.js'

const remoteId = (hostId, rawId) => `remote:${hostId}:${rawId}`

function notify(listeners) {
  if (!(listeners instanceof Set)) return
  for (const listener of [...listeners]) {
    try { listener() } catch (error) { console.warn('[remote-hosts] workspace environment listener', error) }
  }
}

/**
 * The DSH 0.4 session panel reads Workspace environments and unavailable
 * directories from the root Workspace Controller. Those services describe
 * the local Host only. Make their read side follow the selected remote
 * session, route global resource checks to that machine, and keep environment
 * updates on the remote host's projection instead of the local model.
 */
export function installRemoteWorkspaceEnvironments(ctx, patches, workspaceRecord, hostTransport) {
  const workspaces = ctx.workspaces
  const model = workspaces.model
  const selection = ctx.uiWorkspace.selection
  const environments = workspaces.environments
  const unavailableDirectories = workspaces.unavailableDirectories
  if (environments === undefined || unavailableDirectories === undefined) return

  const originalEnvironmentSnapshot = environments.getSnapshot
  const originalUnavailableSnapshot = unavailableDirectories.getSnapshot
  const selectedHost = () => remoteIdentity(selection.getSnapshot().sessionId)?.hostId
  const remoteRecord = () => {
    const hostId = selectedHost()
    return hostId === undefined ? undefined : workspaceRecord(hostId)
  }

  const readEnvironments = function () {
    const record = remoteRecord()
    return record === undefined ? originalEnvironmentSnapshot.call(environments) : record.environmentSource.getSnapshot()
  }
  const readUnavailable = function () {
    const record = remoteRecord()
    return record === undefined ? originalUnavailableSnapshot.call(unavailableDirectories) : record.unavailableSource.getSnapshot()
  }
  Object.defineProperty(environments, 'getSnapshot', { configurable: true, writable: true, value: readEnvironments })
  Object.defineProperty(unavailableDirectories, 'getSnapshot', { configurable: true, writable: true, value: readUnavailable })
  patches.defer(() => {
    if (environments.getSnapshot === readEnvironments) environments.getSnapshot = originalEnvironmentSnapshot
    if (unavailableDirectories.getSnapshot === readUnavailable) unavailableDirectories.getSnapshot = originalUnavailableSnapshot
  })

  const refreshEnvironments = () => notify(model?.listeners)
  const refreshUnavailable = () => notify(model?.unavailableListeners)
  let followedHost
  let stopEnvironments
  let stopUnavailable

  const followSelection = () => {
    const hostId = selectedHost()
    if (hostId === followedHost) return
    followedHost = hostId
    stopEnvironments?.()
    stopUnavailable?.()
    stopEnvironments = undefined
    stopUnavailable = undefined
    if (hostId !== undefined) {
      const record = workspaceRecord(hostId)
      stopEnvironments = record.environmentSource.subscribe(refreshEnvironments)
      stopUnavailable = record.unavailableSource.subscribe(refreshUnavailable)
    }
    refreshEnvironments()
    refreshUnavailable()
  }
  patches.defer(selection.subscribe(followSelection))
  followSelection()

  patches.wrap(workspaces, 'checkResources', async (next, resources) => {
    const hostId = selectedHost()
    if (hostId === undefined) return next(resources)
    const record = workspaceRecord(hostId)
    const sequence = ++record.directoryCheckSeq
    let result
    try { result = await hostTransport(hostId).remote.workspace.checkResources({ resources }) } catch { return false }
    if (!result.ok) return false
    const gone = new Set((result.value?.unavailable ?? []).map(resource => resource.path))
    const nextUnavailable = new Set(record.unavailablePaths)
    let changed = false
    for (const resource of resources) {
      const path = resource?.path
      if (typeof path !== 'string' || (record.directoryCheckedBy.get(path) ?? 0) > sequence) continue
      record.directoryCheckedBy.set(path, sequence)
      if (gone.has(path)) {
        if (!nextUnavailable.has(path)) { nextUnavailable.add(path); changed = true }
      } else if (nextUnavailable.delete(path)) changed = true
    }
    if (changed) record.setUnavailablePaths(nextUnavailable)
    return true
  })

  patches.wrap(workspaces, 'updateEnvironment', async (next, environmentId, resources) => {
    const parsed = remoteIdentity(environmentId)
    if (parsed === undefined) return next(environmentId, resources)
    const result = await hostTransport(parsed.hostId).remote.workspace.updateEnvironment({ environmentId: parsed.rawId, resources })
    if (!result.ok) {
      const error = new Error(result.error.message)
      error.name = 'WorkspaceCommandError'
      error.rpcError = result.error
      throw error
    }
    const environment = result.value.environment
    workspaceRecord(parsed.hostId).applyEnvironment(environment)
    return { ...environment, environmentId: remoteId(parsed.hostId, environment.environmentId) }
  })
}
