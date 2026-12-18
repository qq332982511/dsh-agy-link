// Pure Clash / Mihomo subscription, YAML runtime builder, URL masking, and
// platform binary selection helpers. Zero I/O, safe for both host and client.

export const CLASH_PROXY_GROUP = 'AGY_PROXY'
export const CLASH_AUTO_GROUP = 'AGY_AUTO'
export const DEFAULT_MIHOMO_VERSION = 'v1.19.35'
export const CLASH_DELAY_TEST_URL = 'https://www.gstatic.com/generate_204'

export type ClashRuntimeState = 'stopped' | 'starting' | 'running' | 'error'

export interface ClashSubscriptionInfo {
  upload?: number
  download?: number
  total?: number
  expire?: number
}

export interface ClashNodeInfo {
  name: string
  type: string
  delay?: number | null
  alive?: boolean
}

export interface ClashPublicView {
  enabled: boolean
  state: ClashRuntimeState
  proxyUrl: string | null
  subscriptionConfigured: boolean
  subscriptionMasked: string
  selectedNode: string
  activeNode: string
  nodes: ClashNodeInfo[]
  binPath: string | null
  binInstalled: boolean
  coreVersion: string | null
  lastUpdatedAt: number | null
  subscriptionInfo: ClashSubscriptionInfo | null
  lastError: string | null
}

export function defaultClashPublicView(): ClashPublicView {
  return {
    enabled: false,
    state: 'stopped',
    proxyUrl: null,
    subscriptionConfigured: false,
    subscriptionMasked: '',
    selectedNode: CLASH_AUTO_GROUP,
    activeNode: '',
    nodes: [],
    binPath: null,
    binInstalled: false,
    coreVersion: null,
    lastUpdatedAt: null,
    subscriptionInfo: null,
    lastError: null,
  }
}

const INFO_DUMMY_NODE_RE = /(?:网址|剩余流量|过期时间|套餐|购买|有效|回家页|官网|订阅|到期|重置|traffic|expire|subscription)/i

export function isInfoDummyNodeName(name: string): boolean {
  return INFO_DUMMY_NODE_RE.test(name.trim())
}

/** Validate a Clash subscription URL (http/https only, single-line, valid host). */
export function validateClashSubscriptionUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return 'subscriptionUrl is required'
  if (/[\r\n\0]/.test(trimmed)) return 'subscriptionUrl contains control characters'
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return 'subscriptionUrl must be a valid http(s) URL'
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'subscriptionUrl must use http or https'
  }
  if (!parsed.hostname) return 'subscriptionUrl must include a hostname'
  return null
}

/** Mask subscription path tokens and query params before exposing in status or logs. */
export function maskClashSubscriptionUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    const segs = u.pathname.split('/').filter(Boolean)
    const maskedPath = segs.length === 0
      ? ''
      : '/' + segs.map((seg, i) => (i === 0 && seg.length <= 8 && segs.length > 1 ? seg : '••••••')).join('/')
    const queryKeys = [...new Set([...u.searchParams.keys()])]
    const maskedQuery = queryKeys.length > 0 ? `?${queryKeys.map((k) => `${k}=•••`).join('&')}` : ''
    return `${u.protocol}//${u.host}${maskedPath}${maskedQuery}`
  } catch {
    return '••••••'
  }
}

/** Parse Clash `subscription-userinfo` HTTP header (`upload=..; download=..; total=..; expire=..`). */
export function parseSubscriptionUserinfo(header: string | null | undefined): ClashSubscriptionInfo | null {
  if (!header || !header.trim()) return null
  const out: ClashSubscriptionInfo = {}
  for (const part of header.split(';')) {
    const [kRaw, vRaw] = part.split('=')
    if (!kRaw || !vRaw) continue
    const key = kRaw.trim().toLowerCase()
    const num = Number(vRaw.trim())
    if (!Number.isFinite(num) || num < 0) continue
    if (key === 'upload') out.upload = num
    else if (key === 'download') out.download = num
    else if (key === 'total') out.total = num
    else if (key === 'expire') out.expire = num
  }
  return Object.keys(out).length > 0 ? out : null
}

/** Decode base64-wrapped Clash YAML if the subscription response is not plain YAML. */
export function maybeDecodeBase64Yaml(raw: string): string {
  const trimmed = raw.replace(/^\uFEFF/, '').trim()
  if (!trimmed) return ''
  if (/^(?:proxies|proxy-providers|proxy-groups|port|mixed-port):/m.test(trimmed)) return trimmed
  if (/^[A-Za-z0-9+/=_-]+$/.test(trimmed.replace(/\s+/g, '')) && trimmed.length >= 32) {
    try {
      const normalized = trimmed.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
      const decoded = Buffer.from(normalized, 'base64').toString('utf8').replace(/^\uFEFF/, '').trim()
      if (/^(?:proxies|proxy-providers|proxy-groups):/m.test(decoded)) return decoded
    } catch {
      return trimmed
    }
  }
  return trimmed
}

