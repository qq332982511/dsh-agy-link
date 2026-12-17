// Regression coverage for long-running ACP turns ending silently with no
// feedback in DSH:
//   1. Draining processes must NEVER be force-killed at `drainBudgetMs` while
//      a foreground `session/prompt` or in-turn `bg-hold` is still active.
//   2. `retireProcess` and non-forced eviction must drain (not discard) busy
//      or foreground-held processes.
//   3. Premature `end_turn` emitted as `agy acp` dies mid-turn (or during
//      `bg-hold`) recovers any final `PLANNER_RESPONSE` from `transcript.jsonl`,
//      or fails loudly instead of settling as blank `completed`.
//   4. Silent post-tool `end_turn` and `bg-hold` idle/turn cap emit visible
//      notices instead of empty `content: []`.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { ManagedAccount } from '../../../src/common/pool-types.ts'
import { defaultConfig } from '../../../src/common/types.ts'
import { AcpProcess, AcpSessionPool, runAcpAttempt } from '../../../src/features/acp/index.ts'
import { POST_TOOL_NO_REPLY_NOTICE } from '../../../src/features/acp/settle.ts'
import { IDLE_GRACE_NO_REPLY_NOTICE } from '../../../src/provider/idle-grace-reply.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'
import { driveSpan } from '../../../src/provider/span.ts'

async function waitSettled(rec: { isSettled?: boolean }, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (rec.isSettled !== true && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(rec.isSettled, true, 'recording must settle before timeout')
}

function makeDeps(store: SessionStore, runs = new RunRegistry(), extra: Partial<AttemptDeps> = {}): AttemptDeps {
  return {
    acquire: async () => () => {},
    runs,
    store,
    clearInFlightPrompt: () => {},
    registerActiveRun: () => {},
    unregisterActiveRun: () => {},
    isSuperseded: () => false,
    noteNetworkFailure: () => 1,
    clearNetworkStreak: () => {},
    dropFailoverBudget: () => {},
    clearRateLimitFailover: () => {},
    sharesSingleEgress: () => false,
    lastAccountSpawnTime: new Map(),
    minSpawnIntervalMs: 0,
    ...extra,
  }
}

function makeInput(dir: string, account?: ManagedAccount, cfgOverrides?: Partial<AttemptInput['cfg']>): AttemptInput {
  const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'run long job' }] } as unknown as Message]
  return {
    cfg: { ...defaultConfig(), transport: 'acp', permissionMode: 'skip', ...cfgOverrides },
    bin: 'agy',
    permissionMode: 'skip',
    sessionKey: 'sess-long-turn',
    workspaceRoot: dir,
    isAux: false,
    account,
    prompt: 'run long job',
    model: 'gemini-4-hydrogen',
    activeModel: 'gemini-4-hydrogen',
    effort: '',
    addDirs: [],
    persistBinding: false,
    binding: undefined,
    messages,
    newlySentImageIds: [],
    sessionAccountKey: 'sess-long-turn',
    family: 'google',
    signal: undefined,
    agyOnEvent: undefined,
    sandbox: false,
    agent: '',
  }
}

function makeSlot(): AttemptSlot {
  return {
    releaseOnce: () => {},
    armHandoff: () => ({ onFirstEvent: () => {}, dispose: () => {}, released: () => false, timedOut: () => false }),
  }
}

function makePoolStub(openSids: string[] = []) {
  const ee = new EventEmitter()
  const open = new Set(openSids)
  const stub = Object.assign(ee, {
    pid: 4242,
    alive: true,
    closed: false,
    isBusy: false,
    activePrompt: false,
    lastUsedAt: Date.now(),
    get sessionCount() { return open.size },
    isAlive(): boolean { return stub.alive },
    hasActivePrompt(): boolean { return stub.activePrompt },
    hasOpenSession(sid: string): boolean { return open.has(sid) },
    close(): void { stub.closed = true; stub.alive = false },
    closeGracefully(): Promise<void> { stub.closed = true; stub.alive = false; return Promise.resolve() },
  })
  return stub
}

async function trailingSpanText(runs: RunRegistry, rec: NonNullable<Awaited<ReturnType<typeof runAcpAttempt>>>): Promise<string> {
  let afterToolFrom = 0
  for (let i = rec.length - 1; i >= 0; i--) {
    const ev = rec.eventAt(i)
    if (ev?.kind === 'step' && ev.stepKind === 'tool' && ev.state === 'DONE') {
      afterToolFrom = i + 1
      break
    }
  }
  const chunks: string[] = []
  for await (const ch of driveSpan({ runs }, rec, afterToolFrom, true, false)) {
    if (ch.type === 'text-delta') chunks.push(ch.text)
  }
  return chunks.join('')
}

