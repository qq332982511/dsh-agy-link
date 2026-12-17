import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountPoolManager } from '../../src/host/pool.ts'
import { PoolAuthFlow } from '../../src/host/pool-auth.ts'
import { QuotaService } from '../../src/host/quota.ts'

/** Never the real machine-wide Windows slot / login keychain (see PoolAuthFlowDeps). */
const noMachineWrites = { writeSlot: () => true, writeKeyring: () => true }

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-auth-'))
  const pool = new AccountPoolManager(dir)
  const quota = new QuotaService(pool)
  return { dir, pool, quota }
}

test('PoolAuthFlow begin produces a PKCE authorize URL and auto mode', async () => {
  const { pool, quota } = fixture()
  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    openBrowser: async () => true,
    exchangeCode: async () => { throw new Error('invalid_grant: Bad Request') },
  })
  const st = await flow.begin('测试账号')
  assert.equal(st.ok, true)
  assert.equal(st.phase, 'waiting')
  assert.equal(st.mode, 'auto')
  assert.equal(st.browserOpened, true)
  assert.ok(st.url?.includes('accounts.google.com'))
  assert.ok(st.url?.includes('code_challenge='))
  assert.ok(st.url?.includes('code_challenge_method=S256'))
  assert.ok(st.url?.includes('redirect_uri=http%3A%2F%2Flocalhost%3A51121'))
  // openid must NOT be in the scope (hangs consent for this client)
  assert.ok(!st.url?.includes('openid'))
  // staging slot exists but no account committed yet
  assert.equal(pool.getAccounts().length, 1) // only the bootstrapped primary
  await flow.cancel()
  assert.equal(flow.status().phase, 'idle')
})

test('PoolAuthFlow cancel cleans the staging dir', async () => {
  const { dir, pool, quota } = fixture()
  const flow = new PoolAuthFlow(pool, quota, () => {}, { ...noMachineWrites, openBrowser: async () => false })
  const st = await flow.begin()
  assert.equal(st.ok, true)
  const { readdirSync } = await import('node:fs')
  assert.ok(readdirSync(dir).some((e) => e.startsWith('staging_')))
  await flow.cancel()
  assert.ok(!readdirSync(dir).some((e) => e.startsWith('staging_')))
})

test('PoolAuthFlow rejects bogus paste and wrong-state URLs', async () => {
  const { pool, quota } = fixture()
  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    openBrowser: async () => true,
    exchangeCode: async () => { throw new Error('invalid_grant: Bad Request') },
  })
  const st = await flow.begin()
  assert.equal(st.ok, true)

  const bogus = await flow.submitCode('not a code at all!!!')
  assert.equal(bogus.ok, false)
  assert.equal(bogus.phase, 'waiting') // still waiting, not failed

  const wrongState = await flow.submitCode('http://localhost:51121/oauth-callback?code=4/1AfValidLookingCode&state=WRONG')
  assert.equal(wrongState.ok, false)
  assert.equal(wrongState.phase, 'waiting')
  assert.equal(wrongState.code, 'invalid_state')

  await flow.cancel()
})

test('PoolAuthFlow fails cleanly when the exchange is rejected', async () => {
  const { dir, pool, quota } = fixture()
  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    openBrowser: async () => true,
    exchangeCode: async () => { throw new Error('invalid_grant: Bad Request') },
  })
  const st = await flow.begin()
  assert.equal(st.ok, true)
  // A real-looking but invalid code reaches the token endpoint and is
  // rejected; the flow must fail (not hang) and clean up staging.
  // NOTE: this test requires network; skip silently when offline.
  try {
    const res = await flow.submitCode('4/1AfDefinitelyInvalidCode123')
    assert.equal(res.ok, false)
    assert.equal(res.phase, 'failed')
    assert.equal(res.code, 'exchange_failed')
    const { readdirSync } = await import('node:fs')
    assert.ok(!readdirSync(dir).some((e) => e.startsWith('staging_')))
  } catch (err) {
    if (String(err).includes('fetch failed')) return // offline: skip
    throw err
  }
})

