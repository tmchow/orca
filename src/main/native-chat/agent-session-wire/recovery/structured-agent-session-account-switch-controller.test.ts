import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { installFakeAppEnvironment } from '../../../../../config/scripts/test-runtime/environment/vitest-host-ports-setup'
import { AGY_HOST_SELECTION } from '../../../antigravity/accounts/agy-account-selection'
import {
  MANAGED_ACCOUNT_LANES,
  switchAccountAfterLimit
} from '../../../providers/accounts/automatic-account-switch'
import type { AutomaticSwitchAdapter } from '../../../providers/accounts/automatic-switch-adapter'
import { HostAccountMutationQueue } from '../../../providers/accounts/host-account-mutation-queue'
import { usageLimitAutoContinueSwitchDeps } from '../../../runtime/agent-session/installation/usage-limit-account-usage'
import type * as telemetryClient from '../../../telemetry/client'
import type { StructuredAgentSessionMutationContext } from '../operations/structured-agent-session-mutation-context'
import { createAccountSwitchController } from './structured-agent-session-account-switch-controller'
import {
  createCodexBackupResetRateLimits,
  createHostSwitchAdapter,
  createPauseSweepRig,
  runSweeps
} from './structured-agent-session-account-switch-pause.test-fixture'

const tracked = vi.hoisted((): { event: string; props: Record<string, unknown> }[] => [])
vi.mock('../../../telemetry/client', async (orig) => ({
  ...(await orig<typeof telemetryClient>()),
  track: (event: string, props: Record<string, unknown>) => tracked.push({ event, props })
}))

afterEach(() => {
  vi.useRealTimers()
  tracked.length = 0
  AGY_HOST_SELECTION.note({ selectedAccountId: null, accounts: [] })
})

