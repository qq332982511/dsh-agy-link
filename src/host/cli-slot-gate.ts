// Shared Win32 Credential Manager / SSH-isolation gate for CLI quota and tier probes.
//
// Extracted so `QuotaService.readCliUsage` and `probeCliPlanTierWithGate` follow
// the exact same lock acquisition order, SSH-isolation guard, and per-account
// timeout cooldown without duplicating boilerplate.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { type BankedQuotaReset, type ManagedAccount } from '../common/pool-types.ts'
import { CLI_USAGE_TIMEOUT_RETRY_MS } from '../common/timeouts.ts'
import { supportsSshIsolation } from '../runtime/agy/env.ts'
import { readAgyCredits, readAgyUsageResult, usageGroupsToFamilies, type AgyUsageGroup } from './agy-usage.ts'
import { acquireCrossProcessSlotLock, credentialSlotMutex } from './credential-slot.ts'

export interface CliSlotGateOptions<T> {
  account: ManagedAccount
  bin: string | null | undefined
  agyVersion: string | null
  resolveAgyVersion?: () => Promise<string | null>
  force?: boolean
  holder: string
  skipUntil: Map<string, number>
  poolDir?: string
  cliSlotHoldsAccount: (account: ManagedAccount) => Promise<boolean>
  prepareCliToken: (account: ManagedAccount, withSlotSync?: boolean) => Promise<boolean>
  run: (resolvedAgyVersion: string | null) => Promise<T | null>
}

function hasUnifiedTokenFile(account: ManagedAccount): boolean {
  return Boolean(
    account.dir && existsSync(join(account.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified')),
  )
}

export async function runWithCliSlotGate<T>(opts: CliSlotGateOptions<T>): Promise<T | null> {
  const { account, bin, skipUntil } = opts
  if (!bin) return null
  if (opts.force) skipUntil.delete(account.id)
  if (Date.now() < (skipUntil.get(account.id) ?? 0)) return null

  let agyVersion = opts.agyVersion
  if (agyVersion === null && opts.resolveAgyVersion !== undefined) {
    agyVersion = await opts.resolveAgyVersion().catch(() => null)
  }

  const isIsolated = Boolean(account.dir && !account.systemHome)
  if (isIsolated) {
    // Unified OAuth tokens (`antigravity-oauth-token-unified`, agy >= 1.5.31) are
    // routed to AICode where legacy CCPA quota-summary REST always 403s, and agy
    // >= 1.4.8 isolates file tokens under SSH_CONNECTION. Allow CLI even if version
    // probing returned null on non-win32 hosts.
    const canIsolateCli =
      supportsSshIsolation(agyVersion) ||
      (process.platform !== 'win32' && (account.quotaUnavailable?.reason === 'no_summary_access' || hasUnifiedTokenFile(account)))
    if (!canIsolateCli) return null
    if (!(await opts.prepareCliToken(account, false))) return null
    const res = await opts.run(agyVersion)
    if (res === null) skipUntil.set(account.id, Date.now() + CLI_USAGE_TIMEOUT_RETRY_MS)
    else skipUntil.delete(account.id)
    return res
  }

  let releaseMutex: (() => void) | null = null
  let releaseFileLock: (() => void) | null = null
  if (process.platform === 'win32') {
    try {
      releaseMutex = await credentialSlotMutex.acquire({
        timeoutMs: 4_000,
        pollMs: 500,
        shouldProceed: () => true,
      })
      if (opts.poolDir) {
        releaseFileLock = await acquireCrossProcessSlotLock(opts.poolDir, {
          timeoutMs: 4_000,
          holder: opts.holder,
        })
      }
    } catch {
      releaseMutex?.()
      return null
    }
  }

  try {
    if (!(await opts.cliSlotHoldsAccount(account))) return null
    if (!(await opts.prepareCliToken(account, true))) return null
    const res = await opts.run(agyVersion)
    if (res === null) skipUntil.set(account.id, Date.now() + CLI_USAGE_TIMEOUT_RETRY_MS)
    else skipUntil.delete(account.id)
    return res
  } finally {
    try { releaseFileLock?.() } catch { /* ignore */ }
    releaseMutex?.()
  }
}

/** Probe CLI usage (`/usage` or `agy usage`) under the shared credential/SSH gate. */
export async function probeCliUsageWithGate(opts: {
  account: ManagedAccount
  bin: string | null | undefined
  agyVersion: string | null
  resolveAgyVersion?: () => Promise<string | null>
  force?: boolean
  env: NodeJS.ProcessEnv
  preemptAutoUpdate?: boolean
  skipUntil: Map<string, number>
  poolDir?: string
  cliSlotHoldsAccount: (account: ManagedAccount) => Promise<boolean>
  prepareCliToken: (account: ManagedAccount, withSlotSync?: boolean) => Promise<boolean>
}): Promise<{ families: ReturnType<typeof usageGroupsToFamilies>; groups: readonly AgyUsageGroup[]; bankedResets?: BankedQuotaReset[]; authoritative?: boolean } | null> {
  if (!opts.bin) return null
  const result = await runWithCliSlotGate({
    account: opts.account,
    bin: opts.bin,
    agyVersion: opts.agyVersion,
    resolveAgyVersion: opts.resolveAgyVersion,
    force: opts.force,
    holder: 'quota-cli',
    skipUntil: opts.skipUntil,
    poolDir: opts.poolDir,
    cliSlotHoldsAccount: opts.cliSlotHoldsAccount,
    prepareCliToken: opts.prepareCliToken,
    run: (resolvedAgyVersion) => readAgyUsageResult({
      bin: opts.bin!,
      env: opts.env,
      agyVersion: resolvedAgyVersion ?? (hasUnifiedTokenFile(opts.account) ? '1.5.31' : null),
      timeoutMs: 20_000,
      preemptAutoUpdate: opts.preemptAutoUpdate,
    }),
  })
  if (!result) return null
  return {
    families: usageGroupsToFamilies(result.groups),
    groups: result.groups,
    ...(result.bankedResets !== undefined ? { bankedResets: result.bankedResets } : {}),
    ...(result.authoritative !== undefined ? { authoritative: result.authoritative } : {}),
  }
}

/** Probe CLI AI Credits balance (`/credits`) under the shared credential/SSH gate. */
export function probeCliCreditsWithGate(opts: {
  account: ManagedAccount
  bin: string | null | undefined
  agyVersion: string | null
  resolveAgyVersion?: () => Promise<string | null>
  force?: boolean
  env: NodeJS.ProcessEnv
  preemptAutoUpdate?: boolean
  skipUntil: Map<string, number>
  poolDir?: string
  cliSlotHoldsAccount: (account: ManagedAccount) => Promise<boolean>
  prepareCliToken: (account: ManagedAccount, withSlotSync?: boolean) => Promise<boolean>
}): Promise<number | null> {
  if (!opts.bin) return Promise.resolve(null)
  return runWithCliSlotGate({
    account: opts.account,
    bin: opts.bin,
    agyVersion: opts.agyVersion,
    resolveAgyVersion: opts.resolveAgyVersion,
    force: opts.force,
    holder: 'credits-cli',
    skipUntil: opts.skipUntil,
    poolDir: opts.poolDir,
    cliSlotHoldsAccount: opts.cliSlotHoldsAccount,
    prepareCliToken: opts.prepareCliToken,
    run: () => readAgyCredits({
      bin: opts.bin!,
      env: opts.env,
      timeoutMs: 15_000,
      preemptAutoUpdate: opts.preemptAutoUpdate,
    }),
  })
}
