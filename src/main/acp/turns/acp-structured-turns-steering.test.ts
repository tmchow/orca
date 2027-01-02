import { afterEach, expect, it, vi } from 'vitest'
import type { AgentMessageSource } from '#shared/agent-session/journal/agent-session-message-source'
import { createStructuredAgentSessionLogger } from '../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import type { StructuredAgentSessionTransitionStep } from '../../native-chat/agent-session-wire/journal-ingress/structured-agent-session-transition'
import { ANTIGRAVITY_ACP_DIALECT } from '../acp-dialects/antigravity-dialect'
import { DSH_ACP_DIALECT } from '../acp-dialects/dsh-dialect'
import type { ContentBlock } from '../generated/acp-protocol.generated'
import { AcpStructuredLane } from '../journal/acp-structured-lane'
import { AcpAgentError, AcpAuthRequiredError } from '../transport/acp-errors'
import type { AcpInputWaitPolicy, AcpSteerMode } from './acp-turn-dispatch-contract'
import { AcpStructuredTurns } from './acp-structured-turns'

type PromptReply = { stopReason: 'end_turn' | 'cancelled' }
const mailFrom = (senders: AgentMessageSource['senders']): AgentMessageSource => ({
  kind: 'agent',
  senders,
  orchestration: { message: 'mail-notice', mailbox: 'home', dispatchId: null, messages: [] }
})
const addr = (address: string) => ({ address, terminalHandle: null, orcaSessionId: null })
const WORKER_MAIL = mailFrom([{ party: addr('w1'), name: 'W1', relation: 'worker' }])
const BOT_MAIL = mailFrom([{ party: addr('b1'), name: 'B1', relation: 'none', bot: true }])
const steered = (id: string) =>
  expect.objectContaining({
    clientMessageId: id,
    answeredInTurn: expect.objectContaining({ via: 'steer' })
  })
const rejected = (id: string) => expect.objectContaining({ clientMessageId: id, state: 'rejected' })

function assistantTexts(steps: readonly StructuredAgentSessionTransitionStep[]): string[] {
  const byId = new Map<string, string>()
  for (const s of steps) {
    if (s.kind === 'item' && 'identity' in s.resolution && 'body' in s.resolution) {
      const { identity, body } = s.resolution
      if (body.kind === 'message' && body.role === 'assistant') {
        const text = body.blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
        byId.set(JSON.stringify(identity), text)
      }
    }
  }
  return [...byId.values()]
}

const antigravityLane = (
  onInputAccepted = (_id: string) => {},
  onAgentTurnEnded?: () => void,
  dialect = ANTIGRAVITY_ACP_DIALECT,
  options: { steps?: StructuredAgentSessionTransitionStep[]; requestGeneration?: string } = {}
) =>
  new AcpStructuredLane({
    sink: {
      tryAppendTransition: (t) => {
        options.steps?.push(...t.steps)
        return { accepted: true }
      }
    },
    sessionId: 'chat',
    providerSessionId: 'agy-session',
    agent: 'antigravity',
    agentName: 'Antigravity',
    generation: 'generation',
    ...(options.requestGeneration ? { requestGeneration: options.requestGeneration } : {}),
    dialect,
    logger: createStructuredAgentSessionLogger(),
    onInputAccepted,
    onAgentTurnEnded,
    onFailed: expect.unreachable
  })

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!()
  }
})

