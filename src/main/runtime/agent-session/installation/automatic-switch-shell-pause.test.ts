import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { installClaudeProfileRouter } from '../../../claude-accounts/profiles/routing/claude-profile-installed-router'
import { ClaudeProfileRouter } from '../../../claude-accounts/profiles/routing/claude-profile-router'
import { claudeStateFile } from '../../../claude-accounts/sign-in/claude-account-folder'
import { CLAUDE_NON_SUBSCRIPTION_ENV } from '../../../claude/structured/lifecycle/claude-structured-acquisition-message'
import {
  createHostSwitchAdapter,
  createPauseSweepRig,
  type HostSelectionStub
} from '../../../native-chat/agent-session-wire/recovery/structured-agent-session-account-switch-pause.test-fixture'
import type { AutomaticSwitchStop } from '../../../providers/accounts/automatic-switch-adapter'
import type * as shellProbeLifetime from '../../../shell-environment/shell-probe-lifetime'
import {
  captureHostShellEnvironment,
  hostShellEnvironment,
  hostShellEnvironmentRevision
} from '../environment/structured-agent-shell-environment'

const T0 = 1_800_000_000_000
const pendingShellProbes = vi.hoisted(() => new Set<Promise<void>>())
vi.mock('../../../shell-environment/shell-probe-lifetime', async (original) => {
  const actual = await original<typeof shellProbeLifetime>()
  return {
    ...actual,
    spawnShellProbe: (...args: Parameters<typeof actual.spawnShellProbe>) => {
      const child = actual.spawnShellProbe(...args)
      const done = new Promise<void>((resolve) => {
        let settled = false
        const finish = () => {
          if (!settled) {
            settled = true
            // Yield past this event turn so login-shell-environment's close/capture microtasks settle.
            setImmediate(() => {
              pendingShellProbes.delete(done)
              resolve()
            })
          }
        }
        child.once('close', finish)
        child.once('error', finish)
      })
      pendingShellProbes.add(done)
      return child
    }
  }
})

async function waitForStartedShellProbes(): Promise<void> {
  while (pendingShellProbes.size > 0) {
    await Promise.all(pendingShellProbes)
  }
}

function initShellTest() {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 })
  const roots: string[] = []
  for (const name of CLAUDE_NON_SUBSCRIPTION_ENV) {
    vi.stubEnv(name, undefined)
  }
  onTestFinished(async () => {
    await waitForStartedShellProbes()
    vi.useRealTimers()
    vi.unstubAllEnvs()
    installClaudeProfileRouter(undefined)
    roots.forEach((dir) => rmSync(dir, { recursive: true, force: true }))
  })
  return (prefix: string, extraEnv = '', failTimes = 0) => {
    const root = mkdtempSync(join(tmpdir(), prefix))
    roots.push(root)
    const counterFile = join(root, 'shell-count')
    const shell = join(root, 'fake-login-shell')
    writeFileSync(
      shell,
      `#!/bin/sh
n=0; [ -f "${counterFile}" ] && n=$(cat "${counterFile}")
n=$((n + 1)); printf '%s' "$n" > "${counterFile}"
[ "$n" -le "${failTimes}" ] && exit 1
printf '\\0__ORCA_LOGIN_SHELL_ENV_START__\\0HOME=${root}\\0PATH=/usr/bin:/bin\\0SHELL_TICK=%s\\0${extraEnv}__ORCA_LOGIN_SHELL_ENV_END__\\0' "$n"
`,
      { mode: 0o755 }
    )
    vi.stubEnv('SHELL', shell)
    return { root, count: () => Number(readFileSync(counterFile, 'utf8').trim() || '0') }
  }
}

function createClaudeShellPauseRig(
  root: string,
  startAt: number,
  selectHostAccountIfIdle: HostSelectionStub['selectHostAccountIfIdle'] = async () => {
    throw new Error('select failed')
  },
  onStop?: (reason: AutomaticSwitchStop) => void
) {
  let rig!: ReturnType<typeof createPauseSweepRig>
  const router = new ClaudeProfileRouter({
    getSettings: () => rig.settings(),
    dataRoot: root,
    userHome: root,
    env: {}
  })
  installClaudeProfileRouter(router)
  const home = { variable: 'CLAUDE_CONFIG_DIR' as const, path: router.accountHome('a') }
  rig = createPauseSweepRig(
    'claude',
    (request) =>
      hostAdapter.switch({
        ...request,
        stop: (reason) => {
          onStop?.(reason)
          return request.stop?.(reason)
        }
      }),
    { root, now: startAt, home, shellEnvironmentRevision: hostShellEnvironmentRevision }
  )
  for (const id of ['a', 'b']) {
    const folder = router.accountHome(id)
    mkdirSync(folder, { recursive: true })
    writeFileSync(
      claudeStateFile(folder, root),
      JSON.stringify({ oauthAccount: { emailAddress: `${id}@example.test` } })
    )
    writeFileSync(
      join(folder, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'fixture' } })
    )
  }
  const hostAdapter = createHostSwitchAdapter('claude', rig, root, {
    accountMutationIdle: () => true,
    markAccountSignedOut: async () => {},
    selectHostAccountIfIdle
  })
  return rig
}

