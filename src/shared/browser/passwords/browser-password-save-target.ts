import type { BrowserPasswordSavePrompt } from './browser-passwords-types'

type BrowserPasswordSaveDraft = {
  value: string
  // Frozen at edit time so a later spaced-sibling import cannot hijack an untouched draft.
  resolvedUsername: string
}

type BrowserPasswordSavePromptTarget =
  | { mode: 'update'; entryId: string; username: string }
  | { mode: 'save'; entryId: null; username: string }

export type BrowserPasswordSavePromptState = {
  prompt: BrowserPasswordSavePrompt
  draft: BrowserPasswordSaveDraft
  target: BrowserPasswordSavePromptTarget
  // Pinned to the first update entry since arrival or last user edit so renaming a replacement cannot clear the warning.
  baselineUpdateEntryId: string | null
  targetSwappedNotice: boolean
  /** `performance.now()` deadline while submit is temporarily disabled after a target change, or `0`. */
  refreshGuardUntil: number
}

function createBrowserPasswordSaveDraft(
  prompt: BrowserPasswordSavePrompt
): BrowserPasswordSaveDraft {
  return { value: prompt.username, resolvedUsername: prompt.username }
}

function resolveBrowserPasswordSaveDraftUsername(
  draftValue: string,
  prompt: BrowserPasswordSavePrompt
): string {
  if (
    draftValue === prompt.username ||
    prompt.savedEntries?.some((entry) => entry.username === draftValue)
  ) {
    return draftValue
  }
  return draftValue.trim()
}

function resolveBrowserPasswordSaveTarget(
  prompt: BrowserPasswordSavePrompt,
  draft: BrowserPasswordSaveDraft
): BrowserPasswordSavePromptTarget {
  const canEditUsername = prompt.mode === 'save' || Boolean(prompt.usernameEditable)
  if (!canEditUsername) {
    return prompt.targetEntryId
      ? { mode: 'update', entryId: prompt.targetEntryId, username: prompt.username }
      : { mode: 'save', entryId: null, username: prompt.username }
  }
  if (
    draft.resolvedUsername === prompt.username &&
    prompt.mode === 'update' &&
    prompt.targetEntryId
  ) {
    return { mode: 'update', entryId: prompt.targetEntryId, username: prompt.username }
  }
  const matched = prompt.savedEntries?.find((entry) => entry.username === draft.resolvedUsername)
  if (matched) {
    return { mode: 'update', entryId: matched.id, username: matched.username }
  }
  // Match main's trimming rule if a previously matched spaced entry was deleted.
  const fallbackUsername =
    draft.resolvedUsername === prompt.username
      ? draft.resolvedUsername
      : draft.resolvedUsername.trim()
  if (fallbackUsername !== draft.resolvedUsername) {
    const fallbackMatched = prompt.savedEntries?.find(
      (entry) => entry.username === fallbackUsername
    )
    if (fallbackMatched) {
      return { mode: 'update', entryId: fallbackMatched.id, username: fallbackMatched.username }
    }
  }
  return { mode: 'save', entryId: null, username: fallbackUsername }
}

function isSameBrowserPasswordSaveTarget(
  a: BrowserPasswordSavePromptTarget,
  b: BrowserPasswordSavePromptTarget
): boolean {
  return a.mode === b.mode && a.entryId === b.entryId && a.username === b.username
}

function createBrowserPasswordSavePromptState(
  prompt: BrowserPasswordSavePrompt
): BrowserPasswordSavePromptState {
  const draft = createBrowserPasswordSaveDraft(prompt)
  const target = resolveBrowserPasswordSaveTarget(prompt, draft)
  return {
    prompt,
    draft,
    target,
    baselineUpdateEntryId: target.entryId,
    targetSwappedNotice: false,
    refreshGuardUntil: 0
  }
}

export function applyBrowserPasswordSavePromptRefresh(
  current: BrowserPasswordSavePromptState | null,
  prompt: BrowserPasswordSavePrompt,
  now: number,
  guardMs: number
): { state: BrowserPasswordSavePromptState; guardAction: 'arm' | 'clear' | 'keep' } {
  if (!current || current.prompt.promptId !== prompt.promptId) {
    return { state: createBrowserPasswordSavePromptState(prompt), guardAction: 'clear' }
  }
  const nextTarget = resolveBrowserPasswordSaveTarget(prompt, current.draft)
  if (isSameBrowserPasswordSaveTarget(current.target, nextTarget)) {
    return { state: { ...current, prompt }, guardAction: 'keep' }
  }
  const swappedUpdateEntry =
    nextTarget.mode === 'update' &&
    current.baselineUpdateEntryId !== null &&
    nextTarget.entryId !== current.baselineUpdateEntryId
  const baselineUpdateEntryId =
    current.baselineUpdateEntryId === null && nextTarget.mode === 'update'
      ? nextTarget.entryId
      : current.baselineUpdateEntryId
  return {
    state: {
      prompt,
      draft: current.draft,
      target: nextTarget,
      baselineUpdateEntryId,
      targetSwappedNotice: swappedUpdateEntry,
      refreshGuardUntil: now + guardMs
    },
    guardAction: 'arm'
  }
}

export function applyBrowserPasswordSavePromptDraft(
  current: BrowserPasswordSavePromptState,
  nextValue: string
): BrowserPasswordSavePromptState {
  const canEditUsername = current.prompt.mode === 'save' || Boolean(current.prompt.usernameEditable)
  if (!canEditUsername) {
    return current
  }
  const draft: BrowserPasswordSaveDraft = {
    value: nextValue,
    resolvedUsername: resolveBrowserPasswordSaveDraftUsername(nextValue, current.prompt)
  }
  const target = resolveBrowserPasswordSaveTarget(current.prompt, draft)
  return {
    prompt: current.prompt,
    draft,
    target,
    baselineUpdateEntryId: target.entryId,
    targetSwappedNotice: false,
    refreshGuardUntil: 0
  }
}
