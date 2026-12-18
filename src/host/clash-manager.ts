// Managed Clash / Mihomo sidecar proxy service for dsh-agy-link.
//
// Downloads/parses Clash subscription YAML, runs an isolated loopback-only
// `mihomo` process (no root DNS/TUN, authenticated controller API), switches
// nodes live without restart, measures latency, and exposes the local mixed
// proxy URL so ALL outbound `agy` + OAuth + quota traffic routes through it.
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import {
  buildManagedClashRuntimeYaml,
  CLASH_AUTO_GROUP,
  CLASH_DELAY_TEST_URL,
  CLASH_PROXY_GROUP,
  extractNodesFromProxiesYaml,
  extractYamlTopLevelSection,
  isInfoDummyNodeName,
  maskClashSubscriptionUrl,
  maybeDecodeBase64Yaml,
  parseSubscriptionUserinfo,
  validateClashSubscriptionUrl,
  type ClashNodeInfo,
  type ClashPublicView,
  type ClashRuntimeState,
  type ClashSubscriptionInfo,
} from '../common/clash.ts'
import { killTree } from '../runtime/agy/process.ts'
import { allocateLoopbackPort, clashStateDir, downloadMihomoBinary, probeClashVersion, resolveClashBinary } from './clash-binary.ts'
import { agyFetch, agyFetchDirect, formatFetchError } from './net.ts'

interface PersistedClashConfig {
  enabled: boolean
  subscriptionUrl: string
  selectedNode: string
  binPath?: string
  lastUpdatedAt: number | null
  subscriptionInfo: ClashSubscriptionInfo | null
}

function defaultPersistedConfig(): PersistedClashConfig {
  return {
    enabled: false,
    subscriptionUrl: '',
    selectedNode: CLASH_AUTO_GROUP,
    lastUpdatedAt: null,
    subscriptionInfo: null,
  }
}

export interface ClashProxyManagerDeps {
  dir?: string
  log?: (msg: string, level?: 'info' | 'warn') => void
  fetchSubscription?: (url: string) => Promise<{ body: string; userinfoHeader: string | null }>
  ensureBinary?: (dir: string, configuredBin?: string) => Promise<{ binPath: string; version: string | null }>
}

export class ClashProxyManager {
  private readonly dir: string
  private readonly configPath: string
  private readonly subPath: string
  private readonly runtimeYamlPath: string
  private readonly log: (msg: string, level?: 'info' | 'warn') => void
  private readonly fetchSubImpl?: ClashProxyManagerDeps['fetchSubscription']
  private readonly ensureBinImpl?: ClashProxyManagerDeps['ensureBinary']

  private persisted: PersistedClashConfig
  private runtimeState: ClashRuntimeState = 'stopped'
  private child: ChildProcess | null = null
  private mixedPort = 0
  private controllerPort = 0
  private secret = ''
  private binPath: string | null = null
  private coreVersion: string | null = null
  private nodes: ClashNodeInfo[] = []
  private activeNode = ''
  private lastError: string | null = null
  private readonly delays = new Map<string, number | null>()
  private opLock: Promise<unknown> = Promise.resolve()
  private disposed = false

  onChange?: () => void

  constructor(deps: ClashProxyManagerDeps = {}) {
    this.dir = deps.dir ?? clashStateDir()
    this.configPath = join(this.dir, 'config.json')
    this.subPath = join(this.dir, 'subscription.yaml')
    this.runtimeYamlPath = join(this.dir, 'runtime.yaml')
    this.log = deps.log ?? (() => undefined)
    this.fetchSubImpl = deps.fetchSubscription
    this.ensureBinImpl = deps.ensureBinary
    this.persisted = this.loadConfig()
    this.binPath = resolveClashBinary(this.persisted.binPath, this.dir)
    this.refreshPreviewNodesFromDisk()
  }

  /** Loopback HTTP/SOCKS mixed proxy URL when Clash is actively running, else undefined. */
  activeProxyUrl(): string | undefined {
    if (!this.persisted.enabled || this.runtimeState !== 'running' || this.mixedPort <= 0) return undefined
    return `http://127.0.0.1:${this.mixedPort}`
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opLock.then(fn, fn)
    this.opLock = next.then(() => undefined, () => undefined)
    return next
  }

