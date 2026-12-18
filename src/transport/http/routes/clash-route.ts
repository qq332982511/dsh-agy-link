// HTTP routes for managing the built-in Clash / Mihomo proxy sidecar:
//   GET  /plugins/agy-link/clash -> current masked ClashPublicView
//   POST /plugins/agy-link/clash -> save-subscription | refresh-subscription | toggle | select-node | test-delay | install-core | clear
import { defaultClashPublicView, validateClashSubscriptionUrl } from '../../../common/clash.ts'
import { longRouteTimeout } from '../../../common/timeouts.ts'
import type { HostServices } from '../../../host/services.ts'
import { methodOf, readBody, runRoute, sendJson, type RawRes, type RouteRegistrar } from '../respond.ts'

function handleClash(services: HostServices, req: unknown, res: unknown): void {
  const method = methodOf(req)
  if (method === 'GET') {
    runRoute(res, async () => {
      const view = services.clash ? services.clash.getPublicView() : defaultClashPublicView()
      sendJson(res as RawRes, 200, { ok: true, clash: view })
    })
    return
  }
  if (method !== 'POST') {
    sendJson(res as RawRes, 405, { ok: false, error: 'GET or POST only' })
    return
  }
  if (!services.clash) {
    sendJson(res as RawRes, 501, { ok: false, error: 'Clash proxy manager unavailable' })
    return
  }
  const clash = services.clash
  // Downloading mihomo on first enable or batch-testing dozens of nodes may exceed the 30s default route deadline.
  runRoute(res, async () => {
    const body = await readBody(req)
    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : ''
    try {
      if (action === 'save-subscription' || action === 'refresh-subscription') {
        const subUrl = typeof body.subscriptionUrl === 'string' ? body.subscriptionUrl.trim() : ''
        if (subUrl !== '') {
          const err = validateClashSubscriptionUrl(subUrl)
          if (err !== null) {
            sendJson(res as RawRes, 400, { ok: false, error: err, clash: clash.getPublicView() })
            return
          }
        }
        const view = await clash.updateSubscription(subUrl || undefined)
        sendJson(res as RawRes, 200, { ok: true, clash: view })
        return
      }
      if (action === 'toggle') {
        if (typeof body.enabled !== 'boolean') {
          sendJson(res as RawRes, 400, { ok: false, error: 'boolean enabled is required' })
          return
        }
        const view = await clash.setEnabled(body.enabled)
        sendJson(res as RawRes, 200, { ok: true, clash: view })
        return
      }
      if (action === 'select-node') {
        const node = typeof body.node === 'string' ? body.node.trim() : ''
        if (!node || /[\r\n\0]/.test(node)) {
          sendJson(res as RawRes, 400, { ok: false, error: 'valid node name is required' })
          return
        }
        const view = await clash.selectNode(node)
        sendJson(res as RawRes, 200, { ok: true, clash: view })
        return
      }
      if (action === 'test-delay') {
        const node = typeof body.node === 'string' && body.node.trim() ? body.node.trim() : undefined
        const view = await clash.testDelay(node)
        sendJson(res as RawRes, 200, { ok: true, clash: view })
        return
      }
      if (action === 'install-core') {
        const view = await clash.installCore()
        sendJson(res as RawRes, 200, { ok: true, clash: view })
        return
      }
      if (action === 'clear') {
        const view = await clash.clear()
        sendJson(res as RawRes, 200, { ok: true, clash: view })
        return
      }
      sendJson(res as RawRes, 400, { ok: false, error: `unknown clash action: ${action || '(empty)'}` })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      sendJson(res as RawRes, 400, { ok: false, error: message, clash: clash.getPublicView() })
    }
  }, longRouteTimeout(180_000))
}

export function register(reg: RouteRegistrar, services: HostServices): void {
  reg({ kind: 'exact', path: '/plugins/agy-link/clash', handler: (req, res) => handleClash(services, req, res) })
}