test('AcpSessionPool never force-kills a draining process past drainBudgetMs while a foreground prompt runs', () => {
  const proc = makePoolStub(['sid-main', 'sid-aux'])
  const expired: string[] = []
  const closed: Array<{ expired: boolean; reason: string }> = []
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => ({ ...defaultConfig(), backgroundWakeupTtlMinutes: 30 }),
    strays: null,
    createProcess: () => proc as unknown as AcpProcess,
    onDrainExpired: (info) => expired.push(info.reason),
    onDrainClosed: (info) => closed.push({ expired: info.expired, reason: info.reason }),
  })
  try {
    pool.acquireProcess({ bin: 'agy', cwd: '/w', accountId: 'a1', mode: 'skip', sandbox: false, agent: '' })
    proc.activePrompt = true
    proc.isBusy = true
    pool.retireProcess(proc as unknown as AcpProcess, 'timeout')
    assert.equal(pool.status().drainingProcesses, 1)
    assert.equal(proc.closed, false)

    // 90 minutes later (3x drainBudgetMs): foreground prompt is still running, must survive.
    const later = Date.now() + 90 * 60_000
    assert.equal(pool.evictIdle(later), 0)
    assert.equal(proc.closed, false)
    assert.equal(expired.length, 0)

    // Foreground prompt finishes and emits idle -> draining process closes cleanly (not expired).
    proc.activePrompt = false
    proc.isBusy = false
    proc.emit('idle')
    assert.equal(proc.closed, true)
    assert.equal(pool.status().drainingProcesses, 0)
    assert.equal(expired.length, 0)
    assert.deepEqual(closed, [{ expired: false, reason: 'timeout' }])
  } finally {
    pool.dispose()
  }
})

test('AcpSessionPool protects in-turn foreground bg-hold across retireProcess and past drainBudgetMs', () => {
  const proc = makePoolStub(['sid-hold'])
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => ({ ...defaultConfig(), backgroundWakeupTtlMinutes: 30 }),
    strays: null,
    createProcess: () => proc as unknown as AcpProcess,
  })
  try {
    pool.acquireProcess({ bin: 'agy', cwd: '/w', accountId: 'a1', mode: 'skip', sandbox: false, agent: '' })
    const releaseHold = pool.retainSession('sid-hold', 'dsh-hold', { foreground: true })

    // Sibling aux timeout retires the shared process while bg-hold has no active prompt RPC.
    pool.retireProcess(proc as unknown as AcpProcess, 'timeout')
    assert.equal(proc.closed, false, 'retireProcess must drain instead of discarding a foreground bg-hold')
    assert.equal(pool.status().drainingProcesses, 1)

    // Past 30-min drain budget: foreground bg-hold must still survive.
    assert.equal(pool.evictIdle(Date.now() + 60 * 60_000), 0)
    assert.equal(proc.closed, false)

    releaseHold()
    assert.equal(proc.closed, true)
    assert.equal(pool.status().drainingProcesses, 0)
  } finally {
    pool.dispose()
  }
})

test('non-forced evictAccount drains a busy foreground process instead of killing it mid-turn', () => {
  const proc = makePoolStub(['sid-busy'])
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    strays: null,
    createProcess: () => proc as unknown as AcpProcess,
  })
  try {
    pool.acquireProcess({ bin: 'agy', cwd: '/w', accountId: 'acc-1', mode: 'skip', sandbox: false, agent: '' })
    proc.activePrompt = true
    proc.isBusy = true
    assert.equal(pool.evictAccount('acc-1', false), 1)
    assert.equal(proc.closed, false, 'active foreground turn must be drained, not killed immediately')
    assert.equal(pool.status().drainingProcesses, 1)

    proc.activePrompt = false
    proc.isBusy = false
    proc.emit('idle')
    assert.equal(proc.closed, true)
  } finally {
    pool.dispose()
  }
})

