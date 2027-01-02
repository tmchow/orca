import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pluginPanelTabKey } from '#shared/plugins/frames/plugin-tab-key'
import type { PluginHostListEntry } from '#shared/plugins/plugin-list-entry'
import {
  PLUGIN_VIEW_NOT_SHOWN_CODE,
  type PluginViewCapture
} from '#shared/plugins/view/plugin-view-protocol'
import { registerSettingsLeaveGuard } from '@/components/settings/page/settings-leave-guard'
import { useAppStore } from '@/store'
import { usePluginViewCaptureStore } from '@/store/plugins/capture/plugin-view-capture'
import { usePluginPanelsStore } from '@/store/plugins/catalog/plugin-contribution-catalog'
import { handlePluginViewRequest } from './plugin-view-request-handler'
import { pluginPageNotShownReason } from './plugin-view-shown'

const PLUGIN_KEY = 'acme.board'
const PANEL_ID = 'home'
const TAB_KEY = pluginPanelTabKey(PLUGIN_KEY, PANEL_ID)
const OPEN_PAGE_ENTRY = {
  kind: 'plugin-page' as const,
  tabKey: TAB_KEY,
  title: 'Home',
  pluginName: 'Board'
}

const { measureSurface, nextPaintedFrames } = vi.hoisted(() => ({
  measureSurface: vi.fn(() => ({ x: 260, y: 52, width: 640, height: 700 })),
  nextPaintedFrames: vi.fn(async () => {})
}))

vi.mock('./plugin-view-panel-settle', () => ({
  measurePluginPanelSurface: measureSurface,
  measurePluginPanelGuest: () => null,
  nextPaintedFrames,
  waitForColorScheme: async () => {},
  waitForPluginPanelDraw: async () => ({
    settled: true,
    value: { ui: 'components', guestUrl: null, drawn: true, issue: null, failure: null }
  })
}))

const DEMO_PLUGIN: PluginHostListEntry = {
  pluginKey: PLUGIN_KEY,
  consentFingerprint: null,
  name: 'Board',
  version: '1.0.0',
  publisher: 'acme',
  status: 'running',
  needsReconsent: false,
  isDev: true,
  official: false,
  bundled: false,
  capabilities: [],
  panels: [{ id: PANEL_ID, title: 'Home', tabKey: TAB_KEY, placement: 'page' }],
  commands: [],
  hasWorker: false,
  restarts: 0
}

function shotPage(overrides: Partial<PluginViewCapture> = {}) {
  return handlePluginViewRequest({
    requestId: 'shot-1',
    kind: 'open-panel',
    pluginKey: PLUGIN_KEY,
    panelId: PANEL_ID,
    capture: { guestRevision: null, captureId: 'cap-1', timeoutMs: 1_000, ...overrides }
  })
}

let unregisterSettingsGuard: (() => void) | null = null

beforeEach(() => {
  measureSurface.mockReturnValue({ x: 260, y: 52, width: 640, height: 700 })
  nextPaintedFrames.mockClear()
  vi.stubGlobal('document', { documentElement: { classList: { contains: () => false } } })
  usePluginPanelsStore.setState({
    plugins: [DEMO_PLUGIN],
    fetchStatus: 'ready',
    fetchPlugins: async () => {}
  })
  useAppStore.setState({
    repos: [],
    worktreesByRepo: {},
    activeWorktreeId: null,
    activeView: 'terminal',
    worktreeNavHistory: [],
    worktreeNavHistoryIndex: -1
  })
})