  private loadConfig(): PersistedClashConfig {
    try {
      if (!existsSync(this.configPath)) return defaultPersistedConfig()
      const raw = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<PersistedClashConfig>
      return {
        enabled: raw.enabled === true,
        subscriptionUrl: typeof raw.subscriptionUrl === 'string' ? raw.subscriptionUrl : '',
        selectedNode: typeof raw.selectedNode === 'string' && raw.selectedNode.trim() ? raw.selectedNode.trim() : CLASH_AUTO_GROUP,
        ...(typeof raw.binPath === 'string' && raw.binPath.trim() ? { binPath: raw.binPath.trim() } : {}),
        lastUpdatedAt: typeof raw.lastUpdatedAt === 'number' && Number.isFinite(raw.lastUpdatedAt) ? raw.lastUpdatedAt : null,
        subscriptionInfo: raw.subscriptionInfo && typeof raw.subscriptionInfo === 'object' ? raw.subscriptionInfo : null,
      }
    } catch {
      return defaultPersistedConfig()
    }
  }

  private saveConfig(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    writeFileAtomicSync(this.configPath, JSON.stringify(this.persisted, null, 2), 0o600)
    if (process.platform !== 'win32') chmodSync(this.configPath, 0o600)
  }

  private refreshPreviewNodesFromDisk(): void {
    try {
      if (!existsSync(this.subPath)) {
        this.nodes = []
        return
      }
      const raw = readFileSync(this.subPath, 'utf8')
      const decoded = maybeDecodeBase64Yaml(raw)
      const parsed = extractNodesFromProxiesYaml(extractYamlTopLevelSection(decoded, 'proxies'))
      const usable = parsed.filter((n) => !isInfoDummyNodeName(n.name))
      const list = usable.length > 0 ? usable : parsed
      this.nodes = list.map((n) => ({
        ...n,
        ...(this.delays.has(n.name) ? { delay: this.delays.get(n.name) } : {}),
      }))
    } catch {
      this.nodes = []
    }
  }

  /** Auto-start Clash on plugin boot when previously enabled with a saved subscription. */
  async startIfEnabled(): Promise<void> {
    if (!this.persisted.enabled || !existsSync(this.subPath) || this.disposed) return
    await this.runSerialized(async () => {
      if (!this.persisted.enabled || this.runtimeState === 'running' || this.disposed) return
      try {
        await this.startProcessInternal()
      } catch (err) {
        this.runtimeState = 'error'
        this.lastError = formatFetchError(err)
        this.log(`clash auto-start failed: ${this.lastError}`, 'warn')
        this.onChange?.()
      }
    })
  }

  /** Fetch and validate a Clash subscription URL, persisting YAML and refreshing nodes. */
  updateSubscription(rawUrl?: string): Promise<ClashPublicView> {
    return this.runSerialized(async () => {
      const targetUrl = (rawUrl?.trim() || this.persisted.subscriptionUrl.trim())
      const err = validateClashSubscriptionUrl(targetUrl)
      if (err !== null) {
        this.lastError = err
        throw new Error(err)
      }
      const { body, userinfoHeader } = await this.fetchSubscriptionContent(targetUrl)
      // Validate subscription parses into a runnable Clash runtime config before saving.
      const built = buildManagedClashRuntimeYaml({
        rawSubscriptionYaml: body,
        mixedPort: 7890,
        controllerPort: 9090,
        secret: 'probe',
      })
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      writeFileAtomicSync(this.subPath, body, 0o600)
      if (process.platform !== 'win32') chmodSync(this.subPath, 0o600)

      this.persisted.subscriptionUrl = targetUrl
      this.persisted.lastUpdatedAt = Date.now()
      this.persisted.subscriptionInfo = parseSubscriptionUserinfo(userinfoHeader)
      this.lastError = null
      this.delays.clear()
      this.nodes = built.nodes
      if (
        this.persisted.selectedNode !== CLASH_AUTO_GROUP
        && !built.nodes.some((n) => n.name === this.persisted.selectedNode)
      ) {
        this.persisted.selectedNode = CLASH_AUTO_GROUP
      }
      this.saveConfig()
      this.log(`clash subscription updated (${built.nodes.length} nodes)`)

      if (this.persisted.enabled) {
        await this.startProcessInternal()
      } else {
        this.onChange?.()
      }
      return this.getPublicView()
    })
  }

