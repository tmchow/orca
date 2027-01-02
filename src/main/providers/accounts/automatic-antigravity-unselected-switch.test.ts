// @orca-isolated-worker -- Isolates fake app paths and AGY_HOST_SELECTION.
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { getDefaultSettings } from '#shared/orca-profiles/constants'
import {
  ANTIGRAVITY_AUTH_ACCOUNT_IDS,
  antigravityBillingAccountId,
  normalizeAntigravityHitAccountId
} from '../../antigravity/accounts/agy-usage-limit-accounts'
import { AntigravityAccountService } from '../../antigravity/accounts/native-account-service'
import type {
  AntigravityAccountStore,
  AntigravityAccountVault
} from '../../antigravity/accounts/native-account-store'
import { credential } from '../../antigravity/accounts/native-account-test-fixtures'
import { parseAntigravityNativeCredential } from '../../antigravity/credentials/native-credential-codec'
import {
  agyDirectLoginRevision,
  noteAgyDirectLoginChanged,
  resetAgyDirectLoginRevisionForTesting
} from '../../antigravity/login/agy-direct-login-revision'
import { reconcileAgyDirectLoginFromDisk } from '../../antigravity/login/agy-login-store-snapshot'
import { UNNAMED_LOGIN } from '../../antigravity/login/agy-login-key'
import { HOST_TEST_NOW as NOW } from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { switchAntigravityAfterLimit } from './automatic-antigravity-account-switch'
import {
  DESTINATION,
  RESET,
  SOURCE,
  THIRD,
  storedAccount
} from './automatic-antigravity-account-switch.test-fixture'
import {
  AGY_MODEL,
  createAgyHarness,
  root
} from './automatic-antigravity-account-switch.test-support'
import type { AutomaticAccountSwitchCut, AutomaticSwitchStop } from './automatic-switch-adapter'

async function makeUnselectedCut(
  h: Awaited<ReturnType<typeof createAgyHarness>>,
  id: string,
  accountId: string = antigravityBillingAccountId(undefined, '', true)!
): Promise<AutomaticAccountSwitchCut> {
  const cut = await h.makeCut(id, accountId, AGY_MODEL)
  return {
    ...cut,
    record: {
      ...cut.record,
      launchedAccount: {
        accountHome: cut.home,
        accountId,
        fence: cut.cut.fence,
        route: 'unknown'
      }
    },
    sourceProof: { kind: 'unknown' }
  }
}

function tokenPath() {
  return join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
}

async function runWithCustomService(
  service: AntigravityAccountService,
  cut: AutomaticAccountSwitchCut,
  paused: string[] = []
) {
  let settings = getDefaultSettings(root)
  settings.automaticAccountSwitching = true
  if (paused.length) {
    settings.pausedAccounts = { antigravity: paused }
  }
  const stops: AutomaticSwitchStop[] = []
  const result = await switchAntigravityAfterLimit(
    {
      provider: 'antigravity',
      stop: (reason) => {
        stops.push(reason)
      },
      hostId: cut.record?.location.executionHostId ?? 'local',
      cuts: [cut],
      isCurrent: () => true,
      commitAtCut: async (_, run) => run()
    },
    {
      runtime: {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test runtime only reads getSettings.
        requireStore: () => ({ getSettings: () => settings }) as never,
        getUsageRateLimits: () => null,
        onAntigravityAccountSwitched: async () => ({})
      },
      settings: () => settings,
      saveState: (patch) => {
        settings = { ...settings, ...patch }
      },
      flushState: async () => {},
      launchEnvironment: async () => ({ HOME: root }),
      now: () => NOW,
      service
    }
  )
  return { result, stops }
}

