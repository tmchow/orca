import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { indexAccountUsageObservations } from '#shared/agent-usage/rate-limits/account-usage-observations'
import type { ProviderRateLimits } from '#shared/agent-usage/rate-limits/rate-limit-types'
import { getDefaultPersistedState } from '#shared/orca-profiles/constants'
import { activeCooldownKeys } from '#shared/settings/account-fallback-cooldowns'
import type { GlobalSettings } from '#shared/settings/global-settings-types'
import { automaticAccountSwitchAfter } from '#shared/settings/host-owned-settings'
import type { AgentSessionAccountHome } from '#shared/agent-session/lifecycle/accounts/agent-session-account-home'
import { AGY_HOST_SELECTION } from '../../../antigravity/accounts/agy-account-selection'
import { updateSettings } from '../../../persistence/applying-settings/settings-update'
import type { AutomaticSwitchAdapter } from '../../../providers/accounts/automatic-switch-adapter'
import {
  createHostAutomaticSwitchAdapters,
  type HostAutomaticSwitchAdapterDeps
} from '../../../runtime/agent-session/installation/automatic-switch-host-adapters'
import {
  usageLimitAccountSources,
  withSavedAccounts,
  type usageLimitAutoContinueSwitchDeps
} from '../../../runtime/agent-session/installation/usage-limit-account-usage'
import { createAutomaticSwitchStateKey } from '../../../runtime/agent-session/usage-limits/automatic-switch'
import { noteChatUsageLimitReached } from '../../../telemetry/automatic-account-switch-limit-telemetry'
import type { StructuredAgentSessionMutationContext } from '../operations/structured-agent-session-mutation-context'
import { createAccountSwitchController } from './structured-agent-session-account-switch-controller'
import type { UsageLimitSweepDeps } from './structured-agent-session-host-background'
import { UsageLimitAccountHolds } from './structured-agent-session-usage-limit-account-hold'
import { UsageLimitColdCuts } from './structured-agent-session-usage-limit-cold-cuts'
import { runUsageLimitContinueSweep } from './structured-agent-session-usage-limit-sweep'

const DEFAULT_ROOT = '/tmp/orca-switch-pause'

function seedCodexAuth(root: string, id: string): string {
  const dir = join(root, 'codex-accounts', id, 'home')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.orca-managed-home'), `${id}\n`, 'utf-8')
  const jwt = (payload: object) => Buffer.from(JSON.stringify(payload)).toString('base64url')
  const idToken = `${jwt({ alg: 'none', typ: 'JWT' })}.${jwt({
    email: `${id}@example.test`,
    'https://api.openai.com/auth': { workspace_account_id: `ws-${id}` }
  })}.`
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        account_id: `provider-${id}`,
        access_token: 'fixture-access',
        refresh_token: 'fixture-refresh',
        id_token: idToken
      }
    })
  )
  return dir
}

export type PauseSweepRigOptions = {
  root?: string
  now?: number
  home?: AgentSessionAccountHome
  accountId?: string
  turnItemId?: string
  providerHandleChain?: readonly unknown[]
  skipDefaultAgyNote?: boolean
  idle?: () => boolean
  noteLimitReached?: boolean
  shellEnvironmentRevision?: () => number
  earliestSwitchResetAt?: ReturnType<
    typeof usageLimitAutoContinueSwitchDeps
  >['earliestSwitchResetAt']
}

export async function runSweeps(
  rig: { advance: (ms: number) => void; sweep: () => Promise<void> },
  count: number,
  stepMs = 10_000
) {
  for (let i = 0; i < count; i += 1) {
    if (i > 0) {
      rig.advance(stepMs)
    }
    await rig.sweep()
  }
}