function dshHarness(
  options: { requestGeneration?: string; cancelGraceMs?: number; onCancelTimeout?: () => void } = {}
) {
  const steps: StructuredAgentSessionTransitionStep[] = []
  const lane = antigravityLane(undefined, undefined, DSH_ACP_DIALECT, { steps, ...options })
  const prompts: ReturnType<typeof Promise.withResolvers<PromptReply>>[] = []
  const sentTexts: string[] = []
  const prompt = vi.fn((blocks: ContentBlock[]) => {
    sentTexts.push(blocks[0]?.type === 'text' ? blocks[0].text : '')
    const deferred = Promise.withResolvers<PromptReply>()
    prompts.push(deferred)
    return deferred.promise
  })
  const cancel = vi.fn(async () => {})
  const settle = vi.fn()
  const noop = () => {}
  const turns = new AcpStructuredTurns({
    connection: { prompt, cancel, requestExtension: async () => ({}) },
    lane,
    dialect: DSH_ACP_DIALECT,
    withdrawRequests: noop,
    withdrawPromptRequests: noop,
    ...options,
    agentName: 'DSH',
    now: () => 10,
    settle,
    sessionLost: () => expect.unreachable()
  })
  cleanups.push(() => {
    turns.end('test over')
    lane.dispose()
    vi.useRealTimers()
  })
  const h = {
    steps,
    lane,
    sentTexts,
    prompt,
    cancel,
    settle,
    turns,
    notify(update: Record<string, unknown>) {
      lane.apply(
        lane.translator.notification('session/update', { sessionId: 'agy-session', update }, 10)
      )
      turns.syncQueueBoundary()
    },
    waitCall(toolCallId = 'wait_agent') {
      const update = { sessionUpdate: 'tool_call', toolCallId, title: 'wait_agent' }
      h.notify({ ...update, status: 'in_progress' })
    },
    chunk(text: string) {
      h.notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    },
    send(id: string, mode: AcpSteerMode, text?: string, liveTurnId?: string) {
      const extra =
        mode === 'mail'
          ? { automaticRelease: true as const, from: WORKER_MAIL }
          : { inputWaitPolicy: 'worker' as const }
      const blocks = text ? [{ type: 'text' as const, text }] : []
      turns.dispatch(
        { clientMessageId: id, requestedAt: 1, prompt: blocks, ...extra, liveTurnId },
        mode
      )
    },
    async settlePrompt(i: number, outcome: PromptReply['stopReason'] | Error) {
      if (outcome instanceof Error) {
        prompts[i]!.reject(outcome)
      } else {
        prompts[i]!.resolve({ stopReason: outcome })
      }
      await Promise.resolve()
    },
    async startWait(mailText?: string, turnText?: string, withLiveTurnId = false) {
      h.send('turn-1', 'steer', turnText)
      const turn1Id = lane.openTurnId!
      h.waitCall('wait-1')
      await vi.advanceTimersByTimeAsync(200)
      h.send('mail-1', 'mail', mailText, withLiveTurnId ? turn1Id : undefined)
      return turn1Id
    }
  }
  return h
}

it('keeps held steers off a recycling child even on a late reply and withdraws them as notDelivered', async () => {
  vi.useFakeTimers()
  const lane = antigravityLane((id) => turns.accept(id))
  const first = Promise.withResolvers<{ stopReason: 'end_turn' }>()
  const prompt = vi.fn(() => first.promise)
  const settle = vi.fn()
  const onCancelTimeout = vi.fn()
  const turns = new AcpStructuredTurns({
    connection: {
      prompt,
      cancel: () => Promise.reject(new Error('broken pipe')),
      requestExtension: async () => ({})
    },
    lane,
    withdrawRequests: () => {},
    withdrawPromptRequests: () => {},
    agentName: 'Antigravity',
    now: () => 10,
    settle,
    sessionLost: () => expect.unreachable(),
    cancelGraceMs: 4_000,
    onCancelTimeout
  })
  try {
    turns.dispatch({ clientMessageId: 'turn-1', requestedAt: 1, prompt: [] }, 'cancel')
    turns.dispatch({ clientMessageId: 'steer-1', requestedAt: 2, prompt: [] }, 'cancel')
    await vi.advanceTimersByTimeAsync(3_999)
    expect(onCancelTimeout).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(onCancelTimeout).toHaveBeenCalledTimes(1)
    // A late reply during recycle must not dispatch held steers onto the dying child.
    first.resolve({ stopReason: 'end_turn' })
    await Promise.resolve()
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(settle).not.toHaveBeenCalledWith(expect.objectContaining({ clientMessageId: 'steer-1' }))
    turns.end('closed after cancel timeout')
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({
        clientMessageId: 'steer-1',
        state: 'rejected',
        rejection: expect.objectContaining({ kind: 'notDelivered', neverReachedAgent: true })
      })
    )
  } finally {
    vi.useRealTimers()
    first.resolve({ stopReason: 'end_turn' })
    lane.dispose()
  }
})