async function runShellSweeps(rig: ReturnType<typeof createPauseSweepRig>, count: number) {
  for (let i = 0; i < count; i += 1) {
    if (i > 0) {
      rig.advance(10_000)
      vi.setSystemTime(rig.now())
    }
    await rig.sweep()
    await waitForStartedShellProbes()
  }
}

async function warmShellRig(
  makeShell: ReturnType<typeof initShellTest>,
  prefix: string,
  extraEnv = '',
  failTimes = 0,
  onSelect?: HostSelectionStub['selectHostAccountIfIdle'],
  onStop?: (reason: AutomaticSwitchStop) => void
) {
  vi.setSystemTime(T0)
  const fake = makeShell(prefix, extraEnv, failTimes)
  await hostShellEnvironment()
  expect(fake.count()).toBe(1)
  const startAt = T0 + 15_000
  vi.setSystemTime(startAt)
  return { ...fake, rig: createClaudeShellPauseRig(fake.root, startAt, onSelect, onStop) }
}

it.runIf(process.platform !== 'win32')(
  'keeps the 60s Claude failure pause when the login shell exports a changing value, while a real recapture still ends it',
  async () => {
    const { rig, count } = await warmShellRig(initShellTest(), 'orca-switch-shell-pause-')
    await runShellSweeps(rig, 30)
    expect([rig.tries(), count()]).toEqual([5, 1])

    const revBefore = hostShellEnvironmentRevision()
    await captureHostShellEnvironment()
    expect(count()).toBe(2)
    expect(hostShellEnvironmentRevision()).toBeGreaterThan(revBefore)
    rig.advance(10_000)
    vi.setSystemTime(rig.now())
    await rig.sweep()
    expect(rig.tries()).toBe(6)
  }
)

it.runIf(process.platform !== 'win32')(
  'waits for the first login-shell capture when none has finished yet so a shell-only API key stops as external',
  async () => {
    const { root, count } = initShellTest()(
      'orca-switch-shell-cold-',
      'ANTHROPIC_API_KEY=sk-shell-only\\0'
    )
    const select = vi.fn(async () => {
      throw new Error('unexpected select')
    })
    const stops: AutomaticSwitchStop[] = []
    const rig = createClaudeShellPauseRig(root, T0, select, (reason) => void stops.push(reason))
    await rig.sweep()
    expect(stops[0]).toEqual({ external: new Set(['s1']) })
    expect(select).not.toHaveBeenCalled()
    expect(count()).toBe(1)
  }
)

it.runIf(process.platform !== 'win32')(
  'retries a failed login-shell read so a shell-only API key stops as external while repeated failures keep the 60s pause',
  async () => {
    const makeShell = initShellTest()
    const stops: AutomaticSwitchStop[] = []
    let selectCalls = 0
    const recover = await warmShellRig(
      makeShell,
      'orca-switch-shell-retry-ok-',
      'ANTHROPIC_API_KEY=sk-shell-only\\0',
      1,
      async () => {
        selectCalls += 1
        throw new Error('select failed')
      },
      (reason) => void stops.push(reason)
    )
    const revBefore = hostShellEnvironmentRevision()
    await runShellSweeps(recover.rig, 1)
    expect(hostShellEnvironmentRevision()).toBeGreaterThan(revBefore)
    expect(recover.count()).toBe(2)
    recover.rig.advance(10_000)
    vi.setSystemTime(recover.rig.now())
    await recover.rig.sweep()
    expect(recover.count()).toBe(2)
    expect(selectCalls).toBeLessThanOrEqual(1)
    expect(stops.at(-1)).toEqual({ external: new Set(['s1']) })

    const alwaysFail = await warmShellRig(makeShell, 'orca-switch-shell-retry-fail-', '', 999)
    await runShellSweeps(alwaysFail.rig, 30)
    expect(alwaysFail.rig.tries()).toBe(5)
    expect(alwaysFail.count()).toBeGreaterThan(1)
  }
)