  /** Enable (starting mihomo, auto-downloading core if missing) or disable the Clash proxy. */
  setEnabled(enabled: boolean): Promise<ClashPublicView> {
    return this.runSerialized(async () => {
      if (!enabled) {
        this.persisted.enabled = false
        this.lastError = null
        this.saveConfig()
        await this.stopProcessInternal()
        this.onChange?.()
        return this.getPublicView()
      }
      if (!existsSync(this.subPath)) {
        if (!this.persisted.subscriptionUrl.trim()) {
          this.lastError = 'Configure a Clash subscription URL first'
          throw new Error(this.lastError)
        }
        const { body, userinfoHeader } = await this.fetchSubscriptionContent(this.persisted.subscriptionUrl)
        buildManagedClashRuntimeYaml({ rawSubscriptionYaml: body, mixedPort: 7890, controllerPort: 9090, secret: 'probe' })
        mkdirSync(this.dir, { recursive: true, mode: 0o700 })
        writeFileAtomicSync(this.subPath, body, 0o600)
        this.persisted.lastUpdatedAt = Date.now()
        this.persisted.subscriptionInfo = parseSubscriptionUserinfo(userinfoHeader)
      }
      this.persisted.enabled = true
      this.lastError = null
      this.saveConfig()
      try {
        await this.startProcessInternal()
      } catch (err) {
        this.persisted.enabled = false
        this.runtimeState = 'error'
        this.lastError = formatFetchError(err)
        this.saveConfig()
        this.onChange?.()
        throw err
      }
      return this.getPublicView()
    })
  }

  /** Explicitly install/download the mihomo core binary if not already present. */
  installCore(): Promise<ClashPublicView> {
    return this.runSerialized(async () => {
      await this.ensureCoreBinary()
      this.lastError = null
      this.onChange?.()
      return this.getPublicView()
    })
  }

  /** Select a proxy node (or `AGY_AUTO`). Applies live via mihomo controller without restart. */
  selectNode(nodeName: string): Promise<ClashPublicView> {
    return this.runSerialized(async () => {
      const target = nodeName.trim()
      if (!target) throw new Error('node name is required')
      this.persisted.selectedNode = target
      this.saveConfig()
      if (this.runtimeState === 'running' && this.controllerPort > 0) {
        await this.applyNodeSelectionOnController(target)
        await this.syncNodesFromController().catch(() => undefined)
      }
      this.lastError = null
      this.onChange?.()
      return this.getPublicView()
    })
  }

  /** Measure latency (ms) for one node or all nodes via the running mihomo controller API. */
  testDelay(nodeName?: string): Promise<ClashPublicView> {
    return this.runSerialized(async () => {
      if (this.runtimeState !== 'running' || this.controllerPort <= 0) {
        throw new Error('Enable Clash proxy before testing node latency')
      }
      await this.syncNodesFromController().catch(() => undefined)
      const targets = nodeName?.trim()
        ? [nodeName.trim()]
        : this.nodes.map((n) => n.name)
      const concurrency = 6
      let idx = 0
      const worker = async (): Promise<void> => {
        while (idx < targets.length) {
          const name = targets[idx++]!
          const delay = await this.probeNodeDelay(name)
          this.delays.set(name, delay)
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, () => worker()))
      this.nodes = this.nodes.map((n) => ({
        ...n,
        delay: this.delays.has(n.name) ? (this.delays.get(n.name) ?? null) : (n.delay ?? null),
      }))
      this.onChange?.()
      return this.getPublicView()
    })
  }

  /** Stop Clash and clear saved subscription and node configuration. */
  clear(): Promise<ClashPublicView> {
    return this.runSerialized(async () => {
      await this.stopProcessInternal()
      this.persisted = defaultPersistedConfig()
      this.nodes = []
      this.activeNode = ''
      this.delays.clear()
      this.lastError = null
      for (const f of [this.subPath, this.runtimeYamlPath]) {
        rmSync(f, { force: true })
      }
      this.saveConfig()
      this.onChange?.()
      return this.getPublicView()
    })
  }

  getPublicView(): ClashPublicView {
    return {
      enabled: this.persisted.enabled,
      state: this.runtimeState,
      proxyUrl: this.activeProxyUrl() ?? null,
      subscriptionConfigured: Boolean(this.persisted.subscriptionUrl.trim()) && existsSync(this.subPath),
      subscriptionMasked: maskClashSubscriptionUrl(this.persisted.subscriptionUrl),
      selectedNode: this.persisted.selectedNode,
      activeNode: this.activeNode || (this.persisted.selectedNode === CLASH_AUTO_GROUP ? '' : this.persisted.selectedNode),
      nodes: this.nodes.map((n) => ({ ...n })),
      binPath: this.binPath,
      binInstalled: Boolean(this.binPath && existsSync(this.binPath)),
      coreVersion: this.coreVersion,
      lastUpdatedAt: this.persisted.lastUpdatedAt,
      subscriptionInfo: this.persisted.subscriptionInfo ? { ...this.persisted.subscriptionInfo } : null,
      lastError: this.lastError,
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.child) {
      killTree(this.child)
      this.child = null
    }
    this.mixedPort = 0
    this.controllerPort = 0
    this.runtimeState = 'stopped'
  }