it('switches 4 concurrent unselected chats past paused B to C, skips cooldown fabrication, and caps onward hops', async () => {
  const h = await createAgyHarness()
  h.vault().selectedAccountId = null
  h.setPaused(['b'])
  const cuts = await Promise.all(['c1', 'c2', 'c3', 'c4'].map((id) => makeUnselectedCut(h, id)))

  const first = await h.runSwitch(cuts)
  expect(first).toMatchObject({ movedTo: 'c@example.invalid' })
  const handledIds = first && !('reasons' in first) ? first.handled?.map((c) => c.id) : []
  expect(handledIds).toEqual(['c1', 'c2', 'c3', 'c4'])
  expect(h.vault().selectedAccountId).toBe('c')
  expect(await h.tokenContents()).toBe(THIRD)
  expect(h.settings().accountCooldowns?.antigravity).toEqual({})
  expect(h.settings().accountFallbackCooldowns?.antigravity).toEqual({})

  const onwardCut: AutomaticAccountSwitchCut = {
    ...cuts[0],
    launchedAccountId: 'c',
    sourceProof: { kind: 'managed', accountId: 'c' },
    onward: { accountId: 'c', signedOutAt: NOW + 1_000, cause: 'quota', resetsAt: RESET }
  }
  const second = await h.runSwitch([onwardCut], NOW + 2_000)
  expect(second).toMatchObject({
    reasons: [expect.objectContaining({ reason: 'no-other-account', onwardCause: 'quota' })]
  })
  expect(h.vault().selectedAccountId).toBe('c')
  expect(await h.tokenContents()).toBe(THIRD)
})

it('reconciles a post-write crash without reversing B back to A on an unselected cut', async () => {
  const h = await createAgyHarness({
    accounts: [storedAccount('a', SOURCE), storedAccount('b', DESTINATION)]
  })
  h.vault().selectedAccountId = null
  h.vault().pendingAutomaticSelection = 'b'
  await writeFile(tokenPath(), DESTINATION, { mode: 0o600 })
  const cut = await makeUnselectedCut(h, 'post-write-crash')

  const result = await h.runSwitch([cut])
  expect(result).toBeUndefined()
  expect(h.stops).toEqual(['person_or_newer_work'])
  expect(h.vault().selectedAccountId).toBe('b')
  expect(h.vault().pendingAutomaticSelection).toBeUndefined()
  expect(await h.tokenContents()).toBe(DESTINATION)
})

it('stops quietly with source_unknown and zero probes when vault has 0 accounts on a locked keychain', async () => {
  const h = await createAgyHarness({ accounts: [] })
  const cut = await makeUnselectedCut(h, 'empty-vault')
  const vault: AntigravityAccountVault = { selectedAccountId: null, accounts: [] }
  const store: AntigravityAccountStore = {
    read: vi.fn(async () => structuredClone(vault)),
    write: vi.fn(async () => {})
  }
  const automaticSelection = vi.fn(async () => false)
  const readWithoutPrompt = vi.fn(async () => ({ credential: null }))
  const read = vi.fn(async () => null)
  const service = new AntigravityAccountService(
    store,
    { automaticSelection, readWithoutPrompt, read, write: vi.fn(async () => {}) },
    () => NOW,
    undefined,
    () => true
  )

  const { result, stops } = await runWithCustomService(service, cut)
  expect(result).toBeUndefined()
  expect(stops).toEqual(['source_unknown'])
  expect(automaticSelection).not.toHaveBeenCalled()
  expect(readWithoutPrompt).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
})

it('rejects unselected cuts with spentHost when an explicit selection exists before or during the switch', async () => {
  let reads = 0
  const h = await createAgyHarness({
    onVaultRead: async () => {
      reads += 1
      if (reads === 3) {
        h.vault().selectedAccountId = 'b'
        await writeFile(tokenPath(), DESTINATION, { mode: 0o600 })
      }
    }
  })
  h.vault().selectedAccountId = null
  const cut: AutomaticAccountSwitchCut = {
    ...(await makeUnselectedCut(h, 'spent-host-bypass')),
    spentHost: () => true
  }

  const result = await h.runSwitch([cut])
  expect(result).toBeUndefined()
  expect(h.vault().selectedAccountId).toBe('b')
  expect(await h.tokenContents()).toBe(DESTINATION)
})

it.each([
  [
    'all backups paused',
    [storedAccount('a', SOURCE), storedAccount('b', DESTINATION)],
    ['b'],
    'all-paused'
  ],
  ['single saved account', [storedAccount('a', SOURCE)], [], 'no-other-account']
] as const)(
  'reports visible skip reason when %s and selectedAccountId is null',
  async (_, accounts, paused, reason) => {
    const h = await createAgyHarness({ accounts: [...accounts] })
    h.vault().selectedAccountId = null
    if (paused.length) {
      h.setPaused([...paused])
    }
    const cut = await makeUnselectedCut(h, `skip-${reason}`)

    const result = await h.runSwitch([cut])
    expect(result).toMatchObject({ reasons: [expect.objectContaining({ reason })] })
    expect(h.vault().selectedAccountId).toBeNull()
    expect(await h.tokenContents()).toBe(SOURCE)
  }
)