test('ACP mid-turn process death with premature end_turn fails loudly instead of blank completed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-mid-turn-death-'))
  const store = new SessionStore(join(dir, 'sessions.json'))
  const runs = new RunRegistry()
  let alive = true
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    strays: null,
    createProcess: () => {
      const ee = new EventEmitter() as unknown as AcpProcess
      Object.assign(ee, {
        lastUsedAt: Date.now(),
        logFilePath: null,
        supportsImageBlocks: false,
        sessionCount: 1,
        isBusy: false,
        advertisedCommands: [],
        isAlive: () => alive,
        hasActivePrompt: () => false,
        hasOpenSession: () => true,
        stderrOffset: () => 0,
        readStderrSince: () => '',
        cancelSession: () => {},
        openSession: async () => ({ sessionId: 'sid-dead-mid-turn', status: 'created' as const, resumeFailed: false }),
        prompt: async (opts: { onUpdate?: (u: Record<string, unknown>) => void }) => {
          opts.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'run_command', status: 'in_progress', rawInput: { CommandLine: 'pytest' } })
          opts.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'run_command', status: 'completed', rawOutput: 'ok' })
          // Simulate agy acp receiving SIGTERM and resolving session/prompt with end_turn as it exits.
          alive = false
          return { stopReason: 'end_turn' }
        },
        close: () => { alive = false },
        closeGracefully: async () => { alive = false },
      })
      return ee
    },
  })
  try {
    const rec = await runAcpAttempt(pool, makeDeps(store, runs), makeInput(dir), makeSlot())
    assert.ok(rec !== null)
    await waitSettled(rec)
    assert.ok(rec.failureInfo !== null, 'unexpected mid-turn process death must surface an error')
    assert.match(rec.failureInfo.message, /exited mid-turn/i)
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP recovers unstreamed final PLANNER_RESPONSE from transcript.jsonl even if agy exits right after writing it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-transcript-recover-'))
  const isoDir = join(dir, 'iso')
  const sid = 'sid-recover-final'
  const logsDir = join(isoDir, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
  mkdirSync(logsDir, { recursive: true })
  const store = new SessionStore(join(dir, 'sessions.json'))
  const runs = new RunRegistry()
  const account: ManagedAccount = {
    id: 'acc_rec',
    alias: 'rec',
    email: 'rec@example.com',
    dir: isoDir,
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {},
  }
  let alive = true
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    strays: null,
    createProcess: () => {
      const ee = new EventEmitter() as unknown as AcpProcess
      Object.assign(ee, {
        lastUsedAt: Date.now(),
        logFilePath: null,
        supportsImageBlocks: false,
        sessionCount: 1,
        isBusy: false,
        advertisedCommands: [],
        isAlive: () => alive,
        hasActivePrompt: () => false,
        hasOpenSession: () => true,
        stderrOffset: () => 0,
        readStderrSince: () => '',
        cancelSession: () => {},
        openSession: async () => ({ sessionId: sid, status: 'created' as const, resumeFailed: false }),
        prompt: async (opts: { onUpdate?: (u: Record<string, unknown>) => void }) => {
          opts.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', status: 'in_progress', rawInput: { path: 'x.ts' } })
          opts.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'read_file', status: 'completed', rawOutput: 'ok' })
          writeFileSync(
            join(logsDir, 'transcript.jsonl'),
            [
              JSON.stringify({ type: 'USER_INPUT', content: 'run long job' }),
              JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Checking file', tool_calls: [{ name: 'read_file' }] }),
              JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'All 42 checks passed cleanly.' }),
            ].join('\n') + '\n',
          )
          alive = false
          return { stopReason: 'end_turn' }
        },
        close: () => { alive = false },
        closeGracefully: async () => { alive = false },
      })
      return ee
    },
  })
  try {
    const rec = await runAcpAttempt(pool, makeDeps(store, runs), makeInput(dir, account), makeSlot())
    assert.ok(rec !== null)
    await waitSettled(rec)
    assert.equal(rec.failureInfo, null)
    const text = await trailingSpanText(runs, rec)
    assert.equal(text.trim(), 'All 42 checks passed cleanly.')
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP post-tool silent end_turn (no trailing text or thinking) emits visible notice instead of blank completed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-post-tool-silent-'))
  const store = new SessionStore(join(dir, 'sessions.json'))
  const runs = new RunRegistry()
  let alive = true
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    strays: null,
    createProcess: () => {
      const ee = new EventEmitter() as unknown as AcpProcess
      Object.assign(ee, {
        lastUsedAt: Date.now(),
        logFilePath: null,
        supportsImageBlocks: false,
        sessionCount: 1,
        isBusy: false,
        advertisedCommands: [],
        isAlive: () => alive,
        hasActivePrompt: () => false,
        hasOpenSession: () => true,
        stderrOffset: () => 0,
        readStderrSince: () => '',
        cancelSession: () => {},
        openSession: async () => ({ sessionId: 'sid-post-tool-silent', status: 'created' as const, resumeFailed: false }),
        prompt: async (opts: { onUpdate?: (u: Record<string, unknown>) => void }) => {
          opts.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'edit_file', status: 'in_progress', rawInput: { path: 'a.ts' } })
          opts.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'edit_file', status: 'completed', rawOutput: 'ok' })
          return { stopReason: 'end_turn' }
        },
        close: () => { alive = false },
        closeGracefully: async () => { alive = false },
      })
      return ee
    },
  })
  try {
    const rec = await runAcpAttempt(pool, makeDeps(store, runs), makeInput(dir), makeSlot())
    assert.ok(rec !== null)
    await waitSettled(rec)
    assert.equal(rec.failureInfo, null)
    const text = await trailingSpanText(runs, rec)
    assert.ok(text.includes(POST_TOOL_NO_REPLY_NOTICE), 'must emit visible post-tool notice instead of empty content')
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bg-hold exiting on process death fails loudly and exiting on turn cap emits IDLE_GRACE_NO_REPLY_NOTICE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-hold-exit-'))
  const isoDir = join(dir, 'iso')
  const store = new SessionStore(join(dir, 'sessions.json'))
  const account: ManagedAccount = {
    id: 'acc_hold_exit',
    alias: 'hold-exit',
    email: 'hold-exit@example.com',
    dir: isoDir,
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {},
  }
  const makeHoldProc = (sid: string, mode: 'kill' | 'timeout') => {
    const ee = new EventEmitter() as unknown as AcpProcess
    let alive = true
    Object.assign(ee, {
      lastUsedAt: Date.now(),
      logFilePath: null,
      supportsImageBlocks: false,
      sessionCount: 1,
      isBusy: false,
      advertisedCommands: [],
      isAlive: () => alive,
      hasActivePrompt: () => false,
      hasOpenSession: () => true,
      stderrOffset: () => 0,
      readStderrSince: () => '',
      cancelSession: () => {},
      subscribeSession: () => () => {},
      openSession: async () => ({ sessionId: sid, status: 'created' as const, resumeFailed: false }),
      prompt: async (opts: { onUpdate?: (u: Record<string, unknown>) => void }) => {
        opts.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc-bg', title: 'run_command', rawInput: { CommandLine: 'sleep 999' }, status: 'in_progress' })
        opts.onUpdate?.({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-bg',
          title: 'run_command',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: `Command running as a background task with task id: ${sid}/task-3523` } }],
        })
        if (mode === 'kill') {
          setTimeout(() => {
            alive = false
            ee.emit('exit')
          }, 30)
        }
        return { stopReason: 'end_turn' }
      },
      close: () => { alive = false },
      closeGracefully: async () => { alive = false },
    })
    return ee
  }
  try {
    // Sub-case A: process dies during active bg-hold -> loud error.
    const sidKill = 'sid-hold-kill'
    mkdirSync(join(isoDir, '.gemini', 'antigravity-cli', 'brain', sidKill, '.system_generated', 'tasks'), { recursive: true })
    const poolKill = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), strays: null, createProcess: () => makeHoldProc(sidKill, 'kill') })
    try {
      const rec = await runAcpAttempt(
        poolKill,
        makeDeps(store, new RunRegistry(), { acpHoldTiming: { pollMs: 10, nativeWakeGraceMs: 500, autonomousDrainMs: 20, autonomousTextQuietMs: 50, maxContinuations: 2 } }),
        makeInput(dir, account, { backgroundWakeup: true }),
        makeSlot(),
      )
      assert.ok(rec !== null)
      await waitSettled(rec)
      assert.ok(rec.failureInfo !== null, 'bg-hold proc death must fail loudly')
      assert.match(rec.failureInfo.message, /exited mid-turn/i)
    } finally {
      poolKill.dispose()
    }

    // Sub-case B: bg-hold hits maxTurnMs cap without trailing text -> visible IDLE_GRACE_NO_REPLY_NOTICE.
    const sidCap = 'sid-hold-cap'
    mkdirSync(join(isoDir, '.gemini', 'antigravity-cli', 'brain', sidCap, '.system_generated', 'tasks'), { recursive: true })
    const runsCap = new RunRegistry()
    const poolCap = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), strays: null, createProcess: () => makeHoldProc(sidCap, 'timeout') })
    try {
      const rec = await runAcpAttempt(
        poolCap,
        makeDeps(store, runsCap, { acpHoldTiming: { pollMs: 10, nativeWakeGraceMs: 500, autonomousDrainMs: 20, autonomousTextQuietMs: 50, maxContinuations: 2 } }),
        makeInput(dir, account, { backgroundWakeup: true, maxTurnMinutes: 0.001 }),
        makeSlot(),
      )
      assert.ok(rec !== null)
      await waitSettled(rec)
      assert.equal(rec.failureInfo, null)
      const text = await trailingSpanText(runsCap, rec)
      assert.ok(text.includes(IDLE_GRACE_NO_REPLY_NOTICE), 'bg-hold turn cap must emit visible timeout notice')
    } finally {
      poolCap.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