/** Extract a top-level YAML block (`sectionKey:` plus all indented/list body lines). */
export function extractYamlTopLevelSection(yaml: string, sectionKey: string): string | null {
  const lines = yaml.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const startRe = new RegExp(`^${sectionKey}\\s*:(.*)$`)
  const topKeyRe = /^[A-Za-z0-9_.-]+\s*:/
  let startIdx = -1
  for (let i = 0; i < lines.length; i++) {
    if (startRe.test(lines[i]!)) {
      startIdx = i
      break
    }
  }
  if (startIdx < 0) return null
  const out: string[] = [lines[startIdx]!]
  const inlineVal = lines[startIdx]!.match(startRe)?.[1]?.trim() ?? ''
  if (inlineVal !== '' && !inlineVal.startsWith('#')) {
    // Inline scalar/flow value (e.g. `proxies: []`)
    return out.join('\n')
  }
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      out.push(line)
      continue
    }
    if (!/^\s/.test(line) && !line.startsWith('-') && topKeyRe.test(line)) {
      break
    }
    out.push(line)
  }
  while (out.length > 1 && out[out.length - 1]!.trim() === '') out.pop()
  return out.join('\n')
}

function unquoteYamlString(raw: string): string {
  const s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s) as string
      } catch {
        return s.slice(1, -1)
      }
    }
    return s.slice(1, -1).replace(/''/g, "'")
  }
  return s
}

