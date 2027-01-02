import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AcpDialect } from '../acp-dialects/acp-dialect'
import { CURSOR_LAUNCH_SPEC } from '../../cursor/cursor-acp-launch-spec'
import { DSH_LAUNCH_SPEC } from '../../dsh/dsh-acp-launch-spec'
import {
  createQueuedMessageTestRig,
  QUEUED_RIG_CALLER
} from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import {
  eventually,
  type RigSendOptions
} from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { createStructuredAgentSessionLogger } from '../../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { AcpStructuredLane } from '../journal/acp-structured-lane'
import { AcpStructuredOptions } from '../options/acp-structured-options'
import { AcpStructuredTurns } from '../turns/acp-structured-turns'
import { carryOnKeptAcpAgent } from './start/acp-kept-turn'
import type { StructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-host'
import {
  HOST_TEST_SESSION,
  hostTestOperationId
} from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { StructuredAgentSessionAdapterRouter } from '../../native-chat/agent-session-wire/providers/structured-agent-session-adapter-router'
import { StructuredAgentRegistry } from '../../native-chat/agent-session-wire/providers/structured-agent-registry'
import type { AgentMessageSource } from '#shared/agent-session/journal/agent-session-message-source'
import { agentJournalSubmissionKey } from '#shared/agent-session/journal/agent-session-journal-item-key'
import { acpLaunchSpecFor } from '../../agent-acp/acp-launch-registry'
import { FakeAcpChild } from '../process/testing/acp-scripted-connection.test-fixture'
import { AcpScriptedAgent } from '../process/testing/acp-scripted-agent.test-support'
import { acpStructuredAgentDefinition } from './acp-structured-agent-definitions'
import { AcpStructuredSessionAdapter } from './acp-structured-session-adapter'

const MAIL: AgentMessageSource = {
  kind: 'agent',
  senders: [],
  orchestration: { message: 'mail-notice', mailbox: 'term_sender', dispatchId: null, messages: [] }
}
const party = (id: string) => ({ address: id, terminalHandle: null, orcaSessionId: null })
const mailFrom = (
  senders: AgentMessageSource['senders'],
  mailbox = 'home'
): AgentMessageSource => ({
  kind: 'agent',
  senders,
  orchestration: { message: 'mail-notice', mailbox, dispatchId: null, messages: [] }
})
const WORKER_MAIL = mailFrom([{ party: party('w1'), name: 'W1', relation: 'worker' }])
const CONVO_MAIL = mailFrom(
  [{ party: party('w2'), name: 'W2', relation: 'worker', toConversation: true }],
  'run:r1'
)
const BOT_MAIL = mailFrom([{ party: party('b1'), name: 'B1', relation: 'none', bot: true }])
const EXTENSION = '_session/steering'
const PROMPT = 'session/prompt'
const CANCEL = 'session/cancel'
const SESSION = 'native-session'
const MAIL_TEXT = 'Follow the coordinator instructions.'
const STEERING = { steering: { supported: true } }
const CHATS = {
  omp: { spec: acpLaunchSpecFor('omp')!, home: 'PI_CODING_AGENT_DIR' },
  cursor: { spec: CURSOR_LAUNCH_SPEC, home: 'CURSOR_CONFIG_DIR' },
  dsh: { spec: DSH_LAUNCH_SPEC, home: 'DSH_HOME' }
} as const
const disposals: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposals.splice(0)) {
    await dispose()
  }
})

