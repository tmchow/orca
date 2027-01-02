import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  DEFAULT_LOCAL_ORCA_PROFILE_ID,
  getOrcaProfileBrowserSessionPartition
} from '#shared/orca-profiles/orca-profiles'
import type * as BrowserSessionMetaStore from './browser-session-meta-store'
import { BROWSER_SESSION_META_FILE_NAME } from './browser-session-meta-store'
import { ensureManagedBrowserProfile } from './browser-managed-session-profiles'
import { browserSessionRegistry } from './browser-session-registry'

const snapshotReadHooks = vi.hoisted((): { onSnapshotRead: (() => Promise<void>) | null } => ({
  onSnapshotRead: null
}))

vi.mock('./browser-session-meta-store', async (importOriginal) => {
  const actual = await importOriginal<typeof BrowserSessionMetaStore>()
  return {
    ...actual,
    readBrowserSessionSnapshot: async (
      ...args: Parameters<typeof actual.readBrowserSessionSnapshot>
    ) => {
      const snapshot = await actual.readBrowserSessionSnapshot(...args)
      await snapshotReadHooks.onSnapshotRead?.()
      return snapshot
    }
  }
})

vi.mock('electron', () => ({ session: { fromPartition: () => ({}) } }))
vi.mock('../partition-policies/browser-session-partition-policies', () => ({
  installBrowserSessionPartitionPolicies: async () => {}
}))
vi.mock('../../extensions/profile-sessions/browser-extension-session-loader', () => ({}))
vi.mock('../../cookies/session-restore/browser-session-cookie-restore', () => ({
  trackBrowserSessionCookies: () => {}
}))
vi.mock('../../cookies/session-restore/browser-session-cookie-clear', () => ({
  clearBrowserProfileCookieJar: async () => {}
}))
vi.mock('./browser-profile-owned-stores', () => ({
  forgetBrowserProfileOwnedStores: () => true
}))
vi.mock('./browser-session-profile-retirement', () => ({
  fenceDeletedBrowserSessionProfileSync: () => true,
  retireDeletedBrowserSessionProfile: async () => {}
}))
vi.mock('../proxy/browser-session-proxy', () => ({}))
vi.mock('../../../network/proxy-settings', () => ({}))
vi.mock('../requests/browser-session-request-gate', () => ({}))

it('merges a new profile with recovered metadata and preserves concurrent additions', async () => {
  const profileDirectory = mkdtempSync(join(tmpdir(), 'orca-profile-recovery-'))
  const path = join(profileDirectory, BROWSER_SESSION_META_FILE_NAME)
  const orcaProfileId = DEFAULT_LOCAL_ORCA_PROFILE_ID
  const profile = (id: string) => ({
    id,
    partition: getOrcaProfileBrowserSessionPartition(orcaProfileId, id),
    label: 'Existing',
    scope: 'isolated',
    source: null
  })
  const owner = { kind: 'worktree', id: 'workspace' } as const
  const first = { ...profile('11111111-1111-1111-1111-111111111111'), owner }
  const second = profile('22222222-2222-2222-2222-222222222222')
  try {
    mkdirSync(path)
    browserSessionRegistry.configureForOrcaProfile({ orcaProfileId, profileDirectory })
    expect(await browserSessionRegistry.initializeBrowserSessionsFromPersistedState()).toBe(false)
    rmSync(path, { recursive: true })
    writeFileSync(path, JSON.stringify({ profiles: [first] }))
    expect(await ensureManagedBrowserProfile(owner, 'Recovered')).toEqual(first)
    expect(JSON.parse(readFileSync(path, 'utf8')).profiles).toEqual([first])
    const creating = browserSessionRegistry.createProfile('isolated', 'New')
    writeFileSync(path, JSON.stringify({ profiles: [first, second] }))
    const created = await creating
    expect(browserSessionRegistry.getProfile(first.id)).toEqual(first)
    expect(browserSessionRegistry.isPartitionDeferred(first.partition)).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8')).profiles).toEqual([first, second, created])
  } finally {
    rmSync(profileDirectory, { recursive: true, force: true })
  }
})