test('reauthentication restores an existing account without changing its settings', async () => {
  const { pool, quota } = fixture()
  const account = pool.createAccountSlot('Backup')
  pool.updateAccountQuotas(account.id, {}, 'backup@example.com')
  pool.markAuthRequired(account.id, 'missing')
  pool.setAccountEnabled(account.id, false)
  const file = join(account.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  writeFileSync(file, 'previous credential')
  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    openBrowser: async () => true,
    exchangeCode: async () => ({ access_token: 'access', refresh_token: 'refresh' }),
    fetchUserEmail: async () => 'backup@example.com',
  })
  const started = await flow.beginAccount(account.id)
  assert.equal(started.ok, true)
  const result = await flow.submitCode('4/1AfValidLookingCode')
  assert.equal(result.phase, 'done')
  assert.equal(pool.getAccounts().length, 2)
  assert.equal(account.enabled, false)
  assert.equal(account.authRequired, undefined)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token.refresh_token, 'refresh')
  assert.equal(existsSync(started.dir!), false)
})

test('reauthentication rejects wrong or unverifiable identities without overwriting credentials', async () => {
  for (const [email, refresh, expected] of [
    ['wrong@example.com', 'refresh', 'identity_mismatch'],
    [undefined, 'refresh', 'identity_unverified'],
    ['backup@example.com', undefined, 'identity_unverified'],
  ] as const) {
    const { pool, quota } = fixture()
    const account = pool.createAccountSlot('Backup')
    pool.updateAccountQuotas(account.id, {}, 'backup@example.com')
    const file = join(account.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    writeFileSync(file, 'original')
    const flow = new PoolAuthFlow(pool, quota, () => {}, {
      ...noMachineWrites,
      openBrowser: async () => true,
      exchangeCode: async () => ({ access_token: 'access', refresh_token: refresh }),
      fetchUserEmail: async () => email,
    })
    const started = await flow.beginAccount(account.id)
    const result = await flow.submitCode('4/1AfValidLookingCode')
    assert.equal(result.code, expected)
    assert.equal(readFileSync(file, 'utf8'), 'original')
    assert.equal(existsSync(started.dir!), false)
    assert.equal(existsSync(account.dir), true)
  }
})

test('cancelled reauthentication never deletes the existing account or commits a late exchange', async () => {
  const { pool, quota } = fixture()
  const account = pool.createAccountSlot('Backup')
  let resolveExchange!: (value: { access_token: string; refresh_token: string }) => void
  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    openBrowser: async () => true,
    exchangeCode: async () => new Promise((resolve) => { resolveExchange = resolve }),
    fetchUserEmail: async () => 'backup@example.com',
  })

  test('reauthentication rejects an identity already assigned to a sibling account', async () => {
    const { pool, quota } = fixture()
    const account = pool.createAccountSlot('Backup')
    const sibling = pool.createAccountSlot('Other')
    pool.updateAccountQuotas(sibling.id, {}, 'other@example.com')
    const flow = new PoolAuthFlow(pool, quota, () => {}, {
      ...noMachineWrites,
      openBrowser: async () => true,
      exchangeCode: async () => ({ access_token: 'access', refresh_token: 'refresh' }),
      fetchUserEmail: async () => 'OTHER@example.com',
    })
    await flow.beginAccount(account.id)
    const result = await flow.submitCode('4/1AfValidLookingCode')
    assert.equal(result.code, 'identity_mismatch')
    assert.equal(existsSync(join(account.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')), false)
    assert.equal(pool.getAccounts().length, 3)
  })
  const started = await flow.beginAccount(account.id)
  const pending = flow.submitCode('4/1AfValidLookingCode')
  await flow.cancel()
  resolveExchange({ access_token: 'access', refresh_token: 'refresh' })
  await pending
  assert.equal(existsSync(started.dir!), false)
  assert.equal(existsSync(account.dir), true)
  assert.equal(existsSync(join(account.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')), false)
  assert.equal(flow.status().phase, 'idle')
})

test('importRefreshToken adds a new account to pool and writes token + backup', async () => {
  const { pool, quota } = fixture()
  let notified = false
  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    refreshTokens: async (rt) => ({ access_token: 'acc_' + rt, refresh_token: rt }),
    fetchUserEmail: async () => 'imported@example.com',
    onUpdate: () => { notified = true },
  })

  const res = await flow.importRefreshToken('1//my-fresh-refresh-token', 'Imported Alias')
  assert.equal(res.ok, true)
  assert.equal(res.isNew, true)
  assert.equal(res.email, 'imported@example.com')
  assert.equal(notified, true)

  const acc = pool.getAccounts().find((a) => a.email === 'imported@example.com')
  assert.ok(acc)
  assert.equal(acc.alias, 'Imported Alias')
  const tokenFile = join(acc.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  assert.equal(existsSync(tokenFile), true)
  assert.equal(existsSync(tokenFile + '.bak'), true)
})

test('importRefreshToken updates existing account in place and clears authRequired / cooldowns', async () => {
  const { pool, quota } = fixture()
  const existing = pool.createAccountSlot('Existing Slot')
  pool.updateAccountQuotas(existing.id, {}, 'existing@example.com')
  pool.markAuthRequired(existing.id, 'credential missing')
  pool.recordFailure(existing.id, 'google', 'rate limit test')
  assert.equal(existing.authRequired, true)

  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    refreshTokens: async (rt) => ({ access_token: 'acc_' + rt, refresh_token: rt }),
    fetchUserEmail: async () => 'EXISTING@example.com',
  })

  const tokenJson = JSON.stringify({
    token: { refresh_token: '1//updated-token' },
    auth_method: 'consumer',
  })
  const res = await flow.importRefreshToken(tokenJson, 'Updated Alias')
  assert.equal(res.ok, true)
  assert.equal(res.isNew, false)
  assert.equal(res.account?.id, existing.id)

  const updated = pool.getAccount(existing.id)!
  assert.equal(updated.alias, 'Updated Alias')
  assert.equal(updated.authRequired, undefined)
  assert.equal(Object.keys(updated.cooldowns ?? {}).length, 0)
  const tokenFile = join(updated.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  assert.equal(existsSync(tokenFile), true)
})

test('importRefreshToken rejects empty/invalid input or failed token exchange', async () => {
  const { pool, quota } = fixture()
  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    refreshTokens: async () => { throw new Error('invalid_grant: Token has been expired or revoked') },
    fetchUserEmail: async () => 'bad@example.com',
  })

  const invalid = await flow.importRefreshToken('')
  assert.equal(invalid.ok, false)

  const failed = await flow.importRefreshToken('1//revoked-token')
  assert.equal(failed.ok, false)
  assert.ok(failed.error?.includes('invalid_grant'))
})

test('beginPrimary completion clears authRequired and cooldowns on primary account and invokes onUpdate', async () => {
  const { pool, quota } = fixture()
  quota.refreshAccountQuota = async () => null
  const primary = pool.getAccounts()[0]!
  pool.markAuthRequired(primary.id, 'TOS_VIOLATION: previous ban')
  pool.recordFailure(primary.id, 'google', '429 rate limit')
  assert.equal(pool.getAccount(primary.id)?.authRequired, true)

  let updated = 0
  const slotWrites: string[] = []
  const keyringWrites: string[] = []
  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    openBrowser: async () => true,
    exchangeCode: async () => ({ access_token: 'primary_acc', refresh_token: '1//primary_rt' }),
    fetchUserEmail: async () => 'primary@example.com',
    onUpdate: () => { updated++ },
    // The Windows credential slot is machine-wide and shared with the running
    // app: a fake login written from here would break the real primary
    // account. Capture the document instead of writing it.
    writeSlot: (raw) => { slotWrites.push(raw); return true },
    // Same hazard on macOS/Linux, where the login Keychain plays the slot's
    // role — and where CI actually runs.
    writeKeyring: (raw) => { keyringWrites.push(raw); return true },
  })
  // Override dir on active flow via beginAccount-safe temp home so real ~ is untouched:
  const tempHome = mkdtempSync(join(tmpdir(), 'agy-primary-home-'))
  const started = await flow.beginPrimary()
  assert.equal(started.ok, true)
  ;(flow as any).flow.dir = tempHome

  const done = await flow.submitCode('4/1AfPrimaryValidCode')
  assert.equal(done.ok, true)
  assert.equal(done.code, 'primary_activated')
  assert.equal(pool.getAccount(primary.id)?.authRequired, undefined, 'primary login must clear authRequired')
  assert.equal(Object.keys(pool.getAccount(primary.id)?.cooldowns ?? {}).length, 0, 'primary login must clear cooldowns')
  assert.ok(updated >= 1, 'primary login must notify listeners (model picker / UI)')
  // Exactly one of the two machine-wide stores is written, decided by the
  // platform under test (Windows: credential slot, macOS/Linux: Keychain).
  const installs = process.platform === 'win32' ? slotWrites : keyringWrites
  assert.equal(installs.length, 1, 'primary login installs the credential into the machine store exactly once')
  assert.ok(installs[0]?.includes('primary_acc'), 'the machine store receives the freshly exchanged token')
})

