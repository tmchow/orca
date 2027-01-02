import { expect, it } from 'vitest'
import { ClaudeLiveSchedules } from '../../../../claude/child-work/claude-live-schedules'
import type { ProviderDetachedJobs } from '../../../../provider-process/provider-detached-jobs'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as SESSION
} from './structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from './structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'

const MINUTE_MS = 60_000
const IDLE_MS = 30 * MINUTE_MS

it('holds automatic stops while a job the agent left behind runs, and never a person’s close', async () => {
  let now = NOW
  let jobs: ProviderDetachedJobs = 'running'
  const rig = await createQueuedMessageTestRig({
    now: () => now,
    restartable: true,
    idleSweep: { intervalMs: 60 * 60_000, idleMs: () => IDLE_MS },
    hostDeps: { readDetachedJobs: async () => jobs }
  })
  try {
    const { sessions, lifetime } = rig.host.collaboratorsForTests()
    const running = () => sessions.get(SESSION)?.child?.phase === 'ready'
    await eventually(() => expect(running()).toBe(true))

    now += IDLE_MS + 1
    await lifetime.idleSweep.tick()
    await rig.host.releaseIdleSession(SESSION)
    expect(running()).toBe(true)

    jobs = 'none'
    now += IDLE_MS + 1
    await lifetime.idleSweep.tick()
    expect(running()).toBe(false)

    jobs = 'running'
    await rig.workingSend()
    await eventually(() => expect(running()).toBe(true))
    await rig.host.close(SESSION, 'user-close')
    expect(running()).toBe(false)
  } finally {
    await rig.dispose()
  }
})

it('releases an unviewed run under Never while keeping normal idle chats alive', async () => {
  let now = NOW
  const rig = await createQueuedMessageTestRig({
    now: () => now,
    restartable: true,
    idleSweep: { intervalMs: 60 * 60_000, idleMs: () => null },
    hostDeps: { readDetachedJobs: async () => 'none' }
  })
  try {
    const { sessions, lifetime } = rig.host.collaboratorsForTests()
    const running = () => sessions.get(SESSION)?.child?.phase === 'ready'
    await eventually(() => expect(running()).toBe(true))

    now += 24 * 60 * 60_000
    await lifetime.idleSweep.tick()
    expect(running()).toBe(true)

    await rig.host.releaseIdleSession(SESSION)
    expect(running()).toBe(false)
  } finally {
    await rig.dispose()
  }
})

it('keeps viewed chats and running detached jobs alive during release under Never', async () => {
  let jobs: ProviderDetachedJobs = 'none'
  const rig = await createQueuedMessageTestRig({
    now: () => NOW,
    restartable: true,
    idleSweep: { intervalMs: 60 * 60_000, idleMs: () => null },
    hostDeps: { readDetachedJobs: async () => jobs }
  })
  try {
    const { sessions } = rig.host.collaboratorsForTests()
    const running = () => sessions.get(SESSION)?.child?.phase === 'ready'
    await eventually(() => expect(running()).toBe(true))

    const unsubscribe = await rig.host.subscribe({
      id: 'viewer-1',
      sessionId: SESSION,
      emit: () => {}
    })
    await rig.host.releaseIdleSession(SESSION)
    expect(running()).toBe(true)

    jobs = 'running'
    unsubscribe()
    await rig.host.releaseIdleSession(SESSION)
    expect(running()).toBe(true)

    jobs = 'none'
    await rig.host.releaseIdleSession(SESSION)
    expect(running()).toBe(false)
  } finally {
    await rig.dispose()
  }
})

function observeWakeup(
  schedules: ClaudeLiveSchedules,
  id: string,
  input: Record<string, unknown>,
  tool_use_result: Record<string, unknown>
): void {
  const base = { session_id: SESSION }
  schedules.observe({
    ...base,
    type: 'assistant',
    uuid: `c-${id}`,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'ScheduleWakeup', input }]
    }
  })
  schedules.observe({
    ...base,
    type: 'user',
    uuid: `r-${id}`,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
    tool_use_result
  })
}