it('marks listings incomplete after a failed startup read and recovers once metadata is readable', async () => {
  const profileDirectory = mkdtempSync(join(tmpdir(), 'orca-profile-list-status-'))
  const path = join(profileDirectory, BROWSER_SESSION_META_FILE_NAME)
  const orcaProfileId = DEFAULT_LOCAL_ORCA_PROFILE_ID
  const work = {
    id: '33333333-3333-3333-3333-333333333333',
    partition: getOrcaProfileBrowserSessionPartition(
      orcaProfileId,
      '33333333-3333-3333-3333-333333333333'
    ),
    label: 'Work',
    scope: 'isolated',
    source: null
  }
  const onProfilesChanged = vi.fn()
  const previousListener = browserSessionRegistry.onProfilesChanged
  browserSessionRegistry.onProfilesChanged = onProfilesChanged
  try {
    // Missing metadata file (fresh profile): conservative startup read returns false, listing is complete.
    browserSessionRegistry.configureForOrcaProfile({ orcaProfileId, profileDirectory })
    expect(await browserSessionRegistry.initializeBrowserSessionsFromPersistedState()).toBe(false)
    expect(await browserSessionRegistry.listProfilesWithStatus()).toEqual({
      profiles: [expect.objectContaining({ id: 'default' })],
      complete: true
    })

    // Unreadable metadata file at startup: listing stays incomplete until disk becomes readable.
    mkdirSync(path)
    browserSessionRegistry.configureForOrcaProfile({ orcaProfileId, profileDirectory })
    expect(await browserSessionRegistry.initializeBrowserSessionsFromPersistedState()).toBe(false)
    expect(await browserSessionRegistry.listProfilesWithStatus()).toEqual({
      profiles: [expect.objectContaining({ id: 'default' })],
      complete: false
    })
    expect(onProfilesChanged).not.toHaveBeenCalled()

    // Once the lock/read error clears, listing re-reads metadata and restores profiles + default.
    rmSync(path, { recursive: true })
    writeFileSync(path, JSON.stringify({ profiles: [work], defaultProfileId: work.id }))
    const recovered = await browserSessionRegistry.listProfilesWithStatus()
    expect(recovered.complete).toBe(true)
    expect(recovered.profiles.map((p) => p.id)).toEqual(['default', work.id])
    expect(browserSessionRegistry.getDefaultProfileId()).toBe(work.id)
    expect(onProfilesChanged).toHaveBeenCalledTimes(1)

    // Subsequent calls hit the fast path without firing extra change notifications.
    expect((await browserSessionRegistry.listProfilesWithStatus()).complete).toBe(true)
    expect(onProfilesChanged).toHaveBeenCalledTimes(1)

    // Recovering to an empty profile list still notifies because completeness flipped false -> true.
    rmSync(path, { force: true })
    mkdirSync(path)
    browserSessionRegistry.configureForOrcaProfile({ orcaProfileId, profileDirectory })
    expect(await browserSessionRegistry.initializeBrowserSessionsFromPersistedState()).toBe(false)
    rmSync(path, { recursive: true })
    writeFileSync(path, JSON.stringify({ profiles: [] }))
    expect((await browserSessionRegistry.listProfilesWithStatus()).complete).toBe(true)
    expect(onProfilesChanged).toHaveBeenCalledTimes(2)
  } finally {
    browserSessionRegistry.onProfilesChanged = previousListener
    rmSync(profileDirectory, { recursive: true, force: true })
  }
})