it.each<{
  beside: string
  open?: string
  done?: string
  requestsOpen?: boolean
  agentKept?: boolean
  policy?: AcpInputWaitPolicy
  from?: AgentMessageSource
  cancelled: boolean
}>([
  { beside: 'nothing else', cancelled: true },
  { beside: 'another running call', open: 'bash', cancelled: false },
  { beside: 'a goal the cancel would pause', done: 'create_goal', cancelled: false },
  { beside: 'an open question', requestsOpen: true, cancelled: false },
  { beside: 'an agent kept from an earlier app', agentKept: true, cancelled: false },
  { beside: 'worker + worker mail', policy: 'worker', from: WORKER_MAIL, cancelled: true },
  { beside: 'worker + bot mail', policy: 'worker', from: BOT_MAIL, cancelled: false }
])('lets mail cancel a DSH input wait: $beside', async (wait) => {
  vi.useFakeTimers()
  const lane = antigravityLane(undefined, undefined, DSH_ACP_DIALECT)
  const cancel = vi.fn(async () => {})
  const turns = new AcpStructuredTurns({
    connection: {
      prompt: () => new Promise(() => {}),
      cancel,
      requestExtension: async () => ({})
    },
    lane,
    dialect: DSH_ACP_DIALECT,
    withdrawRequests: () => {},
    withdrawPromptRequests: () => {},
    requestsOpen: () => wait.requestsOpen === true,
    agentKept: wait.agentKept,
    agentName: 'DSH',
    now: () => 10,
    settle: () => {},
    sessionLost: () => expect.unreachable()
  })
  const call = (title: string, status: string) => {
    const update = { sessionUpdate: 'tool_call', toolCallId: title, title, status }
    lane.apply(
      lane.translator.notification('session/update', { sessionId: 'agy-session', update }, 10)
    )
    turns.syncQueueBoundary()
  }
  try {
    turns.dispatch(
      {
        clientMessageId: 'turn-1',
        requestedAt: 1,
        prompt: [],
        inputWaitPolicy: wait.policy ?? true
      },
      'steer'
    )
    if (wait.done) {
      call(wait.done, 'completed')
    }
    call('wait_agent', 'in_progress')
    if (wait.open) {
      call(wait.open, 'in_progress')
    }
    turns.dispatch(
      {
        clientMessageId: 'mail-1',
        requestedAt: 2,
        prompt: [],
        automaticRelease: true,
        from: wait.from ?? WORKER_MAIL
      },
      'mail'
    )
    expect(cancel).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(cancel).toHaveBeenCalledTimes(wait.cancelled ? 1 : 0)
  } finally {
    turns.end('test over')
    lane.dispose()
    vi.useRealTimers()
  }
})

it.each(['unnumbered', 'numbered'] as const)(
  'resumes watched DSH turns across repeated waits (%s text)',
  async (stream) => {
    vi.useFakeTimers()
    const h = dshHarness(stream === 'numbered' ? { requestGeneration: 'relay-1' } : {})
    h.send('turn-1', 'steer')
    const turn1Id = h.lane.openTurnId
    // Pre-settle mail must promote to resume (never cancel) via delayed-settle advance().
    h.waitCall('wait-1')
    h.send('mail-1', 'mail', 'Worker 1 done')
    await vi.advanceTimersByTimeAsync(200)
    expect(h.cancel).toHaveBeenCalledTimes(1)
    h.chunk('Waiting...')
    await h.settlePrompt(0, 'cancelled')
    const { tools } = h.lane.translator.ownership
    expect([h.lane.openTurnId, tools.runningIds('prompt:turn-1'), tools.ended('wait-1')]).toEqual([
      turn1Id,
      [],
      true
    ])
    expect(JSON.stringify(h.steps)).toContain('"endedAs":"interrupted"')
    h.notify({ sessionUpdate: 'usage_update', used: 50, size: 1000 })
    expect(h.settle).not.toHaveBeenCalledWith(
      expect.objectContaining({ clientMessageId: 'mail-1' })
    )
    h.chunk('Got worker 1.')
    expect(h.settle).toHaveBeenCalledWith(steered('mail-1'))
    h.waitCall('wait-2')
    await vi.advanceTimersByTimeAsync(200)
    h.send('mail-2', 'mail', 'Worker 2 done')
    expect(h.cancel).toHaveBeenCalledTimes(2)
    await h.settlePrompt(1, 'cancelled')
    expect(h.lane.openTurnId).toBe(turn1Id)
    h.chunk('All done.')
    await h.settlePrompt(2, 'end_turn')
    expect(h.lane.openTurnId).toBeNull()
    expect(h.settle).toHaveBeenCalledWith(steered('mail-2'))
    expect(assistantTexts(h.steps)).toEqual(['Waiting...', 'Got worker 1.', 'All done.'])
  }
)

