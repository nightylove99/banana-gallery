const activeStatuses = new Set(['queued', 'running', 'pending', 'processing'])
const closedConnectionCodes = new Set(['ECONNREFUSED', 'EAFNOSUPPORT', 'EADDRNOTAVAIL', 'ENETUNREACH'])

function taskItems(payload) {
  return payload?.tasks ?? payload?.items ?? payload
}

export function countActiveGenerationTasks(payload) {
  const items = taskItems(payload)
  return Array.isArray(items)
    ? items.filter(item => typeof item?.status === 'string' && activeStatuses.has(item.status.toLowerCase())).length
    : 0
}

async function probeAddress(host, port) {
  const url = `http://${host}:${port}/api/generation-tasks?view=summary&status=running&status=queued&limit=1`
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: 'error' })
    if (!response.ok) return { state: 'unavailable' }
    const payload = await response.json()
    const items = taskItems(payload)
    if (!Array.isArray(items) || (payload?.error != null && payload.error !== '')) return { state: 'unavailable' }
    const { total } = payload
    if (Number.isSafeInteger(total) && total >= items.length) return { state: 'confirmed', activeCount: total }
    // Older local runtimes ignore the summary view and return the full task list.
    if (total === undefined && (Array.isArray(payload) || Array.isArray(payload?.tasks)) &&
      items.every(item => typeof item?.status === 'string')) {
      return { state: 'confirmed', activeCount: countActiveGenerationTasks(payload) }
    }
    return { state: 'unavailable' }
  } catch (error) {
    return { state: closedConnectionCodes.has(error.cause?.code) ? 'offline' : 'unavailable' }
  }
}

export async function probeGenerationQueue(port, hosts = ['127.0.0.1', '[::1]']) {
  const results = await Promise.all(hosts.map(host => probeAddress(host, port)))
  const activeCount = Math.max(0, ...results.map(result => result.activeCount ?? 0))
  if (activeCount > 0) return { state: 'confirmed', activeCount }
  if (results.some(result => result.state === 'unavailable')) return { state: 'unavailable' }
  if (results.some(result => result.state === 'confirmed')) return { state: 'confirmed', activeCount: 0 }
  return { state: 'offline' }
}
