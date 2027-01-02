import { expect, it } from 'vitest'
import Database from '../../../sqlite/sync-database'
import type { AgentMessageSource } from '#shared/agent-session/journal/agent-session-message-source'
import { migrateJournalDomainSchema } from '../database/journal-domain-schema'
import { queuedBefore } from '../queued-messages/queued-message-pause'
import { journalMailSenderKey } from '../writing/journal-writer-host-facts'
import {
  mailMatchesInputWaitPolicy,
  type JournalMailJoinPolicy
} from '../journal-automatic-submission'
import { nextJournalDomainQueueCard } from './journal-domain-submission-consume'

it('keeps a delayed steer out of a replacement turn and releases it when idle', () => {
  const db = new Database(':memory:')
  try {
    migrateJournalDomainSchema(db)
    db.prepare(
      "INSERT INTO journal_chat_state(session_id,workspace_id,epoch) VALUES('chat','workspace','epoch')"
    ).run()
    db.prepare(`INSERT INTO journal_queue_cards(session_id,epoch,message_id,revision,state,position,payload_json)
      VALUES('chat','epoch','follow-up',1,'waiting',1,?)`).run(
      JSON.stringify({
        holdReason: null,
        deliveryMode: 'steer',
        steerIntoTurnItemId: 'person',
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Follow up' }] }
      })
    )
    const next = (activeTurnItemId?: string) =>
      nextJournalDomainQueueCard(
        db,
        { sessionId: 'chat', epoch: 'epoch' },
        {
          reopenFloor: null,
          now: 0,
          automatic: true,
          steer: activeTurnItemId !== undefined,
          activeTurnItemId
        }
      )
    expect(next('person')).toMatchObject({ card: { messageId: 'follow-up' } })
    expect(next('automation')).toEqual({ kind: 'selected', card: null })
    expect(next()).toMatchObject({ card: { messageId: 'follow-up' } })
  } finally {
    db.close()
  }
})

it('asks once for Tasks whose records cannot be read, and still sends the person card behind them', () => {
  const db = new Database(':memory:')
  try {
    migrateJournalDomainSchema(db)
    db.prepare(
      "INSERT INTO journal_chat_state(session_id,workspace_id,epoch) VALUES('chat','workspace','epoch')"
    ).run()
    const insert = db.prepare(`INSERT INTO journal_queue_cards(session_id,epoch,message_id,revision,
      state,position,payload_json) VALUES('chat','epoch',?,1,'waiting',?,?)`)
    const task = (dispatchId: string): AgentMessageSource => ({
      kind: 'agent',
      senders: [],
      orchestration: { message: 'task', runId: 'run', taskId: 'task', dispatchId }
    })
    const card = (messageId: string, position: number, from?: AgentMessageSource) =>
      insert.run(
        messageId,
        position,
        JSON.stringify({ holdReason: null, deliveryMode: 'queue', body: { text: messageId, from } })
      )
    card('task-1', 1, task('d1'))
    card('task-2', 2, task('d2'))
    const next = (mail?: [string, 'unavailable'][]) =>
      nextJournalDomainQueueCard(
        db,
        { sessionId: 'chat', epoch: 'epoch' },
        { reopenFloor: null, now: 0, steer: false, automatic: true, mail }
      )
    expect(next()).toEqual({ kind: 'needs-custody', source: task('d1') })
    const unreadable: [string, 'unavailable'][] = [
      [journalMailSenderKey(task('d1')), 'unavailable']
    ]
    expect(next(unreadable)).toEqual({ kind: 'selected', card: null })
    card('person', 3)
    expect(next(unreadable)).toMatchObject({ card: { messageId: 'person' } })
  } finally {
    db.close()
  }
})

it('sends a person card past mail waiting for another agent, but not past their own waiting pick', () => {
  const db = new Database(':memory:')
  try {
    migrateJournalDomainSchema(db)
    db.prepare(
      "INSERT INTO journal_chat_state(session_id,workspace_id,epoch) VALUES('chat','workspace','epoch')"
    ).run()
    const insert = db.prepare(`INSERT INTO journal_queue_cards(session_id,epoch,message_id,revision,
      state,position,payload_json) VALUES('chat','epoch',?,1,'waiting',?,?)`)
    const mail: AgentMessageSource = {
      kind: 'agent',
      senders: [],
      orchestration: { message: 'mail-notice', mailbox: 'home', dispatchId: null, messages: [] }
    }
    const card = (
      messageId: string,
      position: number,
      { from, agent }: { from?: AgentMessageSource; agent?: string }
    ) =>
      insert.run(
        messageId,
        position,
        JSON.stringify({
          holdReason: null,
          deliveryMode: 'queue',
          targetSelection: agent && { agent },
          body: { text: messageId, from }
        })
      )
    const next = () =>
      nextJournalDomainQueueCard(
        db,
        { sessionId: 'chat', epoch: 'epoch' },
        {
          reopenFloor: null,
          now: 0,
          steer: false,
          automatic: true,
          mail: [[journalMailSenderKey(mail), 'owed']],
          picks: { owner: 'codex', owes: true }
        }
      )
    card('claude-mail', 2, { from: mail, agent: 'claude' })
    card('person', 3, {})
    card('later-mail', 4, { from: mail })
    expect(next()).toMatchObject({ card: { messageId: 'person' } })
    card('claude-person', 1, { agent: 'claude' })
    expect(next()).toMatchObject({ card: { messageId: 'later-mail' } })
  } finally {
    db.close()
  }
})