export function createPauseSweepRig(
  provider: 'codex' | 'claude' | 'antigravity',
  runSwitch: AutomaticSwitchAdapter['switch'],
  options: PauseSweepRigOptions = {}
) {
  const root = options.root ?? DEFAULT_ROOT
  let now = options.now ?? 1_800_000_000_000
  const state = getDefaultPersistedState(root)
  const baseSettings = state.settings
  baseSettings.automaticAccountSwitching = true
  const accountMeta = (id: string) => ({
    id,
    email: `${id}@example.test`,
    createdAt: now,
    lastAuthenticatedAt: now,
    updatedAt: now
  })
  let codexHomeA = join(root, 'codex-a')
  if (provider === 'codex') {
    const homeOf = (id: string) =>
      root === DEFAULT_ROOT ? join(root, `codex-${id}`) : seedCodexAuth(root, id)
    codexHomeA = homeOf('a')
    baseSettings.codexManagedAccounts = ['a', 'b'].map((id) => ({
      ...accountMeta(id),
      managedHomePath: id === 'a' ? codexHomeA : homeOf(id),
      managedHomeRuntime: 'host' as const,
      providerAccountId: `provider-${id}`,
      workspaceAccountId: `ws-${id}`,
      workspaceLabel: null
    }))
    baseSettings.activeCodexManagedAccountId = 'a'
    baseSettings.activeCodexManagedAccountIdsByRuntime = { host: 'a', wsl: {} }
    baseSettings.codexShareHistoryAcrossAccounts = true
  } else if (provider === 'claude') {
    baseSettings.claudeManagedAccounts = ['a', 'b'].map((id) => ({
      ...accountMeta(id),
      authMethod: 'subscription-oauth' as const,
      managedAuthPath: ''
    }))
    baseSettings.activeClaudeManagedAccountId = 'a'
    baseSettings.activeClaudeManagedAccountIdsByRuntime = { host: 'a', wsl: {} }
  } else if (!options.skipDefaultAgyNote) {
    AGY_HOST_SELECTION.note({
      selectedAccountId: 'a',
      accountOrder: ['a', 'b'],
      accounts: ['a', 'b'].map((id) => ({ id, email: `${id}@example.test`, updatedAt: now }))
    })
  }
  const noop = () => {}
  const applySettings = (patch: Partial<GlobalSettings>) =>
    updateSettings(
      {
        state,
        bumpLocalWorktreeScanGeneration: noop,
        removeRetainedBlob: noop,
        scheduleSave: noop,
        notifySettingsChanged: noop
      },
      patch,
      { notifyListeners: false }
    )
  const sources = withSavedAccounts(
    usageLimitAccountSources({
      rateLimits: () => null,
      settings: () => state.settings,
      shellEnvironment: async () => ({}),
      shellEnvironmentRevision: options.shellEnvironmentRevision ?? (() => 1),
      claudeLaunchEnv: () => ({}),
      processEnvironment: {}
    }),
    () => state.settings.antigravityChatAuth
  )
  const stateKey = createAutomaticSwitchStateKey(() => state.settings, sources.accountWitness)
  const home: AgentSessionAccountHome =
    options.home ??
    (provider === 'codex'
      ? { variable: 'CODEX_HOME', path: codexHomeA }
      : provider === 'claude'
        ? { variable: 'CLAUDE_CONFIG_DIR', path: join(root, 'claude-a') }
        : { variable: 'ANTIGRAVITY_CLI_HOME', path: join(root, 'agy') })
  const activeHome = (): AgentSessionAccountHome => {
    if (provider !== 'codex') {
      return home
    }
    const acc = state.settings.codexManagedAccounts?.find(
      (a) => a.id === state.settings.activeCodexManagedAccountId
    )
    return acc ? { variable: 'CODEX_HOME', path: acc.managedHomePath } : home
  }
  const cut = {
    turnItemId: options.turnItemId ?? 'turn-1',
    chain: 0,
    fence: 1,
    turnEndedAt: now,
    resetsAt: now + 3_600_000
  }
  const warnings: string[] = []
  let tries = 0
  let lease: Record<string, unknown> = { runtimeFence: 1 }
  const adapter: AutomaticSwitchAdapter = {
    provider,
    label: provider === 'antigravity' ? 'Antigravity' : provider,
    after: () => automaticAccountSwitchAfter(state.settings, provider),
    idle: () => options.idle?.() ?? true,
    stateKey: () =>
      provider === 'antigravity'
        ? stateKey('antigravity', `:0:${AGY_HOST_SELECTION.rosterKey()}`)
        : stateKey(provider),
    cooldownKeys: (at) => activeCooldownKeys(state.settings, provider, null, at),
    hasOtherAccount: () => true,
    switch: (request) => {
      tries += 1
      return runSwitch(request)
    }
  }
  const baseRecord = {
    provider,
    location: { executionHostId: 'local', workspaceId: 'w', wslDistro: null },
    accountHome: home,
    launchedAccount: {
      fence: 1,
      route: 'managed' as const,
      accountId: options.accountId ?? 'a',
      accountHome: home
    },
    providerHandleChain: options.providerHandleChain ?? []
  }
  const currentRecord = () => ({ ...baseRecord, lease })
  const logger = { warn: (message: string) => void warnings.push(message), error: () => {} }
  const hostDeps = {
    store: {
      hostId: 'local',
      getConversation: () => ({ currentFence: 1 }),
      isSessionTabVisible: () => true,
      isSessionInBackground: () => false,
      listRecords: () => [currentRecord()],
      getRecord: currentRecord
    },
    logger,
    launchAccountHome: async () => activeHome(),
    usageLimitAutoContinue: {
      ...sources,
      isEnabled: () => true,
      isAccountSwitchingEnabled: () => true,
      isAutomaticAccountSwitchingOn: () => true,
      isWorkspaceAsleep: () => false,
      ...(options.earliestSwitchResetAt
        ? { earliestSwitchResetAt: options.earliestSwitchResetAt }
        : {}),
      automaticSwitchAdapters: new Map([[provider, adapter]])
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture provides only the host slices used by switch sweeps.
  const context = {
    now: () => now,
    sessions: new Set(['s1']),
    childWorkOpen: () => false,
    serialize: (_id: string, run: () => Promise<unknown>) => run(),
    conversation: async () => ({ journal: { appendItem: async () => {} } }),
    deps: hostDeps
  } as unknown as StructuredAgentSessionMutationContext
  const controller = createAccountSwitchController(
    context,
    context,
    async () => cut,
    () => {}
  )
  const holds = new UsageLimitAccountHolds(async () => false, controller.isMoved)
  const sessions = new Map([['s1', {}]])
  const cold = new UsageLimitColdCuts({
    sessions,
    readSavedCut: async () => cut,
    readLoadedCut: async () => cut,
    logger,
    now: () => now,
    switchReset: (_id, read) => read
  })
  const continued: string[] = []
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal sweep deps matching the controller test context.
  const sweepDeps = {
    host: hostDeps,
    sessions,
    now: () => now,
    serialize: (_id: string, run: () => Promise<unknown>) => run(),
    publish: () => {},
    send: async (input: { envelope: { sessionId: string }; beforeRun?: () => Promise<void> }) => {
      await input.beforeRun?.()
      continued.push(input.envelope.sessionId)
      return { ok: true as const }
    },
    accountSwitch: controller
  } as unknown as UsageLimitSweepDeps
  const [attempts, restarts] = [new Map(), new Map()]
  const runSweepPass = () =>
    runUsageLimitContinueSweep({
      deps: sweepDeps,
      holds,
      cold,
      attempts,
      restarts,
      candidates: ['s1'],
      activeCut: (_id, read) => read,
      noteLimitReached:
        options.noteLimitReached === false
          ? undefined
          : (id, read) =>
              read &&
              noteChatUsageLimitReached(
                controller.limits,
                id,
                read,
                sweepDeps,
                cut.turnEndedAt - 1
              ),
      noteLimitedCut: () => {},
      continuable: () => true,
      eligible: (_id, c): c is typeof cut => c.resetsAt !== undefined,
      publishScheduled: async () => {}
    })
  return {
    cut,
    home,
    stateKey,
    controller,
    warnings,
    continued,
    settings: () => state.settings,
    applySettings,
    setLease: (next: Record<string, unknown>) => void (lease = next),
    tries: () => tries,
    now: () => now,
    advance: (ms: number) => void (now += ms),
    sweep: async () => {
      let rerun = await runSweepPass()
      while (rerun) {
        rerun = await runSweepPass()
      }
    }
  }
}

export type HostSelectionStub = Pick<
  NonNullable<ReturnType<HostAutomaticSwitchAdapterDeps['hostAccountSelection']>>,
  'accountMutationIdle' | 'markAccountSignedOut' | 'selectHostAccountIfIdle'
>

export function createHostSwitchAdapter(
  provider: 'codex' | 'claude',
  rig: ReturnType<typeof createPauseSweepRig>,
  root: string,
  hostSelection: HostSelectionStub
) {
  type HostAccountSelectionService = NonNullable<
    ReturnType<HostAutomaticSwitchAdapterDeps['hostAccountSelection']>
  >
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: chat switch tests never invoke terminal-pane methods; only persistedPaneAccounts is read at adapter construction.
  const terminalRuntime = {
    persistedPaneAccounts: {
      match: () => ({ matched: false, hasRecord: false }),
      note: () => {},
      forget: () => {}
    }
  } as unknown as HostAutomaticSwitchAdapterDeps['terminalRuntime']
  return createHostAutomaticSwitchAdapters({
    settings: rig.settings,
    isAgyHost: () => false,
    stateKey: (p, extra) => rig.stateKey(p, extra),
    cooldownKeys: (p, at) => activeCooldownKeys(rig.settings(), p, null, at),
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: HostAutomaticSwitchAdapterDeps requires a class with private members; tests only exercise the three methods checked by HostSelectionStub.
    hostAccountSelection: () => hostSelection as unknown as HostAccountSelectionService,
    usageRateLimits: () => null,
    structuredAgentLaunchEnv: () => ({}),
    launchHome: async () => rig.home,
    hostLaunchHome: async () => rig.home,
    resolveWorkspacePath: async () => root,
    requireStore: () => ({
      getSettings: rig.settings,
      updateSettings: rig.applySettings,
      flushPendingOrThrowAsync: async () => {}
    }),
    onAntigravityAccountSwitched: async () => ({}),
    terminalRuntime
  }).get(provider)!
}

export function createCodexBackupResetRateLimits(t0: number, resetAt: number) {
  const rateLimits: ProviderRateLimits = {
    provider: 'codex',
    status: 'ok',
    error: null,
    updatedAt: t0,
    session: null,
    weekly: { usedPercent: 100, resetsAt: resetAt, resetDescription: null, windowMinutes: 10_080 },
    usageMetadata: { readingAccount: { accountId: 'b', runtime: 'host', wslDistro: null } }
  }
  const observations = indexAccountUsageObservations(null, [{ accountId: 'b', rateLimits }])
  return {
    cachedUsageRevision: () => 1,
    cachedAntigravityAccounts: () => [],
    cachedAccountUsage: () => observations
  }
}
