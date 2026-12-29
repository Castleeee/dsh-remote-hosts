/**
 * Version of the official DSH that remote hosts are upgraded to and that the
 * local client is built against. Keep this in sync with `dsh_version` in
 * bootstrap.sh; test/bootstrap.test.mjs checks the two declarations.
 */
export const REMOTE_DSH_VERSION = '0.4.0-rc.1'

const pattern = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseDshVersion(value) {
  if (typeof value !== 'string') return undefined
  const match = pattern.exec(value.trim())
  if (match === null) return undefined
  const parts = match.slice(1, 4).map(Number)
  if (parts.some(part => !Number.isSafeInteger(part))) return undefined
  return { parts, prerelease: match[4]?.split('.') }
}

export function compareDshVersions(left, right) {
  const a = parseDshVersion(left)
  const b = parseDshVersion(right)
  if (a === undefined || b === undefined) throw new Error(`无法比较 DSH 版本 ${String(left)} 与 ${String(right)}`)
  for (let index = 0; index < 3; index += 1) {
    if (a.parts[index] !== b.parts[index]) return a.parts[index] < b.parts[index] ? -1 : 1
  }
  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre === undefined || bPre === undefined) {
    if (aPre === bPre) return 0
    return aPre === undefined ? 1 : -1
  }
  for (let index = 0; index < Math.max(aPre.length, bPre.length); index += 1) {
    const x = aPre[index]
    const y = bPre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNumber = /^\d+$/.test(x)
    const yNumber = /^\d+$/.test(y)
    if (xNumber && yNumber) return Number(x) < Number(y) ? -1 : 1
    if (xNumber !== yNumber) return xNumber ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

export function remoteVersionStatus(version, target = REMOTE_DSH_VERSION) {
  if (parseDshVersion(version) === undefined) return 'unknown'
  const result = compareDshVersions(version, target)
  return result === 0 ? 'current' : result < 0 ? 'outdated' : 'newer'
}

/**
 * The official web server embeds its release metadata in the boot document.
 * Read just the boot JSON (string-aware brace matching) instead of booting the
 * remote client or relying on a version-specific RPC.
 */
export function remoteVersionFromHtml(html) {
  if (typeof html !== 'string') return undefined
  const marker = html.indexOf('__DSH_BOOT__')
  if (marker === -1) return undefined
  const assignment = html.indexOf('=', marker + '__DSH_BOOT__'.length)
  const start = html.indexOf('{', assignment + 1)
  if (assignment === -1 || start === -1) return undefined
  let depth = 0
  let quoted = false
  let escaped = false
  for (let index = start; index < html.length; index += 1) {
    const character = html[index]
    if (quoted) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') quoted = false
      continue
    }
    if (character === '"') quoted = true
    else if (character === '{') depth += 1
    else if (character === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          const boot = JSON.parse(html.slice(start, index + 1))
          return typeof boot?.release?.version === 'string' ? boot.release.version : undefined
        } catch {
          return undefined
        }
      }
    }
  }
  return undefined
}