async function openChat(
  meta: unknown,
  provider: keyof typeof CHATS = 'omp',
  options: {
    dialect?: AcpDialect
    stopGraceMs?: number
    onClose?: (child: FakeAcpChild) => Promise<boolean>
    firstSend?: RigSendOptions
  } = {}
) {
  const spec = {
    ...CHATS[provider].spec,
    ...(options.dialect ? { dialect: options.dialect } : {}),
    resumePreference: 'resume' as const
  }
  const agentsList: AcpScriptedAgent[] = []
  const makeAgent = () => {
    const next = new AcpScriptedAgent()
    next.on('initialize', (request) =>
      next.reply(request, {
        protocolVersion: 1,
        ...(provider === 'omp'
          ? { agentInfo: { name: 'omp', title: 'omp', version: '19.1.0' } }
          : {}),
        agentCapabilities: { sessionCapabilities: { resume: {} } },
        ...(meta === undefined ? {} : { _meta: meta })
      })
    )
    const models = { currentModelId: 'm', availableModels: [{ modelId: 'm', name: 'M' }] }
    next.on('session/new', (r) => next.reply(r, { sessionId: SESSION, models }))
    next.on('session/resume', (r) => next.reply(r, { sessionId: SESSION, models }))
    agentsList.push(next)
    return next
  }
  const agent = makeAgent()
  const resume = (id?: string) =>
    id ? { sessionId: id, key: id, mayBeUnsaved: async () => false, lossKeys: [] } : null
  const launch = async (input?: {
    identity?: { providerHandle?: { nativeId: string } | null }
  }) => ({
    spec,
    command: spec.command,
    prefixArgs: [],
    args: [],
    cwd: tmpdir(),
    env: {},
    envToDelete: [],
    fullAccess: false,
    resume: resume(input?.identity?.providerHandle?.nativeId)
  })
  let host: StructuredAgentSessionHost | undefined
  let connectCount = 0
  const adapter = new AcpStructuredSessionAdapter({
    spec,
    resolveLaunch: launch,
    readLaunch: () => launch(),
    dataDirectory: tmpdir(),
    readProcessStartTime: async () => 1,
    stopGraceMs: options.stopGraceMs ?? 4_000,
    connect: (input, connectOptions) => {
      const child = new FakeAcpChild(
        input,
        connectOptions,
        connectCount++ === 0 ? agent : makeAgent()
      )
      if (options.onClose) {
        child.proveClose = () => options.onClose!(child)
      }
      return child
    },
    onDispatchSettledLate: (settlement) => host?.mutations.settleLateDispatch(settlement),
    onEvent: (event) => host?.handleAdapterEvent(event)
  })
  const agents = new StructuredAgentRegistry([
    { definition: acpStructuredAgentDefinition(spec), adapter }
  ])
  const router = new StructuredAgentSessionAdapterRouter(agents, () => adapter.closeAll())
  const rig = await createQueuedMessageTestRig({
    attach: {
      provider,
      agent: provider,
      providerHandle: undefined,
      accountHome: {
        variable: CHATS[provider].home,
        path: join(tmpdir(), 'agent-account')
      }
    },
    hostDeps: { agents, adapter: router }
  })
  host = rig.host
  disposals.push(async () => {
    await router.closeAll()
    await rig.dispose()
    agentsList.forEach((scripted) => scripted.close())
  })
  const request = async (method: string, index = 0, target = agent, timeout?: number) => {
    const frames = () => target.frames.filter((frame) => frame.method === method)
    await vi.waitFor(
      () => expect(frames(), JSON.stringify(target.frames)).toHaveLength(index + 1),
      timeout ? { timeout } : undefined
    )
    return frames()[index]!
  }
  const send = rig.send(
    'Keep working.',
    undefined,
    options.firstSend ?? { typedBy: { by: 'host' } }
  )
  expect(await send.result).toMatchObject({ ok: true })
  const first = await request(PROMPT)
  await eventually(async () => {
    expect(await rig.submission(send.id)).toMatchObject({ dispatchState: 'accepted' })
  })
  const finish = async (
    stopReason: 'end_turn' | 'cancelled' = 'end_turn',
    usage?: {
      inputTokens: number
      outputTokens: number
      totalTokens: number
      cachedReadTokens?: number
    }
  ) => {
    agent.reply(first, { stopReason, ...(usage ? { usage } : {}) })
    await eventually(async () => {
      const history = await rig.host.history({ sessionId: HOST_TEST_SESSION, direction: 'tail' })
      expect(history).toMatchObject({
        ok: true,
        page: {
          items: expect.arrayContaining([
            expect.objectContaining({
              body: expect.objectContaining({
                kind: 'turn',
                userItemId: agentJournalSubmissionKey(send.id),
                state: stopReason === 'end_turn' ? 'completed' : 'interrupted'
              })
            })
          ])
        }
      })
    })
  }
  const mail = async (from: AgentMessageSource = MAIL, text: string = MAIL_TEXT) => {
    const result = await rig.send(text, 'queue-if-active', { internal: true, from }).result
    if (!result.ok || !('queued' in result.value)) {
      throw new Error(`Expected a mail card: ${JSON.stringify(result)}`)
    }
    return result.value.queued.messageId
  }
  const submissions = async (draft: string) => {
    await rig.host.history({ sessionId: HOST_TEST_SESSION, direction: 'tail' })
    const journal = rig.host.collaboratorsForTests().sessions.get(HOST_TEST_SESSION)!.journal
    return (await journal.reads.input({ kind: 'linked-to', messageId: draft })).submissions
  }
  // The chat's turn rows, oldest first, once `count` have ended. A read racing a write is refused, so each one retries.
  const endedTurns = (count: number) =>
    vi.waitFor(async () => {
      const history = await rig.host.history({ sessionId: HOST_TEST_SESSION, direction: 'tail' })
      const turns = (history.ok ? history.page.items : []).flatMap((item) =>
        item.body.kind === 'turn' ? [item.body] : []
      )
      expect(turns.filter((turn) => turn.state !== 'running')).toHaveLength(count)
      return turns
    }, 10_000)
  const methods = () =>
    agent.frames
      .map(({ method }) => method)
      .filter((method) => method === PROMPT || method === CANCEL || method === EXTENSION)
  return {
    rig,
    agent,
    agentsList,
    adapter,
    request,
    finish,
    mail,
    submissions,
    methods,
    send,
    first,
    endedTurns
  }
}