it('cancels a running turn on submit(..., "wait") for a non-steering child', async () => {
  const h = dshHarness()
  h.send('turn-1', 'steer', 'Turn 1')
  h.send('cmd-1', 'wait', '/review')
  expect(h.cancel).toHaveBeenCalledTimes(1)
  await h.settlePrompt(0, 'cancelled')
  expect(h.sentTexts).toEqual(['Turn 1', '/review'])
})

it('demotes unstarted resume to mail on Send-Now and resumes Turn 2 wait_agent', async () => {
  vi.useFakeTimers()
  const h = dshHarness()
  await h.startWait('Worker done', 'Turn 1')
  h.send('send-now', 'cancel', 'Send now')
  await h.settlePrompt(0, 'cancelled')
  const turn2Id = h.lane.openTurnId
  expect(turn2Id).toContain('send-now')
  expect(h.sentTexts).toEqual(['Turn 1', 'Send now'])
  h.waitCall('wait-2')
  await vi.advanceTimersByTimeAsync(200)
  expect(h.cancel).toHaveBeenCalledTimes(2)
  await h.settlePrompt(1, 'cancelled')
  expect(h.lane.openTurnId).toBe(turn2Id)
  expect(h.sentTexts).toEqual(['Turn 1', 'Send now', 'Worker done'])
  await h.settlePrompt(2, 'end_turn')
  expect(h.settle).toHaveBeenCalledWith(steered('mail-1'))
})

it.each(['permission', 'preparing', 'stop', 'recycling'] as const)(
  'refuses in-turn resume when blocked by %s',
  async (guard) => {
    vi.useFakeTimers()
    const h = dshHarness({ cancelGraceMs: 1_000, onCancelTimeout: () => {} })
    const turn1Id = await h.startWait()
    if (guard === 'permission') {
      h.turns.interruptForPermissionTransition()
    } else if (guard === 'preparing') {
      cleanups.push(h.turns.holdSteer())
    } else if (guard === 'stop') {
      h.turns.stop(20)
    } else {
      await vi.advanceTimersByTimeAsync(1_000)
    }
    await h.settlePrompt(0, 'cancelled')
    expect(h.lane.openTurnId).not.toBe(turn1Id)
    expect(h.settle).not.toHaveBeenCalledWith(steered('mail-1'))
    if (guard !== 'permission') {
      expect(h.prompt).toHaveBeenCalledTimes(1)
    }
  }
)

it.each(['agent-error', 'rpc-error', 'after-output', 'natural-end', 'end-auth'] as const)(
  'settles joined input-wait continuation on %s',
  async (scenario) => {
    vi.useFakeTimers()
    const h = dshHarness()
    await h.startWait(undefined, undefined, scenario === 'natural-end')
    if (scenario === 'natural-end') {
      await h.settlePrompt(0, 'end_turn')
      expect(h.lane.openTurnId).toContain('mail-1')
      return
    }
    await h.settlePrompt(0, 'cancelled')
    if (scenario === 'agent-error' || scenario === 'end-auth') {
      if (scenario === 'agent-error') {
        await h.settlePrompt(1, new AcpAgentError(-32603, 'bad'))
      } else {
        h.turns.end('auth expired', new AcpAuthRequiredError('sign in'))
      }
      expect(h.settle).toHaveBeenCalledWith(rejected('mail-1'))
    } else if (scenario === 'rpc-error') {
      await h.settlePrompt(1, new Error('glitch'))
      const expected = { clientMessageId: 'mail-1', state: 'unknown', reason: 'glitch' }
      expect(h.settle).toHaveBeenCalledWith(expected)
      expect(h.turns.heldSends.has('mail-1')).toBe(false)
    } else {
      h.chunk('Started.')
      await h.settlePrompt(1, new Error('crash'))
      expect(h.settle).toHaveBeenCalledWith(steered('mail-1'))
      expect(h.settle).not.toHaveBeenCalledWith(
        expect.objectContaining({ clientMessageId: 'mail-1', state: 'unknown' })
      )
    }
  }
)