function pendingWakeup(): ClaudeLiveSchedules {
  const schedules = new ClaudeLiveSchedules()
  observeWakeup(
    schedules,
    'w1',
    { delaySeconds: 600, reason: 'check', prompt: '/loop' },
    { scheduledFor: NOW + 10 * MINUTE_MS }
  )
  return schedules
}

async function withScheduledRun(
  idleMs: number | null,
  schedules: ClaudeLiveSchedules,
  run: (ctx: {
    rig: QueuedMessageTestRig
    setNow: (next: number) => void
    running: () => boolean
    tick: () => Promise<void>
  }) => Promise<void>
): Promise<void> {
  let now = NOW
  const rig = await createQueuedMessageTestRig({
    now: () => now,
    restartable: true,
    idleSweep: { intervalMs: 60 * MINUTE_MS, idleMs: () => idleMs },
    hostDeps: { readDetachedJobs: async () => 'none' },
    wrapAdapter: (scripted) => ({
      ...scripted,
      awaitsSchedule: (_id, at, anyTime) =>
        anyTime ? schedules.mayStillFire(at) : schedules.dueSoon(at)
    })
  })
  try {
    const { sessions, lifetime, runtimeState } = rig.host.collaboratorsForTests()
    const running = () => sessions.get(SESSION)?.child?.phase === 'ready'
    await eventually(() => expect(running()).toBe(true))
    // Drain settleReady past wakeDelivery before waiting for the delivery loop to park.
    await rig.host.serialize(SESSION, async () => {})
    await eventually(() => expect(runtimeState.hasDeliveryWork(SESSION)).toBe(false))
    await run({
      rig,
      setNow: (next) => {
        now = next
      },
      running,
      tick: () => lifetime.idleSweep.tick()
    })
  } finally {
    await rig.dispose()
  }
}

it('defers unviewed Never release for a pending ScheduleWakeup, auto-reaps once settled, and preserves forced, finite and unlisted boundaries', async () => {
  await withScheduledRun(null, pendingWakeup(), async ({ rig, setNow, running, tick }) => {
    await rig.host.releaseIdleSession(SESSION)
    expect(running()).toBe(true)
    setNow(NOW + 5 * MINUTE_MS)
    await tick()
    expect(running()).toBe(true)
    setNow(NOW + 15 * MINUTE_MS)
    await tick()
    expect(running()).toBe(false)
  })

  const stopped = pendingWakeup()
  await withScheduledRun(null, stopped, async ({ rig, running, tick }) => {
    await rig.host.releaseIdleSession(SESSION)
    expect(running()).toBe(true)
    observeWakeup(stopped, 's1', { stop: true }, { scheduledFor: 0, stopped: true })
    await tick()
    expect(running()).toBe(false)
  })

  for (const [idleMs, schedules, anyway] of [
    [null, pendingWakeup(), true],
    [IDLE_MS, pendingWakeup(), false],
    [null, new ClaudeLiveSchedules(true), false]
  ] as const) {
    await withScheduledRun(idleMs, schedules, async ({ rig, running }) => {
      await rig.host.releaseIdleSession(SESSION, anyway)
      expect(running()).toBe(false)
    })
  }
})

it('disarms deferred Never release when a viewer subscribes and leaves before the next tick', async () => {
  for (const viewedBriefly of [false, true]) {
    await withScheduledRun(null, pendingWakeup(), async ({ rig, setNow, running, tick }) => {
      await rig.host.releaseIdleSession(SESSION)
      expect(running()).toBe(true)
      if (viewedBriefly) {
        const unsubscribe = await rig.host.subscribe({
          id: 'viewer-1',
          sessionId: SESSION,
          emit: () => {}
        })
        unsubscribe()
      }
      setNow(NOW + 15 * MINUTE_MS)
      await tick()
      expect(running()).toBe(viewedBriefly)
    })
  }
})