test('a primary login after the primary slot was deleted re-creates it instead of relabelling a backup', async () => {
  const { pool, quota } = fixture()
  quota.refreshAccountQuota = async () => null
  const backup = pool.createAccountSlot('Backup')
  pool.updateAccountQuotas(backup.id, {}, 'backup@example.com')
  // Deleting the primary is final for boot — but an explicit sign-in is the
  // user asking for the system-HOME slot back.
  assert.equal(pool.deleteAccount('acc_primary'), true)
  assert.equal(pool.getPoolData().primaryDismissed, true)
  assert.deepEqual(pool.getAccounts().map((a) => a.id), [backup.id])

  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    openBrowser: async () => true,
    exchangeCode: async () => ({ access_token: 'recreated_primary_acc', refresh_token: '1//recreated_rt' }),
    fetchUserEmail: async () => 'newprimary@example.com',
  })
  const tempHome = mkdtempSync(join(tmpdir(), 'agy-primary-recreate-'))
  const started = await flow.beginPrimary()
  assert.equal(started.ok, true)
  ;(flow as any).flow.dir = tempHome

  const done = await flow.submitCode('4/1AfRecreatePrimaryCode')
  assert.equal(done.ok, true)
  assert.equal(done.code, 'primary_activated')
  assert.equal(pool.getPoolData().primaryDismissed, undefined)

  const primary = pool.getAccount('acc_primary')
  assert.ok(primary, 'the explicit primary login re-creates the system-HOME slot')
  assert.equal(primary.systemHome, true)
  assert.equal(primary.email, 'newprimary@example.com')
  assert.equal(pool.getPoolData().primaryAccountId, 'acc_primary')
  // The backup slot is never relabelled with the system account's identity.
  const kept = pool.getAccount(backup.id)!
  assert.equal(kept.email, 'backup@example.com')
  assert.equal(kept.systemHome, undefined)
  assert.equal(pool.getAccounts().length, 2)
})