  private async fetchSubscriptionContent(url: string): Promise<{ body: string; userinfoHeader: string | null }> {
    if (this.fetchSubImpl) return this.fetchSubImpl(url)
    const init: RequestInit = {
      headers: {
        'User-Agent': 'clash-verge/v2.0.0',
        Accept: 'text/yaml, text/plain, */*',
      },
      redirect: 'follow',
    }
    let res: Response
    try {
      res = await agyFetchDirect(url, init, 20_000)
    } catch (directErr) {
      const runningProxy = this.activeProxyUrl()
      if (runningProxy) {
        res = await agyFetch(url, init, runningProxy, 'clash-sub', 20_000)
      } else {
        throw new Error(`Failed to fetch Clash subscription: ${formatFetchError(directErr)}`)
      }
    }
    if (!res.ok) {
      throw new Error(`Clash subscription HTTP ${res.status}`)
    }
    const body = await res.text()
    return { body, userinfoHeader: res.headers.get('subscription-userinfo') }
  }

  private async ensureCoreBinary(): Promise<string> {
    if (this.ensureBinImpl) {
      const resolved = await this.ensureBinImpl(this.dir, this.persisted.binPath)
      this.binPath = resolved.binPath
      this.coreVersion = resolved.version
      return resolved.binPath
    }
    const existing = resolveClashBinary(this.persisted.binPath, this.dir)
    if (existing) {
      this.binPath = existing
      if (!this.coreVersion) this.coreVersion = await probeClashVersion(existing)
      return existing
    }
    const installed = await downloadMihomoBinary({ destDir: this.dir, log: (m) => this.log(m) })
    this.binPath = installed.binPath
    this.coreVersion = installed.version
    return installed.binPath
  }