it.each([
  ['claude', 'first'],
  ['claude', 'successive'],
  ['claude', 'last'],
  ['opencode2', 'first'],
  ['antigravity', 'same quota'],
  ['opencode2', 'held then failed'],
  ['antigravity', 'late notice'],
  ['antigravity', 'long schedule']
] as const)('%s switch with a resume save (%s)', async (provider, scenario) => {
  const workers = provider === 'claude' ? 10 : 1
  const ids = Array.from({ length: workers }, (_, i) => String(i))
  let now = 1_800_000_000_000
  const cut = {
    turnItemId: 'turn',
    chain: 0,
    fence: 1,
    turnEndedAt: now,
    resetsAt: now + 3_600_000
  }
  const accountHome = {
    variable: provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'XDG_DATA_HOME',
    path: '/A'
  }
  let scheduled = provider === 'antigravity'
  let pass = 0
  const saved = new Set<string>()
  const cursor = (id: string) => {
    const changed = saved.has(id)
    if (provider !== 'antigravity') {
      return changed ? 'new' : 'old'
    }
    return JSON.stringify({
      v: 1,
      auth: 'agy-login',
      model: changed ? 'gemini-flash' : 'gemini-pro'
    })
  }
  const moved: string[] = []
  const released: string[] = []
  const adapter: AutomaticSwitchAdapter = {
    provider: provider === 'opencode2' ? 'opencode' : provider,
    label: provider,
    after: () => 0,
    idle: () => scenario !== 'successive' || pass !== 1,
    stateKey: () => 'A',
    hasOtherAccount: () => true,
    switch: async ({ cuts, isCurrent, commitAtCut }) => {
      if (scenario !== 'successive') {
        saved.add(scenario === 'last' ? ids.at(-1)! : '0')
      }
      if (provider === 'antigravity' && !scheduled) {
        expect(cuts[0].commandsRunning).toBe(true)
      }
      const handled = cuts.filter(isCurrent)
      if (!handled.length) {
        return undefined
      }
      return commitAtCut(handled[0], async () => {
        moved.push(...handled.map((c) => c.id))
        return { ...handled[0], handled, movedTo: 'B' }
      })
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the adapter uses only the switch gates, record store and note writer in this fixture.
  const context = {
    now: () => now,
    sessions: new Set(ids),
    childWorkOpen: () => false,
    serialize: (_id: string, run: () => Promise<unknown>) => run(),
    conversation: async () => ({ journal: { appendItem: async () => {} } }),
    deps: {
      adapter: { usageLimitWork: () => ({ schedule: scheduled, command: !scheduled }) },
      store: {
        hostId: 'local',
        getConversation: () => ({ currentFence: 1 }),
        isSessionTabVisible: () => true,
        getRecord: (id: string) => ({
          provider,
          location: { executionHostId: 'local', workspaceId: 'w', wslDistro: null },
          lease: { runtimeFence: 1 },
          accountHome,
          launchedAccount: { fence: 1, accountHome },
          providerHandleChain: [
            {
              handle: {
                agent: provider,
                transport: provider === 'claude' ? 'claude-sdk' : 'acp',
                nativeId: id,
                resumeCursor: cursor(id)
              }
            }
          ]
        })
      },
      usageLimitAutoContinue: {
        isEnabled: () => true,
        isAccountSwitchingEnabled: () => true,
        isWorkspaceAsleep: () => false,
        automaticSwitchAdapters: new Map([[provider, adapter]])
      }
    }
  } as unknown as StructuredAgentSessionMutationContext
  const controller = createAccountSwitchController(
    context,
    context,
    async () => cut,
    (id) => {
      released.push(id)
    }
  )
  const waits = () =>
    ids.map((id) => {
      controller.holdsEnd(id, cut)
      return controller.awaitSwitch(id, cut.turnItemId)
    })
  const run = async () => {
    pass++
    const sweep = controller.begin(
      () => false,
      () => true
    )!
    ids.forEach((id) => sweep.collect(id, cut))
    if (scenario === 'successive') {
      saved.add(ids[pass])
    }
    await sweep.apply()
  }
  let waiting = scenario === 'late notice' ? [] : waits()
  if (scheduled) {
    await run()
    expect(moved).toEqual([])
    if (scenario === 'late notice') {
      now += 60_000
      await run()
      waiting = waits()
      await Promise.resolve()
      expect(await Promise.race([waiting[0], 'pending'])).toBe('held')
    }
    if (scenario === 'long schedule') {
      now += 59_000
      await run()
      expect(await Promise.race([waiting[0], 'pending'])).toBe('pending')
      now += 1000
      await run()
      expect(await Promise.race([waiting[0], 'pending'])).toBe('held')
      expect(controller.wasSwitched('0', cut)).toBe(false)
      expect(moved).toEqual([])
    }
    scheduled = false
  }
  await run()
  if (scenario === 'successive') {
    expect(released).toEqual([])
    await run()
  }
  expect(moved).toEqual(ids)
  if (scenario === 'held then failed') {
    await controller.releaseSwitched('0', cut, 'blocked')
    now += 60_000
    await controller.releaseSwitched('0', cut, 'blocked')
    expect(await waiting[0]).toBe('held')
    await controller.failSwitched('0', cut, 'failed')
    expect(await controller.awaitSwitch('0', cut.turnItemId)).toBe('stays')
    expect(controller.isMoved('0', cut)).toBe(false)
    expect(released).toEqual(['0', '0'])
    return
  }
  for (const id of moved) {
    expect(controller.isSwitchedPending(id, cut)).toBe(true)
    controller.confirmContinued(id, cut)
  }
  expect(released).toEqual([])
  expect(await Promise.all(waiting)).toEqual(
    ids.map(() => (scenario === 'long schedule' || scenario === 'late notice' ? 'held' : 'moved'))
  )
})

it('does not remember a deferred lease-release check as an unchanged 5-minute skip', async () => {
  let now = 1_800_000_000_000
  const cut = {
    turnItemId: 'turn-defer',
    chain: 0,
    fence: 1,
    turnEndedAt: now,
    resetsAt: now + 3_600_000
  }
  const accountHome = { variable: 'CODEX_HOME', path: '/A' }
  let lease: Record<string, unknown> = { runtimeFence: 1 }
  let attributionOk = true
  let calls = 0
  const moved: string[] = []
  const adapter: AutomaticSwitchAdapter = {
    provider: 'codex',
    label: 'Codex',
    after: () => 0,
    idle: () => true,
    stateKey: () => 'A',
    hasOtherAccount: () => true,
    switch: async ({ cuts, isCurrent, commitAtCut }) => {
      calls += 1
      if (calls === 1) {
        // Dead-agent lease release lands mid-switch: check() returns 'defer', not a permanent 'no'.
        lease = {
          claimStatus: 'released',
          handoffStage: null,
          unreconciled: false,
          runtimeFence: 2,
          deathEvidence: { ownerFence: 1 }
        }
        attributionOk = false
      }
      const handled = cuts.filter(isCurrent)
      if (!handled.length) {
        return undefined
      }
      return commitAtCut(handled[0], async () => {
        moved.push(handled[0].id)
        return { ...handled[0], handled, movedTo: 'B' }
      })
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fixture exposes only fields read by createAccountSwitchController.
  const context = {
    now: () => now,
    sessions: new Set(['s1']),
    childWorkOpen: () => false,
    serialize: (_id: string, run: () => Promise<unknown>) => run(),
    conversation: async () => ({ journal: { appendItem: async () => {} } }),
    deps: {
      store: {
        hostId: 'local',
        getConversation: () => ({ currentFence: 1 }),
        isSessionTabVisible: () => false,
        isSessionInBackground: () => true,
        getRecord: () => ({
          provider: 'codex',
          location: { executionHostId: 'local', workspaceId: 'w', wslDistro: null },
          lease,
          accountHome,
          launchedAccount: { fence: 1, accountHome },
          providerHandleChain: []
        })
      },
      usageLimitAutoContinue: {
        isEnabled: () => true,
        isAccountSwitchingEnabled: () => true,
        isWorkspaceAsleep: () => false,
        automaticSwitchAdapters: new Map([['codex', adapter]])
      }
    }
  } as unknown as StructuredAgentSessionMutationContext
  const controller = createAccountSwitchController(
    context,
    context,
    async () => cut,
    () => {}
  )
  const runSweep = async () => {
    const sweep = controller.begin(
      () => false,
      () => attributionOk
    )!
    sweep.collect('s1', cut)
    await sweep.apply()
  }

  await runSweep()
  expect(calls).toBe(1)
  expect(moved).toEqual([])

  // 10s later (well under UNCHANGED_SKIP_MS = 5 min), same stamp must retry immediately.
  now += 10_000
  attributionOk = true
  await runSweep()
  expect(calls).toBe(2)
  expect(moved).toEqual(['s1'])
})

const selectCodex = (
  rig: ReturnType<typeof createPauseSweepRig>,
  id: string
): { activeAccountId: string } => {
  rig.applySettings({
    activeCodexManagedAccountId: id,
    activeCodexManagedAccountIdsByRuntime: { host: id, wsl: {} }
  })
  return { activeAccountId: id }
}

const codexSwitchDeps = (
  rig: ReturnType<typeof createPauseSweepRig>,
  select: Parameters<typeof switchAccountAfterLimit>[1]['select'],
  canPrepare = () => true
) => ({
  lane: MANAGED_ACCOUNT_LANES.codex,
  settings: rig.settings,
  saveState: rig.applySettings,
  rateLimits: null,
  launchEnv: () => ({}),
  launchHome: async () => rig.home,
  transcript: async () => undefined,
  canPrepare,
  select,
  now: rig.now
})

it('pauses failed and timed-out switches for 60s across real settings saves, settles verdicts, and continues on recovery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-switch-pause-'))
  installFakeAppEnvironment({ getPath: () => root })
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  let failSelect = true
  const codex = createPauseSweepRig(
    'codex',
    (request) =>
      switchAccountAfterLimit(
        { ...request, provider: 'codex' },
        codexSwitchDeps(codex, async (id, beforeCommit) => {
          beforeCommit(() => true)
          if (failSelect) {
            throw new Error('select failed')
          }
          return selectCodex(codex, id)
        })
      ),
    { root }
  )
  codex.controller.holdsEnd('s1', codex.cut)
  const verdict = codex.controller.awaitSwitch('s1', codex.cut.turnItemId)
  await runSweeps(codex, 30)
  expect(codex.tries()).toBe(5)
  expect(codex.warnings.filter((m) => m === 'automatic account switch failed')).toHaveLength(5)
  expect(await Promise.race([verdict, 'pending'])).toBe('stays')
  expect(
    tracked.filter((e) => e.event === 'automatic_account_switch_attempt').map((e) => e.props)
  ).toEqual([
    expect.objectContaining({
      provider: 'codex',
      outcome: 'failed',
      reason: 'switch_failed',
      failure_class: 'threw'
    })
  ])

  failSelect = false
  codex.advance(10_000)
  await codex.sweep()
  expect(codex.tries()).toBe(6)
  expect(codex.settings().activeCodexManagedAccountId).toBe('b')
  expect(codex.continued).toEqual(['s1'])
  expect(await codex.controller.awaitSwitch('s1', codex.cut.turnItemId)).toBe('moved')

  for (const reason of ['timeout', 'person_or_newer_work'] as const) {
    tracked.length = 0
    const stopRig = createPauseSweepRig('claude', async (request) => {
      if (reason === 'timeout') {
        stopRig.applySettings({
          accountCooldowns: { claude: { 'v1:host:a:w': stopRig.now() + 3_600_000 } }
        })
      }
      return request.stop?.(reason)
    })
    stopRig.controller.holdsEnd('s1', stopRig.cut)
    const stopVerdict = stopRig.controller.awaitSwitch('s1', stopRig.cut.turnItemId)
    await runSweeps(stopRig, 30)
    expect(stopRig.tries()).toBe(5)
    expect(await Promise.race([stopVerdict, 'pending'])).toBe('stays')
    if (reason === 'timeout') {
      expect(
        tracked.filter((e) => e.event === 'automatic_account_switch_attempt').map((e) => e.props)
      ).toEqual([expect.objectContaining({ provider: 'claude', outcome: 'failed', reason })])
    }
  }
})

it('retries on the next sweep after a real change during a failed try', async () => {
  let mode: 'unpause-during' | 'clear-cooldown-during' | 'idle' = 'unpause-during'
  const codex = createPauseSweepRig('codex', async () => {
    if (mode === 'unpause-during') {
      codex.applySettings({ pausedAccounts: { codex: [] } })
      mode = 'clear-cooldown-during'
    } else if (mode === 'clear-cooldown-during') {
      codex.applySettings({
        accountCooldowns: { codex: { 'v1:host:a:w': codex.now() + 3_600_000 } }
      })
      mode = 'idle'
    }
    throw new Error('transient')
  })
  codex.applySettings({
    pausedAccounts: { codex: ['b'] },
    accountCooldowns: { codex: { 'v1:host:b:w': codex.now() + 3_600_000 } }
  })
  await runSweeps(codex, 4)
  expect(codex.tries()).toBe(3)

  // Antigravity: accountOrder change during try breaks pause; signedOutAt/driftingAccountIds does not.
  let agyFailCount = 0
  const agy = createPauseSweepRig('antigravity', async () => {
    agyFailCount += 1
    const base = {
      selectedAccountId: 'a',
      accountOrder: ['b', 'a'],
      accounts: ['a', 'b'].map((id) => ({
        id,
        email: `${id}@example.test`,
        updatedAt: agyFailCount === 1 ? agy.now() : agy.now() - 10_000,
        ...(agyFailCount > 1 && id === 'a' ? { signedOutAt: agy.now() } : {})
      }))
    }
    AGY_HOST_SELECTION.note(agyFailCount === 1 ? base : { ...base, driftingAccountIds: ['a'] })
    throw new Error('agy write refused')
  })
  await runSweeps(agy, 3)
  expect(agy.tries()).toBe(2)
})

it.each([true, false])(
  'gives one more try at 10s after an ordinary no-room result writes source cooldown (recovers=%s)',
  async (recovers) => {
    let backupHasRoom = false
    const rig = createPauseSweepRig('codex', async (request) => {
      rig.applySettings({
        accountCooldowns: { codex: { 'v1:host:a:w': rig.now() + 3_600_000 } }
      })
      if (!backupHasRoom) {
        return { reasons: [{ cut: request.cuts[0], reason: 'all-cooling-down' }] }
      }
      selectCodex(rig, 'b')
      return { ...request.cuts[0], handled: request.cuts, movedTo: 'b' }
    })
    await rig.sweep()
    expect(rig.tries()).toBe(1)
    backupHasRoom = recovers
    rig.advance(10_000)
    await runSweeps(rig, recovers ? 1 : 29)
    expect(rig.tries()).toBe(2)
    expect(rig.continued).toEqual(recovers ? ['s1'] : [])
  }
)

it('treats a timed-out wait on an in-flight switch as waiting rather than a 60s timeout pause', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const t0 = 1_800_000_000_000
  vi.setSystemTime(t0)
  const root = mkdtempSync(join(tmpdir(), 'orca-switch-waiter-'))
  installFakeAppEnvironment({ getPath: () => root })
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  let peerEntered!: () => void
  let releasePeer!: () => void
  const entered = new Promise<void>((resolve) => void (peerEntered = resolve))
  const rig = createPauseSweepRig('codex', (request) => hostAdapter.switch(request), {
    root,
    now: t0
  })
  const hostAdapter = createHostSwitchAdapter('codex', rig, root, {
    accountMutationIdle: () => true,
    markAccountSignedOut: async () => {},
    selectHostAccountIfIdle: async (id, beforeCommit) => {
      beforeCommit(() => true)
      return { accounts: [], ...selectCodex(rig, id) }
    }
  })
  const peer = hostAdapter.switch({
    provider: 'codex',
    hostId: 'local',
    cuts: [
      {
        id: 'peer',
        cut: { ...rig.cut, turnItemId: 'peer-turn' },
        home: rig.home,
        sourceProof: { kind: 'managed', accountId: 'a' }
      }
    ],
    isCurrent: () => true,
    // Hold inFlightSwitch past 15s (e.g. session serialization) while the mutation queue stays idle.
    commitAtCut: async () => {
      peerEntered()
      await new Promise<void>((resolve) => void (releasePeer = resolve))
      return undefined
    }
  })
  await entered
  const waiterSweep = rig.sweep()
  rig.advance(15_000)
  await vi.advanceTimersByTimeAsync(15_000)
  await waiterSweep
  expect(rig.tries()).toBe(1)
  expect(tracked.filter((e) => e.props.reason === 'timeout')).toEqual([])

  releasePeer()
  await peer
  rig.advance(10_000)
  vi.setSystemTime(rig.now())
  await rig.sweep()
  expect([rig.tries(), rig.settings().activeCodexManagedAccountId]).toEqual([2, 'b'])
  expect(rig.continued).toEqual(['s1'])
})