test('unified OAuth: authorize URL, dual-file token install, stale unified cleanup, and paste parsing', async () => {
  const {
    AGY_PUBLIC_CLIENT_ID,
    AGY_UNIFIED_CLIENT_ID,
    buildAuthorizeUrl,
    parsePastedCode,
    writeAgyTokenFile,
  } = await import('../../src/host/oauth.ts')

  // Default authorize URL uses agy 1.5.31+ unified client + flexible-api scope.
  const prevCid = process.env.AGY_CLIENT_ID
  delete process.env.AGY_CLIENT_ID
  try {
    const url = new URL(buildAuthorizeUrl('chal', 'st'))
    assert.equal(url.searchParams.get('client_id'), AGY_UNIFIED_CLIENT_ID)
    assert.equal(url.searchParams.get('scope'), 'https://www.googleapis.com/auth/flexible-api')

    // BYO OAuth client env override keeps standard scopes.
    process.env.AGY_CLIENT_ID = 'custom-byo-client.apps.googleusercontent.com'
    const byoUrl = new URL(buildAuthorizeUrl('chal', 'st'))
    assert.equal(byoUrl.searchParams.get('client_id'), 'custom-byo-client.apps.googleusercontent.com')
    assert.ok(byoUrl.searchParams.get('scope')?.includes('cloud-platform'))
    assert.notEqual(byoUrl.searchParams.get('client_id'), AGY_PUBLIC_CLIENT_ID)
  } finally {
    if (prevCid === undefined) delete process.env.AGY_CLIENT_ID
    else process.env.AGY_CLIENT_ID = prevCid
  }

  // Unified write creates legacy + unified + unified-session marker with unified:true & id_token_email.
  const home = mkdtempSync(join(tmpdir(), 'agy-unified-write-'))
  const legacyPath = writeAgyTokenFile(home, { access_token: 'at1', refresh_token: 'rt1', unified: true }, { email: 'user@example.com' })
  const unifiedPath = legacyPath + '-unified'
  const sessionPath = legacyPath + '-unified-session'
  assert.equal(existsSync(legacyPath), true)
  assert.equal(existsSync(unifiedPath), true)
  assert.equal(existsSync(sessionPath), true)
  const doc = JSON.parse(readFileSync(unifiedPath, 'utf8'))
  assert.equal(doc.unified, true)
  assert.equal(doc.id_token_email, 'user@example.com')
  assert.equal(doc.token.refresh_token, 'rt1')

  // Legacy write removes stale unified files so they cannot shadow the legacy token.
  writeAgyTokenFile(home, { access_token: 'at2', refresh_token: 'rt2', unified: false }, { email: 'user@example.com' })
  assert.equal(existsSync(legacyPath), true)
  assert.equal(existsSync(unifiedPath), false)
  assert.equal(existsSync(sessionPath), false)

  // Manual paste parser handles schemeless localhost URL, raw query string, and percent-encoded bare codes.
  assert.deepEqual(
    parsePastedCode('localhost:51121/oauth-callback?code=4%2F0AbCdEf12345&state=s1'),
    { code: '4/0AbCdEf12345', state: 's1' },
  )
  assert.deepEqual(
    parsePastedCode('code=4%2F0AbCdEf12345&state=s2'),
    { code: '4/0AbCdEf12345', state: 's2' },
  )
  assert.deepEqual(
    parsePastedCode('4%2F0AbCdEf12345'),
    { code: '4/0AbCdEf12345' },
  )
})

