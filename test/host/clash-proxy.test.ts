import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildManagedClashRuntimeYaml,
  CLASH_AUTO_GROUP,
  CLASH_PROXY_GROUP,
  extractNodesFromProxiesYaml,
  extractYamlTopLevelSection,
  maskClashSubscriptionUrl,
  maybeDecodeBase64Yaml,
  parseSubscriptionUserinfo,
  selectMihomoAsset,
  validateClashSubscriptionUrl,
} from '../../src/common/clash.ts'
import { defaultConfig } from '../../src/common/types.ts'
import { buildAgyEnv, getActiveClashProxyUrl, pickProxy, setClashProxyUrlReader } from '../../src/runtime/net/account-env.ts'
import { dispatcherKeyFor } from '../../src/host/net.ts'
import { ClashProxyManager } from '../../src/host/clash-manager.ts'
import { register as registerClashRoute } from '../../src/transport/http/routes/clash-route.ts'
import type { Route } from '../../src/transport/http/respond.ts'
import { EventEmitter } from 'node:events'

const SAMPLE_SUBSCRIPTION_YAML = `
mixed-port: 7892
allow-lan: true
external-controller: '0.0.0.0:9090'
dns:
  enable: true
  listen: ':53'
tun:
  enable: true
proxies:
  - {"name":"剩余流量：500GB","type":"ss","server":"1.1.1.1","port":443}
  - {"name":"过期时间：2027-10-29","type":"ss","server":"1.1.1.1","port":443}
  - {"name":"SG-01","type":"anytls","server":"sg.example.com","port":443,"password":"demo"}
  - {"name":"US-02","type":"trojan","server":"us.example.com","port":443,"password":"demo"}
  - name: "JP-03"
    type: vmess
    server: jp.example.com
    port: 443
proxy-groups:
  - name: OldGroup
    type: select
rules:
  - MATCH,OldGroup
`

test('Clash subscription URL validation and token masking never leak secrets', () => {
  assert.equal(validateClashSubscriptionUrl('https://sub.example.com/link/SECRET_TOKEN_XYZ?clash=1'), null)
  assert.ok(validateClashSubscriptionUrl('ftp://sub.example.com/sub'))
  assert.ok(validateClashSubscriptionUrl('https://sub.example.com/sub\nfoo'))
  assert.ok(validateClashSubscriptionUrl(''))

  const masked = maskClashSubscriptionUrl('https://sub.example.com/link/SECRET_TOKEN_XYZ?clash=1&token=abc')
  assert.equal(masked.includes('SECRET_TOKEN_XYZ'), false, 'path token must be masked')
  assert.equal(masked.includes('abc'), false, 'query token must be masked')
  assert.ok(masked.startsWith('https://sub.example.com/'))
})

test('parseSubscriptionUserinfo parses upload/download/total/expire headers', () => {
  const info = parseSubscriptionUserinfo('upload=100; download=200; total=1000; expire=1800000000')
  assert.deepEqual(info, { upload: 100, download: 200, total: 1000, expire: 1800000000 })
  assert.equal(parseSubscriptionUserinfo(''), null)
  assert.equal(parseSubscriptionUserinfo(null), null)
})

test('buildManagedClashRuntimeYaml strips privileged DNS/TUN, isolates loopback, and keeps real nodes', () => {
  const built = buildManagedClashRuntimeYaml({
    rawSubscriptionYaml: SAMPLE_SUBSCRIPTION_YAML,
    mixedPort: 41234,
    controllerPort: 41235,
    secret: 'test-secret-hex',
  })

  assert.deepEqual(built.nodes.map((n) => n.name), ['SG-01', 'US-02', 'JP-03'])
  assert.deepEqual(built.nodes.map((n) => n.type), ['anytls', 'trojan', 'vmess'])
  assert.ok(built.yaml.includes('mixed-port: 41234'))
  assert.ok(built.yaml.includes("bind-address: '127.0.0.1'"))
  assert.ok(built.yaml.includes('allow-lan: false'))
  assert.ok(built.yaml.includes("external-controller: '127.0.0.1:41235'"))
  assert.ok(built.yaml.includes('dns:\n  enable: false'))
  assert.ok(built.yaml.includes('tun:\n  enable: false'))
  assert.ok(built.yaml.includes(`- name: ${CLASH_PROXY_GROUP}`))
  assert.ok(built.yaml.includes(`- name: ${CLASH_AUTO_GROUP}`))
  assert.ok(built.yaml.includes(`- MATCH,${CLASH_PROXY_GROUP}`))
  assert.equal(built.yaml.includes("listen: ':53'"), false, 'privileged DNS port 53 must be stripped')

  // Base64-encoded YAML subscription is also decoded seamlessly.
  const b64 = Buffer.from(SAMPLE_SUBSCRIPTION_YAML, 'utf8').toString('base64')
  assert.ok(maybeDecodeBase64Yaml(b64).includes('proxies:'))
  assert.equal(extractNodesFromProxiesYaml(extractYamlTopLevelSection(maybeDecodeBase64Yaml(b64), 'proxies')).length, 5)
})