afterEach(() => {
  unregisterSettingsGuard?.()
  unregisterSettingsGuard = null
  usePluginViewCaptureStore.setState(usePluginViewCaptureStore.getInitialState(), true)
  usePluginPanelsStore.setState(usePluginPanelsStore.getInitialState(), true)
  useAppStore.setState(useAppStore.getInitialState(), true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('pluginPageNotShownReason', () => {
  it('returns null only when the requested page is the active plugins view entry', () => {
    const other = { ...OPEN_PAGE_ENTRY, tabKey: pluginPanelTabKey(PLUGIN_KEY, 'other') }
    expect(
      pluginPageNotShownReason(
        {
          activeView: 'plugins',
          worktreeNavHistory: [OPEN_PAGE_ENTRY],
          worktreeNavHistoryIndex: 0
        },
        TAB_KEY
      )
    ).toBeNull()
    expect(
      pluginPageNotShownReason(
        { activeView: 'plugins', worktreeNavHistory: [other], worktreeNavHistoryIndex: 0 },
        TAB_KEY
      )
    ).toBe('the plugin page is not open')
    expect(
      pluginPageNotShownReason(
        {
          activeView: 'terminal',
          worktreeNavHistory: [OPEN_PAGE_ENTRY],
          worktreeNavHistoryIndex: 0
        },
        TAB_KEY
      )
    ).toBe('the plugin page is not open')
  })
})

describe('full-page plugin shot', () => {
  it('opens the page without a workspace and reports openedPage: true', async () => {
    useAppStore.setState({ floatingWorkspacePanelOpen: true })
    const reply = await shotPage()
    expect(reply).toMatchObject({
      requestId: 'shot-1',
      ok: true,
      panel: { rect: { x: 260, y: 52, width: 640, height: 700 }, settled: true, openedPage: true }
    })
    expect(useAppStore.getState().activeView).toBe('plugins')
    expect(usePluginViewCaptureStore.getState().capturing).toBe(true)
    expect(useAppStore.getState().floatingWorkspacePanelOpen).toBe(true)

    await handlePluginViewRequest({ requestId: 'end-1', kind: 'end-capture', captureId: 'cap-1' })
    expect(usePluginViewCaptureStore.getState().capturing).toBe(false)
    expect(useAppStore.getState().floatingWorkspacePanelOpen).toBe(true)
  })

  it('captures an already-open page without reporting openedPage', async () => {
    useAppStore.setState({
      activeView: 'plugins',
      worktreeNavHistory: [OPEN_PAGE_ENTRY],
      worktreeNavHistoryIndex: 0
    })

    const reply = await shotPage()
    expect(reply.ok).toBe(true)
    if (reply.ok) {
      expect(reply.panel?.openedPage).toBeUndefined()
    }
    expect(useAppStore.getState().worktreeNavHistory).toHaveLength(1)
  })

  it('respects ifShown without opening or switching views', async () => {
    expect(await shotPage({ ifShown: true })).toEqual({
      requestId: 'shot-1',
      ok: false,
      code: PLUGIN_VIEW_NOT_SHOWN_CODE,
      message: 'the plugin page is not open'
    })
    expect(useAppStore.getState().activeView).toBe('terminal')
  })

  it('refuses while Settings is open without invoking the leave guard', async () => {
    const confirmLeave = vi.fn(async () => true)
    unregisterSettingsGuard = registerSettingsLeaveGuard(confirmLeave)
    useAppStore.setState({ activeView: 'settings' })

    expect(await shotPage()).toEqual({
      requestId: 'shot-1',
      ok: false,
      code: 'page_not_opened',
      message: 'Close Settings before capturing a plugin page.'
    })
    expect(confirmLeave).not.toHaveBeenCalled()
    expect(useAppStore.getState().activeView).toBe('settings')
  })

  it('skips the sidebar border retry when a page width is clamped to the column', async () => {
    useAppStore.setState({
      activeView: 'plugins',
      worktreeNavHistory: [OPEN_PAGE_ENTRY],
      worktreeNavHistoryIndex: 0
    })
    measureSurface.mockReturnValue({ x: 260, y: 52, width: 940, height: 700 })

    expect(await shotPage({ width: 1400 })).toMatchObject({ ok: true })
    expect(usePluginViewCaptureStore.getState().panelWidth).toBe(1400)
    expect(nextPaintedFrames).not.toHaveBeenCalled()
  })
})