  private async stopProcessInternal(): Promise<void> {
    const proc = this.child
    this.child = null
    this.mixedPort = 0
    this.controllerPort = 0
    this.secret = ''
    this.activeNode = ''
    this.runtimeState = 'stopped'
    if (!proc) return
    killTree(proc)
    await new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.killed) {
        resolve()
        return
      }
      const timer = setTimeout(() => resolve(), 2_000)
      timer.unref?.()
      proc.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  private async startProcessInternal(): Promise<void> {
    await this.stopProcessInternal()
    if (this.disposed) return
    this.runtimeState = 'starting'
    this.lastError = null
    this.onChange?.()

    const bin = await this.ensureCoreBinary()
    const rawSub = readFileSync(this.subPath, 'utf8')
    const mixedPort = await allocateLoopbackPort()
    const controllerPort = await allocateLoopbackPort()
    const secret = randomBytes(16).toString('hex')
    const built = buildManagedClashRuntimeYaml({
      rawSubscriptionYaml: rawSub,
      mixedPort,
      controllerPort,
      secret,
    })
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    writeFileAtomicSync(this.runtimeYamlPath, built.yaml, 0o600)
    if (process.platform !== 'win32') chmodSync(this.runtimeYamlPath, 0o600)

    const stderrChunks: string[] = []
    const child = spawn(bin, ['-d', this.dir, '-f', this.runtimeYamlPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const pushErr = (chunk: Buffer): void => {
      const s = chunk.toString('utf8')
      if (stderrChunks.length < 20) stderrChunks.push(s)
    }
    child.stdout?.on('data', pushErr)
    child.stderr?.on('data', pushErr)

    let earlyExit: string | null = null
    child.on('exit', (code, sig) => {
      const msg = `mihomo exited (code=${String(code)}, sig=${String(sig)})`
      earlyExit = msg
      if (this.child === child) {
        this.child = null
        this.mixedPort = 0
        this.controllerPort = 0
        if (this.persisted.enabled && !this.disposed) {
          this.runtimeState = 'error'
          this.lastError = stderrChunks.join('').trim().split(/\r?\n/).slice(-2).join(' ') || msg
          this.log(`clash process stopped unexpectedly: ${this.lastError}`, 'warn')
          this.onChange?.()
        }
      }
    })

    this.child = child
    this.mixedPort = mixedPort
    this.controllerPort = controllerPort
    this.secret = secret

    const ready = await this.waitForControllerReady(10_000, () => earlyExit)
    if (!ready) {
      const detail = stderrChunks.join('').trim().split(/\r?\n/).slice(-3).join(' ') || earlyExit || 'mihomo controller did not become ready'
      await this.stopProcessInternal()
      throw new Error(detail)
    }

    this.runtimeState = 'running'
    if (this.persisted.selectedNode && this.persisted.selectedNode !== CLASH_AUTO_GROUP) {
      await this.applyNodeSelectionOnController(this.persisted.selectedNode).catch(() => {
        this.persisted.selectedNode = CLASH_AUTO_GROUP
        this.saveConfig()
      })
    }
    await this.syncNodesFromController().catch(() => {
      this.nodes = built.nodes
    })
    this.log(`clash proxy started on http://127.0.0.1:${this.mixedPort} (node=${this.activeNode || this.persisted.selectedNode})`)
    this.onChange?.()
  }

  private controllerHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.secret}`,
      'Content-Type': 'application/json',
    }
  }

  private async controllerFetch(path: string, init: RequestInit = {}, timeoutMs = 5_000): Promise<Response> {
    return agyFetchDirect(`http://127.0.0.1:${this.controllerPort}${path}`, {
      ...init,
      headers: { ...this.controllerHeaders(), ...(init.headers as Record<string, string> | undefined) },
    }, timeoutMs)
  }

  private async waitForControllerReady(timeoutMs: number, getEarlyExit: () => string | null): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    let attempts = 0
    while (Date.now() < deadline) {
      if (getEarlyExit() !== null) return false
      attempts++
      try {
        const res = await this.controllerFetch('/version', { method: 'GET' }, 1_000)
        if (res.ok) {
          const data = (await res.json().catch(() => null)) as { version?: string } | null
          if (typeof data?.version === 'string' && data.version.trim()) this.coreVersion = data.version.trim()
          return true
        }
      } catch (err) {
        if (attempts > 40) this.log(`waiting for mihomo controller: ${formatFetchError(err)}`, 'warn')
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    return false
  }

  private async applyNodeSelectionOnController(nodeName: string): Promise<void> {
    const res = await this.controllerFetch(
      `/proxies/${encodeURIComponent(CLASH_PROXY_GROUP)}`,
      { method: 'PUT', body: JSON.stringify({ name: nodeName }) },
      4_000,
    )
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).trim()
      throw new Error(`Failed to select node "${nodeName}": HTTP ${res.status}${text ? ` (${text.slice(0, 120)})` : ''}`)
    }
  }

  private async syncNodesFromController(): Promise<void> {
    const res = await this.controllerFetch('/proxies', { method: 'GET' }, 4_000)
    if (!res.ok) return
    const data = (await res.json()) as {
      proxies?: Record<string, { name?: string; type?: string; now?: string; all?: string[]; alive?: boolean; history?: Array<{ delay?: number }> }>
    }
    const map = data.proxies ?? {}
    const group = map[CLASH_PROXY_GROUP]
    const autoGroup = map[CLASH_AUTO_GROUP]
    const rawNow = group?.now ?? this.persisted.selectedNode
    this.activeNode = rawNow === CLASH_AUTO_GROUP ? (autoGroup?.now ?? CLASH_AUTO_GROUP) : rawNow

    const names = Array.isArray(group?.all)
      ? group.all.filter((n) => n !== CLASH_AUTO_GROUP && n !== 'DIRECT' && n !== 'REJECT')
      : []
    if (names.length === 0) return
    this.nodes = names.map((name) => {
      const entry = map[name]
      const histDelay = Array.isArray(entry?.history) && entry.history.length > 0
        ? entry.history[entry.history.length - 1]?.delay
        : undefined
      const delay = this.delays.has(name)
        ? (this.delays.get(name) ?? null)
        : (typeof histDelay === 'number' && histDelay > 0 ? histDelay : null)
      return {
        name,
        type: typeof entry?.type === 'string' && entry.type ? entry.type : 'Proxy',
        delay,
        ...(typeof entry?.alive === 'boolean' ? { alive: entry.alive } : {}),
      }
    })
  }

  private async probeNodeDelay(nodeName: string): Promise<number | null> {
    try {
      const q = new URLSearchParams({ timeout: '4000', url: CLASH_DELAY_TEST_URL })
      const res = await this.controllerFetch(`/proxies/${encodeURIComponent(nodeName)}/delay?${q.toString()}`, { method: 'GET' }, 5_000)
      if (!res.ok) return null
      const data = (await res.json().catch(() => null)) as { delay?: number } | null
      return typeof data?.delay === 'number' && data.delay > 0 ? Math.round(data.delay) : null
    } catch {
      return null
    }
  }
}