test('reauthentication overwrites stale antigravity-oauth-token-unified and creates session marker', async () => {
  const { pool, quota } = fixture()
  quota.refreshAccountQuota = async () => null
  const account = pool.createAccountSlot('UnifiedBackup')
  pool.updateAccountQuotas(account.id, {}, 'u@example.com')
  const cliDir = join(account.dir, '.gemini', 'antigravity-cli')
  const legacyFile = join(cliDir, 'antigravity-oauth-token')
  const unifiedFile = legacyFile + '-unified'
  const sessionFile = legacyFile + '-unified-session'
  writeFileSync(unifiedFile, JSON.stringify({ token: { access_token: 'stale', refresh_token: 'rt_stale' }, auth_method: 'consumer', unified: true }))

  const flow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    openBrowser: async () => true,
    exchangeCode: async () => ({ access_token: 'fresh_at', refresh_token: 'rt_fresh', unified: true }),
    fetchUserEmail: async () => 'u@example.com',
  })
  await flow.beginAccount(account.id)
  const res = await flow.submitCode('4/1AfFreshUnifiedCode')
  assert.equal(res.ok, true)
  assert.equal(existsSync(unifiedFile), true)
  assert.equal(existsSync(sessionFile), true)
  assert.equal(existsSync(unifiedFile + '.bak'), true)
  const parsed = JSON.parse(readFileSync(unifiedFile, 'utf8'))
  assert.equal(parsed.token.refresh_token, 'rt_fresh')
  assert.equal(parsed.unified, true)
  assert.equal(parsed.id_token_email, 'u@example.com')
})