const PERSONAL_FAIL_CLOSED_MODES = new Set(['explicit', 'unmatched', 'ambiguous', 'stale-direct'])
const RESTART_MODES = new Set(['prior-boot-rev0', 'prior-boot-rev1', 'legacy-bare'])
const BUSINESS_AUTH = {
  method: 'oauth-business',
  gcpProject: 'proj-1',
  gcpLocation: 'us-central1'
} as const

function failClosedCutAccountId(mode: string): string {
  if (PERSONAL_FAIL_CLOSED_MODES.has(mode)) {
    return antigravityBillingAccountId(undefined, '', true)!
  }
  switch (mode) {
    case 'oauth-business':
      return antigravityBillingAccountId(BUSINESS_AUTH, '', false)!
    case 'prior-boot-rev0':
      return antigravityBillingAccountId(undefined, '', true, 0, 'boot-prev')!
    case 'prior-boot-rev1':
      return antigravityBillingAccountId(undefined, '', true, 1, 'boot-prev')!
    case 'legacy-bare':
      return ANTIGRAVITY_AUTH_ACCOUNT_IDS.oauthPersonal
    default:
      return mode
  }
}

it.each([
  ['explicit selection already set', 'explicit'],
  ['unmatched native login', 'unmatched'],
  ['ambiguous saved accounts', 'ambiguous'],
  ['oauth-business cut', 'oauth-business'],
  ['gemini-api-key cut', ANTIGRAVITY_AUTH_ACCOUNT_IDS.geminiApiKey],
  ['agent-platform cut', ANTIGRAVITY_AUTH_ACCOUNT_IDS.agentPlatform],
  ['unnamed login cut', UNNAMED_LOGIN],
  ['stale direct-login revision', 'stale-direct'],
  ['prior-boot rev 0 cut after restart on B', 'prior-boot-rev0'],
  ['prior-boot rev 1 cut after restart on B', 'prior-boot-rev1'],
  ['legacy bare personal cut after restart on B', 'legacy-bare']
] as const)('fails closed with zero native writes for %s', async (_, mode) => {
  resetAgyDirectLoginRevisionForTesting('boot-test')
  const h = await createAgyHarness()
  h.vault().selectedAccountId = mode === 'explicit' ? 'b' : null
  if (mode === 'explicit' || RESTART_MODES.has(mode)) {
    await writeFile(tokenPath(), DESTINATION, { mode: 0o600 })
    if (RESTART_MODES.has(mode)) {
      await reconcileAgyDirectLoginFromDisk()
    }
  } else if (mode === 'unmatched') {
    await writeFile(tokenPath(), credential('z', 9), { mode: 0o600 })
  } else if (mode === 'ambiguous') {
    h.vault().accounts.push({ ...storedAccount('a', SOURCE), id: 'a-dup' })
  }
  const expectedToken = await h.tokenContents()
  const cut = await makeUnselectedCut(h, `fail-closed-${mode}`, failClosedCutAccountId(mode))
  if (mode === 'stale-direct') {
    noteAgyDirectLoginChanged()
  }

  const result = await h.runSwitch([cut])
  expect(result).toBeUndefined()
  expect(h.stops).toEqual(['source_unknown'])
  expect(h.vault().selectedAccountId).toBe(mode === 'explicit' ? 'b' : null)
  expect(await h.tokenContents()).toBe(expectedToken)
})