it('pauses slow selections while the mutation queue is busy and ends the pause when selection commits', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const t0 = 1_800_000_000_000
  vi.setSystemTime(t0)
  const root = mkdtempSync(join(tmpdir(), 'orca-switch-slow-'))
  installFakeAppEnvironment({ getPath: () => root })
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))

  const makeSlowRig = () => {
    let finishSelect: ((moved: boolean) => void) | undefined
    let onSelectEntered: (() => void) | undefined
    let queue!: HostAccountMutationQueue
    const rig = createPauseSweepRig(
      'codex',
      (request) =>
        switchAccountAfterLimit(
          { ...request, provider: 'codex' },
          codexSwitchDeps(
            rig,
            (id, beforeCommit) =>
              queue.automaticSwitchIfIdle(async (stillIdle) => {
                beforeCommit(stillIdle)
                const ok = await new Promise<boolean>((resolve) => {
                  finishSelect = resolve
                  onSelectEntered?.()
                })
                return ok ? selectCodex(rig, id) : undefined
              }),
            queue.idle
          )
        ),
      { root, now: t0, idle: () => queue.idle() }
    )
    queue = new HostAccountMutationQueue('codex', {
      getSettings: rig.settings,
      updateSettings: rig.applySettings
    })
    return {
      rig,
      queue,
      stepTimeout: async (commit: boolean, settleDelayMs = 0) => {
        const entered = new Promise<void>((resolve) => void (onSelectEntered = resolve))
        let settled = false
        const p = rig.sweep().then(() => void (settled = true))
        await Promise.race([entered, p])
        if (settled) {
          return false
        }
        expect(queue.idle()).toBe(false)
        rig.advance(15_000)
        await vi.advanceTimersByTimeAsync(15_000)
        await p
        expect(queue.idle()).toBe(false)
        if (settleDelayMs > 0) {
          rig.advance(settleDelayMs)
        }
        finishSelect?.(commit)
        await vi.waitFor(() => expect(queue.idle()).toBe(true))
        return true
      }
    }
  }

  // 1. Failing slow selections stay paused for 60s (4 tries in 5 min instead of 12).
  const slowFail = makeSlowRig()
  while (slowFail.rig.now() - t0 < 300_000) {
    await slowFail.stepTimeout(false)
    slowFail.rig.advance(10_000)
  }
  expect(slowFail.rig.tries()).toBe(4)

  // 2. If a timed-out selection commits later, the changed selection ends the 60s pause at the next sweep.
  const slowCommit = makeSlowRig()
  expect(await slowCommit.stepTimeout(true, 5_000)).toBe(true)
  expect([slowCommit.rig.tries(), slowCommit.rig.settings().activeCodexManagedAccountId]).toEqual([
    1,
    'b'
  ])
  slowCommit.rig.advance(5_000)
  await slowCommit.rig.sweep()
  expect([slowCommit.rig.tries(), slowCommit.rig.continued]).toEqual([2, ['s1']])
})