it('does not resurrect a deleted profile or stall post-delete recovery during an overlapping incomplete retry', async () => {
  const profileDirectory = mkdtempSync(join(tmpdir(), 'orca-profile-delete-race-'))
  const path = join(profileDirectory, BROWSER_SESSION_META_FILE_NAME)
  const orcaProfileId = DEFAULT_LOCAL_ORCA_PROFILE_ID
  const work = {
    id: '44444444-4444-4444-4444-444444444444',
    partition: getOrcaProfileBrowserSessionPartition(
      orcaProfileId,
      '44444444-4444-4444-4444-444444444444'
    ),
    label: 'Work',
    scope: 'isolated',
    source: null
  }
  const invalidSibling = { id: '55555555-5555-5555-5555-555555555555', scope: 'isolated' }
  const readStarted = Promise.withResolvers<void>()
  const releaseRead = Promise.withResolvers<void>()
  try {
    writeFileSync(
      path,
      JSON.stringify({ profiles: [work, invalidSibling], defaultProfileId: work.id })
    )
    browserSessionRegistry.configureForOrcaProfile({ orcaProfileId, profileDirectory })
    // Startup loads Work and its default, but the invalid sibling keeps completeness false.
    expect(await browserSessionRegistry.initializeBrowserSessionsFromPersistedState()).toBe(false)
    expect(browserSessionRegistry.getProfile(work.id)?.id).toBe(work.id)
    expect(browserSessionRegistry.getDefaultProfileId()).toBe(work.id)

    // Start a listing that captures the pre-delete snapshot and pauses before applying it.
    snapshotReadHooks.onSnapshotRead = async () => {
      snapshotReadHooks.onSnapshotRead = null
      readStarted.resolve()
      await releaseRead.promise
    }
    const overlappingListing = browserSessionRegistry.listProfilesWithStatus()
    await readStarted.promise

    // Delete Work while the stale recovery snapshot is in flight (invalid sibling remains on disk).
    expect(await browserSessionRegistry.deleteProfile(work.id)).toBe(true)
    expect(browserSessionRegistry.listProfiles().map((p) => p.id)).toEqual(['default'])
    expect(browserSessionRegistry.getDefaultProfileId()).toBeNull()

    // Listing again after delete must not await the stale pre-delete read while completeness is still false.
    const postDeleteListing = await browserSessionRegistry.listProfilesWithStatus()
    expect(postDeleteListing).toEqual({
      profiles: [expect.objectContaining({ id: 'default' })],
      complete: false
    })

    // Releasing the stale pre-delete read while persistedProfilesComplete is still false must not resurrect Work or its default.
    releaseRead.resolve()
    const staleResult = await overlappingListing
    expect(staleResult).toEqual({
      profiles: [expect.objectContaining({ id: 'default' })],
      complete: false
    })
    expect(browserSessionRegistry.listProfiles().map((p) => p.id)).toEqual(['default'])
    expect(browserSessionRegistry.getDefaultProfileId()).toBeNull()

    // Repairing the invalid sibling afterward recovers completeness without reintroducing Work.
    writeFileSync(path, JSON.stringify({ profiles: [], defaultProfileId: null }))
    expect(await browserSessionRegistry.listProfilesWithStatus()).toEqual({
      profiles: [expect.objectContaining({ id: 'default' })],
      complete: true
    })
  } finally {
    snapshotReadHooks.onSnapshotRead = null
    releaseRead.resolve()
    rmSync(profileDirectory, { recursive: true, force: true })
  }
})

it('does not restore a cleared default profile when an overlapping incomplete retry resumes', async () => {
  const profileDirectory = mkdtempSync(join(tmpdir(), 'orca-profile-default-race-'))
  const path = join(profileDirectory, BROWSER_SESSION_META_FILE_NAME)
  const orcaProfileId = DEFAULT_LOCAL_ORCA_PROFILE_ID
  const work = {
    id: '66666666-6666-4666-8666-666666666666',
    partition: getOrcaProfileBrowserSessionPartition(
      orcaProfileId,
      '66666666-6666-4666-8666-666666666666'
    ),
    label: 'Work',
    scope: 'isolated',
    source: null
  }
  const invalidSibling = { id: '77777777-7777-4777-8777-777777777777', scope: 'isolated' }
  const readStarted = Promise.withResolvers<void>()
  const releaseRead = Promise.withResolvers<void>()
  try {
    writeFileSync(
      path,
      JSON.stringify({ profiles: [work, invalidSibling], defaultProfileId: work.id })
    )
    browserSessionRegistry.configureForOrcaProfile({ orcaProfileId, profileDirectory })
    expect(await browserSessionRegistry.initializeBrowserSessionsFromPersistedState()).toBe(false)
    expect(browserSessionRegistry.getDefaultProfileId()).toBe(work.id)

    snapshotReadHooks.onSnapshotRead = async () => {
      snapshotReadHooks.onSnapshotRead = null
      readStarted.resolve()
      await releaseRead.promise
    }
    const overlappingRetry = browserSessionRegistry.retryHydrateIfIncomplete()
    await readStarted.promise

    // Reset default back to built-in Default while the stale read is in flight.
    expect(browserSessionRegistry.setDefaultProfile(null)?.id).toBe('default')
    expect(browserSessionRegistry.getDefaultProfileId()).toBeNull()

    releaseRead.resolve()
    expect(await overlappingRetry).toBe(false)
    expect(browserSessionRegistry.getDefaultProfileId()).toBeNull()
  } finally {
    snapshotReadHooks.onSnapshotRead = null
    releaseRead.resolve()
    rmSync(profileDirectory, { recursive: true, force: true })
  }
})
