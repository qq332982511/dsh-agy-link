// Proxy-aware & account-isolated fetch for Google endpoints.
//
// Node's built-in fetch ignores HTTP_PROXY/HTTPS_PROXY env vars, which
// silently broke every quota/OAuth call behind a proxy ("fetch failed"
// while curl worked). We use undici's OWN fetch with EnvHttpProxyAgent:
// mixing an external undici dispatcher into Node's built-in fetch throws
// UND_ERR_INVALID_ARG (bundled-undici version skew), so the dispatcher and
// the fetch must come from the same undici copy.
//
// Anti-correlation invariant: dispatchers are keyed by `accountScope@@proxy`
// so two Google accounts sharing one proxy never multiplex Bearer tokens over
// the same upstream TCP socket / TLS session.
import { Agent, EnvHttpProxyAgent, ProxyAgent, fetch as undiciFetch } from 'undici'
import { getActiveClashProxyUrl } from '../runtime/net/account-env.ts'
import { detectSystemProxy } from './wincred.ts'

let defaultEnvAgent: EnvHttpProxyAgent | null = null
let directAgent: Agent | null = null
const perProxyAgents = new Map<string, ProxyAgent>()
const perScopeEnvAgents = new Map<string, EnvHttpProxyAgent>()

const MAX_CACHED_AGENTS = 32

function getDefaultEnvAgent(): EnvHttpProxyAgent {
  defaultEnvAgent ??= new EnvHttpProxyAgent()
  return defaultEnvAgent
}

function getDirectAgent(): Agent {
  directAgent ??= new Agent({ connect: { autoSelectFamily: true } })
  return directAgent
}

/** Normalize schemeless `host:port` to `http://` and `socks5h://` to `socks5://` for undici ProxyAgent. */
export function normalizeProxyUrl(raw: string): string {
  const s = raw.trim()
  if (!s) return ''
  if (/^[a-zA-Z0-9.-]+:\d+$/.test(s)) return `http://${s}`
  if (/^socks5h:\/\//i.test(s)) return `socks5://${s.slice('socks5h://'.length)}`
  return s
}

/** Include nested fetch `err.cause` (e.g. ECONNREFUSED/ETIMEDOUT) in a single diagnostic string. */
export function formatFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const cause = (err as { cause?: unknown }).cause
  if (!cause || typeof cause !== 'object') return err.message
  const c = cause as { code?: unknown; message?: unknown }
  const parts = [typeof c.code === 'string' ? c.code : '', typeof c.message === 'string' ? c.message : ''].filter(Boolean)
  if (parts.length === 0) return err.message
  const suffix = parts.join(': ')
  return err.message.includes(suffix) ? err.message : `${err.message} (${suffix})`
}

export function dispatcherKeyFor(proxyUrl?: string, accountScope?: string): string {
  const scope = accountScope && accountScope.trim() !== '' ? accountScope.trim() : 'global'
  const effective = normalizeProxyUrl(
    (getActiveClashProxyUrl() ?? '').trim() || (proxyUrl ?? '').trim() || (detectSystemProxy() ?? '').trim(),
  ) || 'env'
  return `${scope}@@${effective}`
}

export function agentForScope(proxyUrl?: string, accountScope?: string): EnvHttpProxyAgent | ProxyAgent {
  const effective = normalizeProxyUrl(
    (getActiveClashProxyUrl() ?? '').trim() || (proxyUrl ?? '').trim() || (detectSystemProxy() ?? '').trim(),
  )
  if (effective) {
    const parsed = new URL(effective)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'socks5:') {
      const key = dispatcherKeyFor(effective, accountScope)
      let agent = perProxyAgents.get(key)
      if (agent) {
        // Refresh LRU recency so primary/hot accounts are never evicted first.
        perProxyAgents.delete(key)
        perProxyAgents.set(key, agent)
      } else {
        if (perProxyAgents.size >= MAX_CACHED_AGENTS) {
          const oldestKey = perProxyAgents.keys().next().value
          if (oldestKey !== undefined) {
            const old = perProxyAgents.get(oldestKey)
            perProxyAgents.delete(oldestKey)
            void old?.close().catch(() => undefined)
          }
        }
        agent = new ProxyAgent(effective)
        perProxyAgents.set(key, agent)
      }
      return agent
    }
  }
  if (accountScope && accountScope.trim() !== '') {
    const scopeKey = accountScope.trim()
    let envScoped = perScopeEnvAgents.get(scopeKey)
    if (envScoped) {
      perScopeEnvAgents.delete(scopeKey)
      perScopeEnvAgents.set(scopeKey, envScoped)
    } else {
      if (perScopeEnvAgents.size >= MAX_CACHED_AGENTS) {
        const oldestKey = perScopeEnvAgents.keys().next().value
        if (oldestKey !== undefined) {
          const old = perScopeEnvAgents.get(oldestKey)
          perScopeEnvAgents.delete(oldestKey)
          void old?.close().catch(() => undefined)
        }
      }
      envScoped = new EnvHttpProxyAgent()
      perScopeEnvAgents.set(scopeKey, envScoped)
    }
    return envScoped
  }
  return getDefaultEnvAgent()
}

/** Close cached per-proxy, per-account, and default dispatchers on plugin disposal. */
export async function closeProxyAgents(): Promise<void> {
  const agents: Array<{ close(): Promise<void> }> = [
    ...perProxyAgents.values(),
    ...perScopeEnvAgents.values(),
  ]
  if (defaultEnvAgent !== null) {
    agents.push(defaultEnvAgent)
    defaultEnvAgent = null
  }
  if (directAgent !== null) {
    agents.push(directAgent)
    directAgent = null
  }
  perProxyAgents.clear()
  perScopeEnvAgents.clear()
  await Promise.allSettled(agents.map((a) => a.close()))
}

export const AGY_FETCH_TIMEOUT_MS = 10_000

/** fetch() honoring env/per-account proxies and per-account connection-pool isolation. */
export function agyFetch(
  url: string,
  init: RequestInit = {},
  proxyUrl?: string,
  accountScope?: string,
  timeoutMs = AGY_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const callerSignal = (init as { signal?: AbortSignal | null }).signal ?? undefined
  const signal = callerSignal !== undefined
    ? AbortSignal.any([AbortSignal.timeout(timeoutMs), callerSignal])
    : AbortSignal.timeout(timeoutMs)
  return undiciFetch(url, {
    ...(init as object),
    signal,
    dispatcher: agentForScope(proxyUrl, accountScope),
  }) as unknown as Promise<Response>
}

/** Direct fetch() bypassing proxy agents (used as a fallback when an auto-detected proxy is unreachable). */
export function agyFetchDirect(
  url: string,
  init: RequestInit = {},
  timeoutMs = AGY_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const callerSignal = (init as { signal?: AbortSignal | null }).signal ?? undefined
  const signal = callerSignal !== undefined
    ? AbortSignal.any([AbortSignal.timeout(timeoutMs), callerSignal])
    : AbortSignal.timeout(timeoutMs)
  return undiciFetch(url, {
    ...(init as object),
    signal,
    dispatcher: getDirectAgent(),
  }) as unknown as Promise<Response>
}