it.each(['pre-watcher-disk-switch', 'concurrent-revision-bump'] as const)(
  'aborts same-boot unselected switch without writes on %s',
  async (mode) => {
    let vaultReads = 0
    const h = await createAgyHarness({
      onVaultRead: () => {
        vaultReads += 1
      },
      ...(mode === 'concurrent-revision-bump'
        ? {
            automaticSelection: async () => {
              noteAgyDirectLoginChanged()
              return true
            }
          }
        : {})
    })
    h.vault().selectedAccountId = null
    await reconcileAgyDirectLoginFromDisk()
    const cut = await makeUnselectedCut(h, `same-boot-${mode}`)
    if (mode === 'pre-watcher-disk-switch') {
      await writeFile(tokenPath(), DESTINATION, { mode: 0o600 })
    }
    const expectedToken = await h.tokenContents()

    const result = await h.runSwitch([cut])
    expect(result).toBeUndefined()
    expect(h.stops).toEqual(['person_or_newer_work'])
    expect(agyDirectLoginRevision()).toBe(1)
    expect(vaultReads).toBe(2)
    expect(h.vault().selectedAccountId).toBeNull()
    expect(await h.tokenContents()).toBe(expectedToken)
  }
)

it('normalizes prior-boot and legacy direct-login IDs to current boot rev 0', () => {
  resetAgyDirectLoginRevisionForTesting('boot-2')
  const personal0 = antigravityBillingAccountId(undefined, '', true)!
  const business0 = antigravityBillingAccountId(BUSINESS_AUTH, '', false)!
  expect([personal0, business0]).toEqual([
    'auth:oauth-personal:boot:boot-2:0',
    'auth:oauth-business:boot:boot-2:0'
  ])
  expect(
    [
      antigravityBillingAccountId(undefined, '', true, 0, 'boot-1')!,
      antigravityBillingAccountId(undefined, '', true, 1, 'boot-1')!,
      ANTIGRAVITY_AUTH_ACCOUNT_IDS.oauthPersonal
    ].map((id) => normalizeAntigravityHitAccountId(id))
  ).toEqual([personal0, personal0, personal0])
  expect(
    [
      antigravityBillingAccountId(BUSINESS_AUTH, '', false, 0, 'boot-1')!,
      antigravityBillingAccountId(BUSINESS_AUTH, '', false, 1, 'boot-1')!,
      ANTIGRAVITY_AUTH_ACCOUNT_IDS.oauthBusiness
    ].map((id) => normalizeAntigravityHitAccountId(id))
  ).toEqual([business0, business0, business0])

  noteAgyDirectLoginChanged()
  expect(normalizeAntigravityHitAccountId(personal0)).toBe(personal0)
  expect(antigravityBillingAccountId(undefined, '', true)).not.toBe(personal0)
})

it('resolves a macOS in-place refreshed keychain login prompt-free and fails closed when unread', async () => {
  const h = await createAgyHarness()
  const cut = await makeUnselectedCut(h, 'macos-keychain')
  const makeKeychainService = (withVerified: boolean) => {
    const vault: AntigravityAccountVault = {
      selectedAccountId: null,
      accounts: [storedAccount('a', SOURCE), storedAccount('b', DESTINATION)],
      ...(withVerified
        ? {
            verifiedLogin: {
              fingerprint: 'fp-before-refresh',
              createdAt: '20270101000000Z',
              email: 'a@example.invalid',
              subject: 'a',
              authMethod: 'consumer',
              accountId: 'a',
              expiryRead: true
            }
          }
        : {})
    }
    const read = vi.fn(async () => parseAntigravityNativeCredential(SOURCE))
    const service = new AntigravityAccountService(
      { read: async () => structuredClone(vault), write: async () => {} },
      {
        automaticSelection: async () => true,
        readWithoutPrompt: async () => ({
          fingerprint: 'fp-after-refresh',
          createdAt: '20270101000000Z',
          stableFrom: NOW - 2_000,
          settled: true
        }),
        read,
        write: vi.fn(async () => {})
      },
      () => NOW,
      undefined,
      () => true
    )
    return { service, read }
  }

  const refreshed = makeKeychainService(true)
  const resRefreshed = await runWithCustomService(refreshed.service, cut, ['b'])
  expect(resRefreshed.result).toMatchObject({
    reasons: [expect.objectContaining({ reason: 'all-paused' })]
  })
  expect(refreshed.read).not.toHaveBeenCalled()

  const unread = makeKeychainService(false)
  const resUnread = await runWithCustomService(unread.service, cut, ['b'])
  expect(resUnread.result).toBeUndefined()
  expect(resUnread.stops).toEqual(['source_unknown'])
  expect(unread.read).not.toHaveBeenCalled()
})