it.each([
  ['failed', 60_000],
  ['no-room', 300_000]
] as const)(
  'retries at the next check when a candidate reset passes during a %s try, then holds the full wait without looping',
  async (kind, waitMs) => {
    const t0 = 1_800_000_000_000
    const rateLimits = createCodexBackupResetRateLimits(t0, t0 + 5_000)
    let attempt = 0
    const rig = createPauseSweepRig(
      'codex',
      async (request) => {
        attempt += 1
        // First try spans the 5s reset (8s long); later tries take 2s so afterNow stays distinct from now.
        rig.advance(attempt === 1 ? 8_000 : 2_000)
        if (kind === 'failed') {
          rig.applySettings({
            accountCooldowns: { codex: { 'v1:m:a:all': rig.now() + 3_600_000 } }
          })
          throw new Error('select failed')
        }
        return { reasons: [{ cut: request.cuts[0], reason: 'all-cooling-down' }] }
      },
      {
        now: t0,
        earliestSwitchResetAt: (record, now, at) =>
          switchDeps.earliestSwitchResetAt(record, now, at)
      }
    )
    if (kind === 'no-room') {
      rig.applySettings({ accountCooldowns: { codex: { 'v1:m:a:all': t0 + 3_600_000 } } })
    }
    const switchDeps = usageLimitAutoContinueSwitchDeps(rig.settings, () => rateLimits)

    await rig.sweep()
    expect(rig.tries()).toBe(1)

    // Next 10s check runs at t0 + 10s (2s after afterNow = t0 + 8s) and retries once for the passed reset.
    rig.advance(2_000)
    await rig.sweep()
    expect(rig.tries()).toBe(2)

    // After the retry ends at t0 + 12s with the reset already past, the full waitMs holds from afterNow (never loops).
    rig.advance(8_000)
    await runSweeps(rig, waitMs / 10_000)
    expect(rig.tries()).toBe(2)

    rig.advance(10_000)
    await rig.sweep()
    expect(rig.tries()).toBe(3)
  }
)

