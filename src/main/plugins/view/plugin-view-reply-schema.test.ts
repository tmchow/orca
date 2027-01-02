import { describe, expect, it } from 'vitest'
import { pluginViewReplySchema } from './plugin-view-reply-schema'

const BASE_PANEL = {
  rect: { x: 260, y: 52, width: 940, height: 700 },
  ui: 'components' as const,
  guestUrl: null,
  issue: null,
  colorScheme: 'dark' as const,
  themeApplied: true,
  settled: true
}

describe('pluginViewReplySchema', () => {
  it('preserves openedPage: true on full-page captures', () => {
    const parsed = pluginViewReplySchema.safeParse({
      requestId: 'req-1',
      ok: true,
      panel: { ...BASE_PANEL, openedPage: true }
    })
    expect(parsed.success).toBe(true)
    if (parsed.success && parsed.data.ok) {
      expect(parsed.data.panel?.openedPage).toBe(true)
    }
  })

  it('omits openedPage when absent and rejects non-true values', () => {
    const withoutOpened = pluginViewReplySchema.safeParse({
      requestId: 'req-2',
      ok: true,
      panel: BASE_PANEL
    })
    expect(withoutOpened.success).toBe(true)
    if (withoutOpened.success && withoutOpened.data.ok) {
      expect(withoutOpened.data.panel?.openedPage).toBeUndefined()
    }

    const withFalse = pluginViewReplySchema.safeParse({
      requestId: 'req-3',
      ok: true,
      panel: { ...BASE_PANEL, openedPage: false }
    })
    expect(withFalse.success).toBe(false)
  })
})