it('keeps a stored card whose orchestration kind a newer build wrote behind a released failure', () => {
  const held = (message: string) =>
    queuedBefore(
      { reason: 'failed', since: null, orchestrationRuns: true },
      JSON.parse(
        `{"state":"waiting","holdReason":null,"queuedAt":null,
          "body":{"from":{"kind":"agent","senders":[],"orchestration":{"message":"${message}"}}}}`
      )
    )
  expect(['mail-notice', 'task', 'future-kind'].map(held)).toEqual([false, false, true])
})

it('filters queued mail by worker and conversation input-wait policies', () => {
  const db = new Database(':memory:')
  const mk = (id: string, f: Omit<AgentMessageSource['senders'][number], 'party' | 'name'>) => ({
    party: { address: id, terminalHandle: null, orcaSessionId: null },
    name: id,
    ...f
  })
  const notice = (
    senders: AgentMessageSource['senders'],
    mailbox = 'home',
    itemOwner?: { botId: string; name: string }
  ): AgentMessageSource => ({
    kind: 'agent',
    senders,
    orchestration: {
      message: 'mail-notice',
      mailbox,
      dispatchId: null,
      messages: [],
      ...(itemOwner ? { itemOwner } : {})
    }
  })
  const w = mk('w1', { relation: 'worker' })
  const b = mk('b1', { relation: 'none', bot: true })
  const cw = mk('w2', { relation: 'worker', toConversation: true })
  const [workerMail, botReq, convoRun] = [notice([w]), notice([b]), notice([cw], 'run:r1')]
  const evalPolicy = (p: 'worker' | 'conversation', xs: AgentMessageSource[]) =>
    xs.map((from) => mailMatchesInputWaitPolicy(p, from))
  expect(
    evalPolicy('worker', [
      workerMail,
      botReq,
      notice([mk('t1', { relation: 'worker', teammate: true })]),
      notice([w], 'home', { botId: 'bot-1', name: 'Bot' }),
      notice([w, b]),
      convoRun
    ])
  ).toEqual([true, false, false, false, false, false])
  expect(
    evalPolicy('conversation', [
      convoRun,
      notice([mk('b2', { relation: 'none', bot: true, toConversation: true })]),
      notice([cw], 'home'),
      workerMail,
      botReq,
      notice([cw, w], 'run:r1')
    ])
  ).toEqual([true, true, false, false, false, false])
  try {
    migrateJournalDomainSchema(db)
    db.prepare(
      "INSERT INTO journal_chat_state(session_id,workspace_id,epoch) VALUES('chat','workspace','epoch')"
    ).run()
    const insert = db.prepare(`INSERT INTO journal_queue_cards(session_id,epoch,message_id,revision,
      state,position,payload_json) VALUES('chat','epoch',?,1,'waiting',?,?)`)
    const cards: [string, AgentMessageSource][] = [
      ['bot-req', botReq],
      ['owner-worker', workerMail],
      ['convo-worker', convoRun]
    ]
    for (const [i, [id, from]] of cards.entries()) {
      const row = { holdReason: null, deliveryMode: 'queue', body: { text: id, from } }
      insert.run(id, i + 1, JSON.stringify(row))
    }
    const mail: [string, 'owed'][] = cards.map(([, from]) => [journalMailSenderKey(from), 'owed'])
    const pick = (mailJoinsTurn: JournalMailJoinPolicy) =>
      nextJournalDomainQueueCard(
        db,
        { sessionId: 'chat', epoch: 'epoch' },
        { reopenFloor: null, now: 0, steer: true, automatic: true, mail, mailJoinsTurn }
      )
    expect([pick('worker'), pick('conversation'), pick(false)]).toMatchObject([
      { card: { messageId: 'owner-worker' } },
      { card: { messageId: 'convo-worker' } },
      { kind: 'selected', card: null }
    ])
  } finally {
    db.close()
  }
})