it('pauses 60s when a deferred check is followed by a throw, and retries immediately when defer causes person_or_newer_work', async () => {
  const releasedLease = {
    claimStatus: 'released',
    handoffStage: null,
    unreconciled: false,
    runtimeFence: 2,
    deathEvidence: { ownerFence: 1 }
  }
  const makeDeferred = (
    handler: (
      req: Parameters<AutomaticSwitchAdapter['switch']>[0],
      attempt: number,
      defer: () => void
    ) => ReturnType<AutomaticSwitchAdapter['switch']>
  ) => {
    let attributionOk = true
    const rig = createPauseSweepRig('codex', (req) =>
      handler(req, rig.tries(), () => {
        rig.setLease(releasedLease)
        attributionOk = false
      })
    )
    const sweep = async () => {
      const pass = rig.controller.begin(
        () => false,
        () => attributionOk
      )!
      pass.collect('s1', rig.cut)
      await pass.apply()
    }
    return {
      rig,
      sweep,
      restore: () => {
        rig.setLease({ runtimeFence: 1 })
        attributionOk = true
      }
    }
  }

  const thrown = makeDeferred(async ({ cuts, isCurrent }, attempt, defer) => {
    if (attempt === 1) {
      defer()
    }
    isCurrent(cuts[0])
    throw new Error('select failed')
  })
  await thrown.sweep()
  thrown.restore()
  thrown.rig.advance(10_000)
  await runSweeps({ advance: thrown.rig.advance, sweep: thrown.sweep }, 29)
  expect(thrown.rig.tries()).toBe(5)

  const moved: string[] = []
  const commitDefer = makeDeferred(async ({ cuts, commitAtCut }, attempt, defer) => {
    if (attempt === 1) {
      defer()
    }
    // commitAtCut turns !isCurrent into stop('person_or_newer_work') when check() returns 'defer'.
    return commitAtCut(cuts[0], async () => {
      moved.push(cuts[0].id)
      return { ...cuts[0], handled: cuts, movedTo: 'B' }
    })
  })
  await commitDefer.sweep()
  expect([commitDefer.rig.tries(), moved]).toEqual([1, []])
  commitDefer.rig.advance(10_000)
  commitDefer.restore()
  await commitDefer.sweep()
  expect([commitDefer.rig.tries(), moved]).toEqual([2, ['s1']])
})