test('OAuth proxy normalization, robust code parsing, id_token email fallback, and redacted failure detail', async () => {
  const { normalizeProxyUrl, agentForScope, formatFetchError, closeProxyAgents } = await import('../../src/host/net.ts')
  const { parsePastedCode } = await import('../../src/host/oauth.ts')
  const { sanitizeAuthDetail } = await import('../../src/host/pool-auth.ts')

  // Proxy normalization: schemeless host:port -> http://, socks5h:// -> socks5://, ProxyAgent accepts socks5://.
  assert.equal(normalizeProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890')
  assert.equal(normalizeProxyUrl('socks5h://127.0.0.1:1080'), 'socks5://127.0.0.1:1080')
  const socksAgent = agentForScope('socks5h://127.0.0.1:1080', 'acc_socks')
  assert.ok(socksAgent)
  await closeProxyAgents()

  // formatFetchError surfaces nested cause codes (e.g. ECONNREFUSED).
  const fetchErr = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' }) })
  assert.match(formatFetchError(fetchErr), /fetch failed.*ECONNREFUSED/)

  // parsePastedCode handles double-encoded codes, literal +, quotes/linebreaks, and trailing &scope=.
  assert.deepEqual(
    parsePastedCode('<http://localhost:51121/oauth-callback?state=s1&code=4%252F0Ab+Cd&scope=https://www.googleapis.com/auth/flexible-api>'),
    { code: '4/0Ab+Cd', state: 's1' },
  )
  assert.deepEqual(
    parsePastedCode('4%2F0AbCdEf12345&scope=https://www.googleapis.com/auth/flexible-api'),
    { code: '4/0AbCdEf12345' },
  )

  // sanitizeAuthDetail strips secrets/tokens/emails while keeping actionable error reason.
  const redacted = sanitizeAuthDetail(new Error('token endpoint 400: invalid_grant for alice@example.com code 4/0ASecretToken'))
  assert.ok(redacted?.includes('token endpoint 400: invalid_grant'))
  assert.ok(!redacted?.includes('alice@example.com'))
  assert.ok(!redacted?.includes('4/0ASecretToken'))

  // PoolAuthFlow surfaces redacted detail on exchange_failed and falls back to token.email when userinfo returns undefined.
  const { pool, quota } = fixture()
  quota.refreshAccountQuota = async () => null
  const account = pool.createAccountSlot('FallbackEmail')
  pool.updateAccountQuotas(account.id, {}, 'fallback@example.com')

  const failFlow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    openBrowser: async () => false,
    exchangeCode: async () => { throw new Error('token endpoint 400: invalid_grant — Bad Request') },
  })
  await failFlow.begin()
  const failRes = await failFlow.submitCode('4/1AfSomeCode12345')
  assert.equal(failRes.code, 'exchange_failed')
  assert.equal(failRes.detail, 'token endpoint 400: invalid_grant — Bad Request')

  const okFlow = new PoolAuthFlow(pool, quota, () => {}, {
    ...noMachineWrites,
    openBrowser: async () => false,
    exchangeCode: async () => ({ access_token: 'at', refresh_token: 'rt', unified: true, email: 'fallback@example.com' }),
    fetchUserEmail: async () => undefined,
  })
  await okFlow.beginAccount(account.id)
  const okRes = await okFlow.submitCode('4/1AfSomeCode12345')
  assert.equal(okRes.ok, true)
  assert.equal(okRes.code, 'account_activated')
})