test('selectMihomoAsset maps supported OS/arch combinations', () => {
  assert.equal(selectMihomoAsset('linux', 'x64', 'v1.19.35')?.assetName, 'mihomo-linux-amd64-compatible-v1.19.35.gz')
  assert.equal(selectMihomoAsset('linux', 'arm64', 'v1.19.35')?.assetName, 'mihomo-linux-arm64-v1.19.35.gz')
  assert.equal(selectMihomoAsset('darwin', 'arm64', 'v1.19.35')?.assetName, 'mihomo-darwin-arm64-v1.19.35.gz')
  assert.equal(selectMihomoAsset('win32', 'x64', 'v1.19.35')?.archive, 'zip')
})

test('active Clash proxy overrides pickProxy, buildAgyEnv, and agyFetch dispatcher scope while preserving loopback NO_PROXY', () => {
  try {
    setClashProxyUrlReader(() => 'http://127.0.0.1:45678')
    assert.equal(getActiveClashProxyUrl(), 'http://127.0.0.1:45678')
    assert.equal(pickProxy('http://account-proxy:8080', 'http://global-proxy:8080'), 'http://127.0.0.1:45678')
    assert.ok(dispatcherKeyFor('http://account-proxy:8080', 'acc_1').endsWith('@@http://127.0.0.1:45678'))

    const env = buildAgyEnv({
      account: { id: 'acc_1', proxyUrl: 'http://account-proxy:8080' },
      cfg: defaultConfig(),
      base: {},
    })
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:45678')
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:45678')
    assert.equal(env.ALL_PROXY, 'http://127.0.0.1:45678')
    assert.ok((env.NO_PROXY ?? '').includes('127.0.0.1'))
    assert.ok((env.NO_PROXY ?? '').includes('localhost'))
  } finally {
    setClashProxyUrlReader(null)
  }
})

test('ClashProxyManager persists subscription, masks public view, and clears cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-clash-mgr-'))
  try {
    const mgr = new ClashProxyManager({
      dir,
      fetchSubscription: async () => ({
        body: SAMPLE_SUBSCRIPTION_YAML,
        userinfoHeader: 'upload=1024; download=2048; total=1048576; expire=1824774443',
      }),
    })
    const afterSub = await mgr.updateSubscription('https://sub.example.com/link/MY_SECRET_TOKEN?clash=1')
    assert.equal(afterSub.subscriptionConfigured, true)
    assert.equal(afterSub.subscriptionMasked.includes('MY_SECRET_TOKEN'), false)
    assert.deepEqual(afterSub.nodes.map((n) => n.name), ['SG-01', 'US-02', 'JP-03'])
    assert.equal(afterSub.subscriptionInfo?.total, 1048576)

    const afterSelect = await mgr.selectNode('US-02')
    assert.equal(afterSelect.selectedNode, 'US-02')

    const afterClear = await mgr.clear()
    assert.equal(afterClear.subscriptionConfigured, false)
    assert.equal(afterClear.nodes.length, 0)
    assert.equal(afterClear.enabled, false)
    mgr.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTTP /plugins/agy-link/clash route validates payloads and returns masked ClashPublicView', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-clash-route-'))
  try {
    const mgr = new ClashProxyManager({
      dir,
      fetchSubscription: async () => ({ body: SAMPLE_SUBSCRIPTION_YAML, userinfoHeader: null }),
    })
    let route: Route | null = null
    registerClashRoute((r) => { route = r }, { clash: mgr } as never)
    assert.ok(route)

    const call = async (method: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
      const req = Object.assign(new EventEmitter(), { method })
      let status = 0
      let raw = ''
      let done!: () => void
      const settled = new Promise<void>((r) => { done = r })
      const res = {
        writeHead(s: number) { status = s },
        end(chunk?: unknown) { raw = String(chunk ?? ''); done() },
      }
      route!.handler(req, res)
      if (body !== undefined) {
        req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
      }
      req.emit('end')
      await settled
      return { status, json: JSON.parse(raw) as Record<string, unknown> }
    }

    const getRes = await call('GET')
    assert.equal(getRes.status, 200)
    assert.equal((getRes.json.clash as { enabled: boolean }).enabled, false)

    const badUrlRes = await call('POST', { action: 'save-subscription', subscriptionUrl: 'ftp://bad.example/sub' })
    assert.equal(badUrlRes.status, 400)
    assert.equal(badUrlRes.json.ok, false)

    const saveRes = await call('POST', { action: 'save-subscription', subscriptionUrl: 'https://sub.example.com/link/SECRET123?clash=1' })
    assert.equal(saveRes.status, 200)
    assert.equal(saveRes.json.ok, true)
    assert.equal(JSON.stringify(saveRes.json).includes('SECRET123'), false, 'route must never echo raw subscription token')

    const selectRes = await call('POST', { action: 'select-node', node: 'SG-01' })
    assert.equal(selectRes.status, 200)
    assert.equal((selectRes.json.clash as { selectedNode: string }).selectedNode, 'SG-01')

    const clearRes = await call('POST', { action: 'clear' })
    assert.equal(clearRes.status, 200)
    assert.equal((clearRes.json.clash as { subscriptionConfigured: boolean }).subscriptionConfigured, false)
    mgr.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