/** Extract proxy `{ name, type }` entries from a `proxies:` YAML block (supports JSON flow and YAML block forms). */
export function extractNodesFromProxiesYaml(proxiesBlock: string | null): ClashNodeInfo[] {
  if (!proxiesBlock) return []
  const lines = proxiesBlock.replace(/\r\n/g, '\n').split('\n')
  const nodes: ClashNodeInfo[] = []
  const seen = new Set<string>()
  let curName: string | null = null
  let curType = 'Proxy'

  const flush = (): void => {
    if (curName && !seen.has(curName)) {
      seen.add(curName)
      nodes.push({ name: curName, type: curType })
    }
    curName = null
    curType = 'Proxy'
  }

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    if (trimmed.startsWith('- {')) {
      flush()
      const flow = trimmed.slice(2).trim()
      let parsed: Record<string, unknown> | null = null
      try {
        parsed = JSON.parse(flow) as Record<string, unknown>
      } catch {
        parsed = null
      }
      if (parsed && typeof parsed.name === 'string' && parsed.name.trim()) {
        const name = parsed.name.trim()
        const type = typeof parsed.type === 'string' && parsed.type.trim() ? parsed.type.trim() : 'Proxy'
        if (!seen.has(name)) {
          seen.add(name)
          nodes.push({ name, type })
        }
        continue
      }
      const nameMatch = flow.match(/(?:^|[,{\s])["']?name["']?\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,}]+)/)
      const typeMatch = flow.match(/(?:^|[,{\s])["']?type["']?\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,}]+)/)
      if (nameMatch?.[1]) {
        const name = unquoteYamlString(nameMatch[1])
        const type = typeMatch?.[1] ? unquoteYamlString(typeMatch[1]) : 'Proxy'
        if (name && !seen.has(name)) {
          seen.add(name)
          nodes.push({ name, type })
        }
      }
      continue
    }

    const itemNameMatch = trimmed.match(/^-\s+name\s*:\s*(.+)$/)
    if (itemNameMatch?.[1]) {
      flush()
      curName = unquoteYamlString(itemNameMatch[1])
      continue
    }
    if (trimmed.startsWith('- ')) {
      flush()
      continue
    }
    const nameMatch = trimmed.match(/^name\s*:\s*(.+)$/)
    if (nameMatch?.[1] && curName === null) {
      curName = unquoteYamlString(nameMatch[1])
      continue
    }
    const typeMatch = trimmed.match(/^type\s*:\s*(.+)$/)
    if (typeMatch?.[1] && curName !== null) {
      curType = unquoteYamlString(typeMatch[1])
    }
  }
  flush()
  return nodes
}

const EXCLUDE_INFO_FILTER = '网址|剩余流量|过期时间|套餐|购买|有效|回家页|官网|订阅|到期|Traffic|Expire'

/**
 * Build a safe, self-contained Mihomo runtime YAML from a raw Clash subscription.
 * Forces loopback-only mixed-port & authenticated external-controller, disables
 * privileged DNS/TUN listeners, and routes all non-LAN traffic via `AGY_PROXY`.
 */
export function buildManagedClashRuntimeYaml(opts: {
  rawSubscriptionYaml: string
  mixedPort: number
  controllerPort: number
  secret: string
}): { yaml: string; nodes: ClashNodeInfo[]; hasProxyProviders: boolean } {
  const decoded = maybeDecodeBase64Yaml(opts.rawSubscriptionYaml)
  const proxiesBlock = extractYamlTopLevelSection(decoded, 'proxies')
  const providersBlock = extractYamlTopLevelSection(decoded, 'proxy-providers')
  const nodes = extractNodesFromProxiesYaml(proxiesBlock)
  const hasProxyProviders = Boolean(providersBlock && providersBlock.split('\n').length > 1)
  if (nodes.length === 0 && !hasProxyProviders) {
    throw new Error('Subscription does not contain any Clash proxies or proxy-providers')
  }

  const usableNodes = nodes.filter((n) => !isInfoDummyNodeName(n.name))
  const useExcludeFilter = usableNodes.length > 0 || hasProxyProviders
  const excludeLine = useExcludeFilter ? `    exclude-filter: "${EXCLUDE_INFO_FILTER}"\n` : ''

  const sections: string[] = [
    `mixed-port: ${opts.mixedPort}`,
    `allow-lan: false`,
    `bind-address: '127.0.0.1'`,
    `mode: rule`,
    `log-level: warning`,
    `ipv6: false`,
    `unified-delay: true`,
    `tcp-concurrent: true`,
    `external-controller: '127.0.0.1:${opts.controllerPort}'`,
    `secret: ${JSON.stringify(opts.secret)}`,
    `profile:`,
    `  store-selected: false`,
    `dns:`,
    `  enable: false`,
    `tun:`,
    `  enable: false`,
  ]
  if (proxiesBlock) sections.push('', proxiesBlock)
  if (hasProxyProviders && providersBlock) sections.push('', providersBlock)

  sections.push(
    '',
    'proxy-groups:',
    `  - name: ${CLASH_PROXY_GROUP}`,
    `    type: select`,
    `    proxies:`,
    `      - ${CLASH_AUTO_GROUP}`,
    `    include-all: true`,
    ...(excludeLine ? [excludeLine.trimEnd()] : []),
    `  - name: ${CLASH_AUTO_GROUP}`,
    `    type: url-test`,
    `    include-all: true`,
    ...(excludeLine ? [excludeLine.trimEnd()] : []),
    `    url: '${CLASH_DELAY_TEST_URL}'`,
    `    interval: 300`,
    `    tolerance: 50`,
    '',
    'rules:',
    '  - IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
    '  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
    '  - IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
    '  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
    '  - IP-CIDR6,::1/128,DIRECT,no-resolve',
    '  - IP-CIDR6,fc00::/7,DIRECT,no-resolve',
    `  - MATCH,${CLASH_PROXY_GROUP}`,
    '',
  )

  return {
    yaml: sections.join('\n'),
    nodes: usableNodes.length > 0 ? usableNodes : nodes,
    hasProxyProviders,
  }
}

/** Resolve the official MetaCubeX/mihomo release asset name for the host OS/arch. */
export function selectMihomoAsset(
  platform: NodeJS.Platform,
  arch: string,
  versionTag = DEFAULT_MIHOMO_VERSION,
): { assetName: string; archive: 'gz' | 'zip'; binName: string } | null {
  if (platform === 'linux') {
    if (arch === 'x64') return { assetName: `mihomo-linux-amd64-compatible-${versionTag}.gz`, archive: 'gz', binName: 'mihomo' }
    if (arch === 'arm64') return { assetName: `mihomo-linux-arm64-${versionTag}.gz`, archive: 'gz', binName: 'mihomo' }
    return null
  }
  if (platform === 'darwin') {
    if (arch === 'arm64') return { assetName: `mihomo-darwin-arm64-${versionTag}.gz`, archive: 'gz', binName: 'mihomo' }
    if (arch === 'x64') return { assetName: `mihomo-darwin-amd64-compatible-${versionTag}.gz`, archive: 'gz', binName: 'mihomo' }
    return null
  }
  if (platform === 'win32') {
    if (arch === 'x64') return { assetName: `mihomo-windows-amd64-compatible-${versionTag}.zip`, archive: 'zip', binName: 'mihomo.exe' }
    if (arch === 'arm64') return { assetName: `mihomo-windows-arm64-${versionTag}.zip`, archive: 'zip', binName: 'mihomo.exe' }
    return null
  }
  return null
}
