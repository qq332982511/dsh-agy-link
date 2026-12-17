import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runWithCliSlotGate } from '../../../src/host/cli-slot-gate.ts'
import { QuotaService } from '../../../src/host/quota.ts'
import { refreshAccountQuotaPipeline, type QuotaRefreshDeps } from '../../../src/features/quota/refresh.ts'
import { makeTempPool, writeAccountToken } from './quota-fixtures.ts'

test('runWithCliSlotGate lazily resolves agyVersion before SSH-isolation check and passes it to run', async () => {
  const { dir, pool } = makeTempPool('agy-quota-lazy-ver-')
  try {
    const acc = pool.createAccountSlot('isolated-lazy')
    let resolveCalls = 0
    let seenVersion: string | null | undefined
    const skipUntil = new Map<string, number>()

    const result = await runWithCliSlotGate({
      account: acc,
      bin: 'agy',
      agyVersion: null,
      resolveAgyVersion: async () => {
        resolveCalls++
        return '1.5.32'
      },
      holder: 'quota-cli',
      skipUntil,
      cliSlotHoldsAccount: async () => {
        throw new Error('isolated account must not check system slot')
      },
      prepareCliToken: async () => true,
      run: async (resolved) => {
        seenVersion = resolved
        return { ok: true }
      },
    })

    assert.deepEqual(result, { ok: true })
    assert.equal(resolveCalls, 1)
    assert.equal(seenVersion, '1.5.32')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runWithCliSlotGate clears skipUntil negative cache when force is true', async () => {
  const { dir, pool } = makeTempPool('agy-quota-force-skip-')
  try {
    const acc = pool.createAccountSlot('isolated-force')
    const skipUntil = new Map<string, number>([[acc.id, Date.now() + 600_000]])
    let runCount = 0

    const nonForced = await runWithCliSlotGate({
      account: acc,
      bin: 'agy',
      agyVersion: '1.5.32',
      force: false,
      holder: 'quota-cli',
      skipUntil,
      cliSlotHoldsAccount: async () => true,
      prepareCliToken: async () => true,
      run: async () => {
        runCount++
        return 'ok'
      },
    })
    assert.equal(nonForced, null, 'background refresh honors skipUntil negative cache')
    assert.equal(runCount, 0)

    const forced = await runWithCliSlotGate({
      account: acc,
      bin: 'agy',
      agyVersion: '1.5.32',
      force: true,
      holder: 'quota-cli',
      skipUntil,
      cliSlotHoldsAccount: async () => true,
      prepareCliToken: async () => true,
      run: async () => {
        runCount++
        return 'ok'
      },
    })
    assert.equal(forced, 'ok', 'manual / post-reauth force refresh bypasses stale CLI negative cache')
    assert.equal(runCount, 1)
    assert.equal(skipUntil.has(acc.id), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runWithCliSlotGate allows isolated unified-token accounts on non-win32 even when agyVersion is null', async () => {
  if (process.platform === 'win32') return
  const { dir, pool } = makeTempPool('agy-quota-unified-iso-')
  try {
    const acc = pool.createAccountSlot('isolated-unified')
    const tokenDir = join(acc.dir!, '.gemini', 'antigravity-cli')
    mkdirSync(tokenDir, { recursive: true })
    writeFileSync(
      join(tokenDir, 'antigravity-oauth-token-unified'),
      JSON.stringify({
        token: {
          access_token: 'ya29.unified',
          refresh_token: '1//UNIFIED',
          expiry: new Date(Date.now() + 3_600_000).toISOString(),
        },
        auth_method: 'consumer',
      }),
      'utf8',
    )

    let ran = false
    const res = await runWithCliSlotGate({
      account: acc,
      bin: 'agy',
      agyVersion: null,
      holder: 'quota-cli',
      skipUntil: new Map(),
      cliSlotHoldsAccount: async () => false,
      prepareCliToken: async () => true,
      run: async () => {
        ran = true
        return 'weekly-data'
      },
    })
    assert.equal(ran, true)
    assert.equal(res, 'weekly-data')

    // getStoredToken must also mark tokens read from -unified as unified: true even if JSON omits the field.
    const svc = new QuotaService(pool, () => '', () => null, { bin: () => 'agy' })
    const stored = await svc.getStoredToken(acc, false)
    assert.equal(stored?.unified, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('refreshAccountQuotaPipeline retries CLI once after REST discovers 403 no_summary_access', async () => {
  const { dir, pool } = makeTempPool('agy-quota-rest-retry-cli-')
  try {
    const acc = pool.createAccountSlot('isolated-retry')
    writeAccountToken(acc.dir!, 'ya29.retry')
    pool.setAccountPlanTier(acc.id, 'ultra', 'acp')

    let cliCalls = 0
    const deps: QuotaRefreshDeps = {
      pool,
      shouldUseCli: () => true,
      readCliUsageFamilies: async (current) => {
        cliCalls++
        // First pre-REST attempt skips (simulates version null & no_summary_access not yet known);
        // second attempt after REST sets quotaUnavailable.reason === 'no_summary_access' succeeds.
        if (current.quotaUnavailable?.reason !== 'no_summary_access') return null
        return {
          google: {
            remainingFraction: 0.94,
            resetTime: '2026-12-17T13:11:55Z',
            weeklyFraction: 0.74,
            weeklyResetTime: '2026-12-22T07:27:37Z',
            description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
            updatedAt: Date.now(),
          },
          anthropic: {
            remainingFraction: 1,
            weeklyFraction: 1,
            description: 'Models within this group: Claude Opus 5.5',
            updatedAt: Date.now(),
          },
        }
      },
      getValidAccessToken: async () => 'ya29.retry',
      proxyFor: () => undefined,
      fetchUserInfo: async () => ({ email: 'retry-user@example.com' }),
      fetchQuotaSummary: async () => null,
      fetchAvailableModels: async () => ({
        models: { 'gemini-4-neon-high': { quotaInfo: { remainingFraction: 1 } } },
      }),
      fetchUserQuota: async () => null,
      getTokenFilePath: () => join(acc.dir!, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      detectEmailFromLogs: () => undefined,
      readPrimaryCredential: () => null,
      writePrimaryCredential: () => false,
      credentialFingerprint: () => null,
      summaryFailure: () => ({ kind: 'no_summary_access', status: 403, detail: 'SUBSCRIPTION_REQUIRED' }),
      lastCliUsageGroups: () => [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.74, resetTime: '2026-12-22T07:27:37Z' },
            { id: 'gemini-5h', window: '5h', remainingFraction: 0.94, resetTime: '2026-12-17T13:11:55Z' },
          ],
        },
      ],
      lastCliUsageAuthoritative: () => true,
    }

    const out = await refreshAccountQuotaPipeline(deps, pool.getAccount(acc.id)!, true)
    assert.equal(cliCalls, 2, 'CLI should be retried once after REST discovers no_summary_access')
    assert.equal(out?.google?.weeklyFraction, 0.74)
    assert.equal(out?.google?.weeklyResetTime, '2026-12-22T07:27:37Z')
    assert.equal(out?.anthropic?.weeklyFraction, 1)

    const saved = pool.getAccount(acc.id)!
    assert.equal(saved.quotas.google?.weeklyFraction, 0.74)
    assert.equal(saved.quotas.google?.weeklyResetTime, '2026-12-22T07:27:37Z')
    assert.equal(saved.quotaUnavailable, undefined, 'successful CLI retry clears temporary no_summary_access marker')
    assert.equal(saved.planTier, 'ultra', 'paid planTier must not be downgraded to free')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