describe('ACP orchestration mail steering', () => {
  it('settles an injected card once and places its original message in the running turn', async () => {
    const chat = await openChat(STEERING)
    const draft = await chat.mail()
    const steer = await chat.request(EXTENSION)
    expect(steer.params).toEqual({
      sessionId: SESSION,
      prompt: [{ type: 'text', text: MAIL_TEXT }]
    })
    chat.agent.reply(steer, { outcome: 'injected', queue: 'steering' })
    await eventually(async () => {
      expect(await chat.submissions(draft)).toMatchObject([
        { dispatchState: 'accepted', answeredInTurn: { via: 'steer' } }
      ])
    })
    const [delivery] = await chat.submissions(draft)
    const history = await chat.rig.host.history({ sessionId: HOST_TEST_SESSION, direction: 'tail' })
    expect(history).toMatchObject({
      ok: true,
      page: {
        items: expect.arrayContaining([
          expect.objectContaining({
            itemId: agentJournalSubmissionKey(delivery.clientMessageId),
            body: expect.objectContaining({ blocks: [{ type: 'text', text: MAIL_TEXT }] })
          }),
          expect.objectContaining({
            itemId: delivery.answeredInTurn!.turnItemId,
            body: expect.objectContaining({ kind: 'turn', state: 'running' })
          })
        ])
      }
    })
    await chat.finish()
    expect(chat.methods()).toEqual([PROMPT, EXTENSION])
    expect(await chat.submissions(draft)).toHaveLength(1)
  })

  it.each(['failed', 'malformed', 'rpc-error'] as const)(
    'waits for the original turn before prompting once on %s',
    async (failure) => {
      const chat = await openChat(STEERING)
      const draft = await chat.mail()
      const steer = await chat.request(EXTENSION)
      if (failure === 'failed') {
        chat.agent.reply(steer, { outcome: 'failed', reason: 'not admitted' })
      } else if (failure === 'malformed') {
        chat.agent.reply(steer, { outcome: 'unexpected' })
      } else {
        chat.agent.fail(steer, -32601, 'Method not found')
      }
      await chat.submissions(draft)
      expect(chat.methods()).toEqual([PROMPT, EXTENSION])
      await chat.finish()
      const next = await chat.request(PROMPT, 1)
      expect(next.params).toEqual({
        sessionId: SESSION,
        prompt: [{ type: 'text', text: MAIL_TEXT }]
      })
      chat.agent.reply(next, { stopReason: 'end_turn' })
      await eventually(async () => {
        expect(await chat.submissions(draft)).toMatchObject([{ dispatchState: 'accepted' }])
      })
      expect(chat.methods()).toEqual([PROMPT, EXTENSION, PROMPT])
    }
  )

  it('hands queued work to DSH during its own rounds, once it asks nothing', async () => {
    const chat = await openChat(undefined, 'dsh')
    const { agent, rig } = chat
    const prompt = (text: string) => ({ sessionId: SESSION, prompt: [{ type: 'text', text }] })
    const startRound = (round: number) =>
      agent.notify('session/update', {
        sessionId: SESSION,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: `round-${round}`,
          content: { type: 'text', text: `Round ${round}` }
        }
      })
    const working = () =>
      vi.waitFor(() => expect(chat.adapter.queueBoundaryState(HOST_TEST_SESSION)).toBe('drain'))
    await chat.finish()
    startRound(1)
    await working()
    const question = agent.request(7, 'session/request_permission', {
      sessionId: SESSION,
      toolCall: { toolCallId: 'call-1', title: 'Run a command' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }]
    })
    const asked = await vi.waitFor(async () => {
      const page = await rig.host.history({ sessionId: HOST_TEST_SESSION, direction: 'tail' })
      const item = (page.ok ? page.page.items : []).find(({ body }) => body.kind === 'approval')
      expect(item).toBeDefined()
      return item!
    })
    expect(await rig.send('Also check this.', 'queue-if-active').result).toMatchObject({ ok: true })
    await rig.host.flushStreamedEvents(HOST_TEST_SESSION)
    expect(chat.methods()).toEqual([PROMPT])
    const answer = { itemId: asked.itemId, expectedRevision: asked.revision, optionId: 'yes' }
    const method = 'agentSession.respondTo:approval'
    await rig.host.mutations.respondToPrompt(QUEUED_RIG_CALLER, {
      envelope: rig.envelope(answer, method, hostTestOperationId()),
      kind: 'approval',
      ...answer
    })
    await question

    const next = await chat.request(PROMPT, 1)
    expect(next.params).toEqual(prompt('Also check this.'))
    agent.reply(next, { stopReason: 'end_turn' })
    await chat.endedTurns(3)
    startRound(2)
    await working()
    await chat.mail()
    expect((await chat.request(PROMPT, 2)).params).toEqual(prompt(MAIL_TEXT))
    expect(chat.methods()).toEqual([PROMPT, PROMPT, PROMPT])
  })

  const waitAndResume = async (chat: Awaited<ReturnType<typeof openChat>>, callId: string) => {
    const call = (sessionUpdate: string, rest: object) =>
      chat.agent.notify('session/update', {
        sessionId: SESSION,
        update: { sessionUpdate, toolCallId: callId, ...rest }
      })
    call('tool_call', { title: 'wait_agent', status: 'in_progress', rawInput: {} })
    await chat.request(CANCEL)
    call('tool_call_update', { status: 'failed', content: [] })
    chat.agent.reply(chat.first, { stopReason: 'cancelled' })
    return chat.request(PROMPT, 1)
  }

  it.each([
    { label: 'unwatched', heldText: 'Also check this.', okFrom: MAIL, okText: MAIL_TEXT },
    {
      label: 'connector takes only conversation mail',
      firstSend: { internal: true as const, origin: 'connector' as const },
      heldFrom: WORKER_MAIL,
      heldText: 'Private owner report.',
      okFrom: CONVO_MAIL,
      okText: 'Thread worker report.'
    },
    {
      label: 'watched non-connector takes only worker mail',
      firstSend: { internal: true as const },
      heldFrom: BOT_MAIL,
      heldText: 'Unrelated bot question.',
      okFrom: WORKER_MAIL,
      okText: 'Owned worker report.'
    }
  ])('resumes DSH input-wait turn in place: $label', async (c) => {
    const chat = await openChat(undefined, 'dsh', c.firstSend ? { firstSend: c.firstSend } : {})
    let heldDraft: string | null = null
    if (c.heldFrom) {
      heldDraft = await chat.mail(c.heldFrom, c.heldText)
    } else {
      expect(await chat.rig.send(c.heldText, 'queue-if-active').result).toMatchObject({ ok: true })
    }
    const okDraft = await chat.mail(c.okFrom, c.okText)
    const resumed = await waitAndResume(chat, 'wait')
    expect(resumed.params).toEqual({
      sessionId: SESSION,
      prompt: [{ type: 'text', text: c.okText }]
    })
    if (heldDraft) {
      expect(await chat.submissions(heldDraft)).toEqual([])
    }
    chat.agent.notify('session/update', {
      sessionId: SESSION,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Handled.' } }
    })
    await eventually(async () => {
      expect(await chat.submissions(okDraft)).toMatchObject([
        { dispatchState: 'accepted', answeredInTurn: { via: 'steer' } }
      ])
    })
    expect(chat.methods()).toEqual([PROMPT, CANCEL, PROMPT])
    chat.agent.reply(resumed, { stopReason: 'end_turn' })
    expect((await chat.request(PROMPT, 2)).params).toEqual({
      sessionId: SESSION,
      prompt: [{ type: 'text', text: c.heldText }]
    })
    expect((await chat.endedTurns(1))[0]).toMatchObject({
      userItemId: agentJournalSubmissionKey(chat.send.id),
      state: 'completed'
    })
  })

  it('settles skipped unanswered sends as unknown on kept DSH relay reattach', async () => {
    const chat = await openChat(undefined, 'dsh', { firstSend: { internal: true } })
    const draft = await chat.mail(WORKER_MAIL, 'Worker report before restart.')
    await waitAndResume(chat, 'wait-reattach')
    const [pendingMail] = await chat.submissions(draft)
    expect(pendingMail).toMatchObject({ dispatchState: 'pending' })
    const history = await chat.rig.host.history({ sessionId: HOST_TEST_SESSION, direction: 'tail' })
    const turnItem = (history.ok ? history.page.items : []).find((i) => i.body.kind === 'turn')
    const turnId = turnItem?.body.kind === 'turn' ? turnItem.body.turnId : null
    expect(turnId).not.toBeNull()

    const noop = () => {}
    const neverPrompt = () => new Promise<{ stopReason: 'end_turn' }>(() => {})
    const { agent, dialect } = DSH_LAUNCH_SPEC
    const lane = new AcpStructuredLane({
      sink: { tryAppendTransition: () => ({ accepted: true }) },
      sessionId: HOST_TEST_SESSION,
      providerSessionId: SESSION,
      agent,
      agentName: agent,
      generation: 'reattach-gen',
      dialect,
      logger: createStructuredAgentSessionLogger(),
      onInputAccepted: noop,
      onFailed: noop
    })
    const connection = {
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      prompt: neverPrompt,
      cancel: async () => {},
      requestExtension: async () => ({}),
      kept: {
        agentExited: false,
        owesPrompt: false,
        replayKey: 'r1',
        promptReplayedWhole: true,
        earlierPrompt: neverPrompt,
        earlierPrompts: () => [{ whole: true, answered: neverPrompt }],
        openWork: () => [],
        releaseOutput: noop
      }
    }
    const turns = new AcpStructuredTurns({
      connection,
      lane,
      agentName: agent,
      dialect,
      agentKept: true,
      now: () => 10,
      withdrawRequests: noop,
      withdrawPromptRequests: noop,
      settle: noop,
      sessionLost: noop
    })
    try {
      const child = {
        sessionId: HOST_TEST_SESSION,
        spec: DSH_LAUNCH_SPEC,
        permission: 'own' as const,
        connection,
        lane,
        turns,
        options: new AcpStructuredOptions(dialect),
        closeRequested: false,
        failureClose: null,
        journalClosed: null,
        ended: false
      }
      await carryOnKeptAcpAgent(
        {},
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: carryOnKeptAcpAgent reads only these child fields.
        child as unknown as Parameters<typeof carryOnKeptAcpAgent>[1],
        {
          spec: DSH_LAUNCH_SPEC,
          keptWork: async () => ({
            turnId,
            unansweredSendId: chat.send.id,
            unansweredSendIds: [chat.send.id, pendingMail!.clientMessageId]
          }),
          onDispatchSettledLate: (s) => void chat.rig.host.mutations.settleLateDispatch(s)
        },
        new AbortController().signal
      )
      expect([...turns.heldSends]).toEqual([chat.send.id])
    } finally {
      turns.end('test cleanup')
      lane.dispose()
    }
    await eventually(async () =>
      expect(await chat.submissions(draft)).toMatchObject([
        {
          clientMessageId: pendingMail!.clientMessageId,
          dispatchState: 'unknown',
          reason: 'Orca restarted before delivery could be confirmed'
        }
      ])
    )
  })

  it('cancels a working DSH turn for mail a person sends now', async () => {
    const chat = await openChat(undefined, 'dsh')
    const draft = await chat.mail()
    chat.agent.notify('session/update', {
      sessionId: SESSION,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'bash',
        title: 'bash',
        status: 'in_progress',
        rawInput: {}
      }
    })
    expect(await chat.rig.sendNow(draft)).toMatchObject({ ok: true })
    await chat.request(CANCEL)
    expect(chat.methods()).toEqual([PROMPT, CANCEL])
  })
})
