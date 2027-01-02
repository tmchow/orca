import { useSyncExternalStore } from 'react'
import {
  applyBrowserPasswordSavePromptDraft,
  applyBrowserPasswordSavePromptRefresh,
  type BrowserPasswordSavePromptState
} from '#shared/browser/passwords/browser-password-save-target'
import type {
  BrowserPasswordFieldFocusEvent,
  BrowserPasswordSavePrompt
} from '#shared/browser/passwords/browser-passwords-types'

type PageState = {
  savePrompt: BrowserPasswordSavePromptState | null
  focusedField: BrowserPasswordFieldFocusEvent | null
  /** `performance.now()` when the focused field's list was first offered. */
  focusedFieldShownAt: number
}

const EMPTY_PAGE_STATE: PageState = {
  savePrompt: null,
  focusedField: null,
  focusedFieldShownAt: 0
}

const pages = new Map<string, PageState>()
const refreshGuardTimers = new Map<string, ReturnType<typeof setTimeout>>()
const listeners = new Set<() => void>()
let installed = false

// Chrome ignores clicks on its fill popup for this long after it appears, against clickjacking.
const FILL_CLICK_GUARD_MS = 500

function update(browserPageId: string, patch: Partial<PageState>): void {
  const next = { ...(pages.get(browserPageId) ?? EMPTY_PAGE_STATE), ...patch }
  if (!next.savePrompt && !next.focusedField) {
    pages.delete(browserPageId)
  } else {
    pages.set(browserPageId, next)
  }
  for (const listener of listeners) {
    listener()
  }
}

function clearRefreshGuardTimer(browserPageId: string): void {
  const timer = refreshGuardTimers.get(browserPageId)
  if (timer !== undefined) {
    clearTimeout(timer)
    refreshGuardTimers.delete(browserPageId)
  }
}

function scheduleRefreshGuardClear(
  browserPageId: string,
  promptId: string,
  guardUntil: number
): void {
  clearRefreshGuardTimer(browserPageId)
  const delay = Math.max(0, Math.ceil(guardUntil - performance.now()))
  const timer = setTimeout(() => {
    refreshGuardTimers.delete(browserPageId)
    const current = pages.get(browserPageId)?.savePrompt
    if (
      current &&
      current.prompt.promptId === promptId &&
      current.refreshGuardUntil === guardUntil
    ) {
      update(browserPageId, {
        savePrompt: { ...current, refreshGuardUntil: 0 }
      })
    }
  }, delay)
  refreshGuardTimers.set(browserPageId, timer)
}

function receiveSavePrompt(prompt: BrowserPasswordSavePrompt): void {
  const current = pages.get(prompt.browserPageId)?.savePrompt ?? null
  const { state, guardAction } = applyBrowserPasswordSavePromptRefresh(
    current,
    prompt,
    performance.now(),
    FILL_CLICK_GUARD_MS
  )
  if (guardAction === 'clear') {
    clearRefreshGuardTimer(prompt.browserPageId)
  } else if (guardAction === 'arm') {
    scheduleRefreshGuardClear(prompt.browserPageId, prompt.promptId, state.refreshGuardUntil)
  }
  update(prompt.browserPageId, { savePrompt: state })
}

// Why one app-wide subscription: a save offer must not be lost while its pane is between mounts.
function install(): void {
  if (installed || !window.api?.browserPasswords) {
    return
  }
  installed = true
  const api = window.api.browserPasswords
  api.onSavePrompt((prompt) => {
    receiveSavePrompt(prompt)
  })
  api.onSavePromptClosed(({ promptId }) => {
    for (const [browserPageId, state] of pages) {
      if (state.savePrompt?.prompt.promptId === promptId) {
        clearRefreshGuardTimer(browserPageId)
        update(browserPageId, { savePrompt: null })
        break
      }
    }
  })
  api.onFieldFocus((event) => {
    const current = pages.get(event.browserPageId)
    update(event.browserPageId, {
      focusedField: event,
      focusedFieldShownAt:
        current?.focusedField?.fieldToken === event.fieldToken
          ? current.focusedFieldShownAt
          : performance.now()
    })
  })
  api.onFieldBlur((event) => {
    if (pages.get(event.browserPageId)?.focusedField?.fieldToken === event.fieldToken) {
      update(event.browserPageId, { focusedField: null })
    }
  })
}

function subscribe(listener: () => void): () => void {
  install()
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useBrowserPasswordPageState(browserPageId: string): PageState {
  return useSyncExternalStore(subscribe, () => pages.get(browserPageId) ?? EMPTY_PAGE_STATE)
}

export function clearBrowserPasswordFocusedField(browserPageId: string): void {
  update(browserPageId, { focusedField: null })
}

export function updateBrowserPasswordSavePromptDraft(
  browserPageId: string,
  promptId: string,
  nextValue: string
): void {
  const current = pages.get(browserPageId)?.savePrompt
  if (!current || current.prompt.promptId !== promptId) {
    return
  }
  const next = applyBrowserPasswordSavePromptDraft(current, nextValue)
  if (next === current) {
    return
  }
  clearRefreshGuardTimer(browserPageId)
  update(browserPageId, { savePrompt: next })
}

export function clearBrowserPasswordSavePrompt(browserPageId: string, promptId?: string): void {
  if (promptId && pages.get(browserPageId)?.savePrompt?.prompt.promptId !== promptId) {
    return
  }
  clearRefreshGuardTimer(browserPageId)
  update(browserPageId, { savePrompt: null })
}

export function isBrowserPasswordFillClickAllowed(shownAt: number): boolean {
  return performance.now() - shownAt >= FILL_CLICK_GUARD_MS
}
