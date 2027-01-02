import { expect, it } from 'vitest'
import {
  readClientWriteAnswer,
  rememberClientWrite
} from '../../../../src/main/runtime/rpc/methods/client-writes/client-write-answers'
import {
  createFakeRpcClient,
  rpcSuccess
} from '../../mobile-web-shell/test-support/bridge-host-test-fakes'
import { markRpcDeliveryUnknown } from '../../transport/rpc/rpc-delivery-ambiguity'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import type { UnvalidatedRpcRequestPort } from '../../transport/rpc/unvalidated-rpc-request-port'
import { createGroupWorkspace } from './group-workspace-create'

const METHOD = 'folderWorkspace.create'
const made = { folderWorkspace: { id: 'fw-group-1', name: 'Design' } }

/** The computer makes a project group's workspace, but the reply to the phone is lost. */
function loseReply() {
  const lost = markRpcDeliveryUnknown(new Error('Connection interrupted'))
  let runs = 0
  const host = { runtime: {}, pairedDeviceId: 'phone' }
  let sentId: string | undefined
  const sendRequest: UnvalidatedRpcRequestPort['sendRequest'] = async (method, params) => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: this client is the only sender, and it always sends an object.
    const { clientWriteId } = params as { clientWriteId?: string }
    if (method === 'clientWrite.answer') {
      const answer = await readClientWriteAnswer(METHOD, clientWriteId ?? '', host)
      return answer
        ? rpcSuccess('ask', answer)
        : { id: 'ask', ok: false as const, error: { code: 'unknown_write', message: 'Unknown' } }
    }
    sentId = clientWriteId
    void rememberClientWrite(METHOD, clientWriteId, host, async () => {
      runs += 1
      return made
    })
    throw lost
  }
  return {
    client: { ...createFakeRpcClient(), sendRequest },
    runs: () => runs,
    sentId: () => sentId
  }
}

it("opens the workspace the computer made when the create's reply was lost", async () => {
  const reply = loseReply()
  await expect(
    createGroupWorkspace({
      client: reply.client,
      projectGroupId: 'group-1',
      name: 'Design',
      agent: null,
      reconnectWaitMs: 0
    })
  ).resolves.toMatchObject({ worktreeId: 'folder:fw-group-1', name: 'Design' })
  expect(reply.sentId()).toBeTruthy()
  expect(reply.runs()).toBe(1)
})

it('keeps the create unconfirmed when a restarted computer no longer remembers it', async () => {
  const reply = loseReply()
  const client: RpcClient = {
    ...reply.client,
    sendRequest: async (method, params, options) => {
      if (method === 'clientWrite.answer') {
        return { id: 'ask', ok: false, error: { code: 'unknown_write', message: 'Unknown' } }
      }
      return reply.client.sendRequest(method, params, options)
    }
  }
  await expect(
    createGroupWorkspace({
      client,
      projectGroupId: 'group-1',
      name: 'Design',
      agent: null,
      reconnectWaitMs: 0
    })
  ).resolves.toMatchObject({ uncertain: true })
  expect(reply.runs()).toBe(1)
})

it('makes the workspace once when the reply arrives', async () => {
  const client = {
    ...createFakeRpcClient(),
    sendRequest: async () => rpcSuccess('create', made)
  }
  await expect(
    createGroupWorkspace({ client, projectGroupId: 'group-1', name: 'Design', agent: null })
  ).resolves.toMatchObject({ worktreeId: 'folder:fw-group-1', name: 'Design' })
})
