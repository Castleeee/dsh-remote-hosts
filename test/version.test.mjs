import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  REMOTE_DSH_VERSION,
  compareDshVersions,
  parseDshVersion,
  remoteVersionFromHtml,
  remoteVersionStatus,
} from '../lib/version.js'

test('DSH versions compare by semantic version including prereleases', () => {
  assert.deepEqual(parseDshVersion('v0.4.0-rc.1'), { parts: [0, 4, 0], prerelease: ['rc', '1'] })
  assert.equal(parseDshVersion('not-a-version'), undefined)
  assert(compareDshVersions('0.2.2-rc.1', '0.4.0-rc.1') < 0)
  assert(compareDshVersions('0.4.0-rc.2', '0.4.0-rc.10') < 0)
  assert(compareDshVersions('0.4.0-rc.1', '0.4.0-rc.1') === 0)
  assert(compareDshVersions('0.4.0', '0.4.0-rc.1') > 0)
  assert(compareDshVersions('0.4.0-alpha', '0.4.0-rc.1') < 0)
  assert.throws(() => compareDshVersions('unknown', REMOTE_DSH_VERSION), /无法比较/)
})

test('remote version statuses distinguish outdated, required, newer and unknown versions', () => {
  assert.equal(remoteVersionStatus('0.2.2-rc.1'), 'outdated')
  assert.equal(remoteVersionStatus(REMOTE_DSH_VERSION), 'current')
  assert.equal(remoteVersionStatus('0.4.0-rc.2'), 'newer')
  assert.equal(remoteVersionStatus('0.4.0'), 'newer')
  assert.equal(remoteVersionStatus('unknown'), 'unknown')
  assert.equal(remoteVersionStatus(undefined), 'unknown')
})

test('the remote boot document parser reads release metadata without executing scripts', () => {
  const html = '<script>globalThis["__DSH_BOOT__"] = {"rev":"abc","release":{"version":"0.2.2-rc.1","commit":"d\\"ef"},"entries":[{"id":"x"}]}</script>'
  assert.equal(remoteVersionFromHtml(html), '0.2.2-rc.1')
  assert.equal(remoteVersionFromHtml('<script>window.__DSH_BOOT__ = {"release":{"version":"0.4.0-rc.1"}}</script>'), '0.4.0-rc.1')
  assert.equal(remoteVersionFromHtml('<script>window.__DSH_BOOT__ = {"release":{}}</script>'), undefined)
  assert.equal(remoteVersionFromHtml('<script>const value = 1</script>'), undefined)
  assert.equal(remoteVersionFromHtml('window.__DSH_BOOT__ = {"release":{"version":"0.4.0-rc.1"'), undefined)
})

test('the bootstrap target matches the client version used for version detection', async () => {
  const bootstrap = await readFile(new URL('../lib/bootstrap.sh', import.meta.url), 'utf8')
  assert.equal(bootstrap.match(/^dsh_version=(.+)$/m)?.[1], REMOTE_DSH_VERSION)
})
