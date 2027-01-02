import type { ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { withTimeout } from '#shared/concurrency/promise-timeout-fallback'
import { BUN_SLOW_START_TIMEOUT_MS } from './daemon-startup-timeout'

const LOAD_WINDOW_MS = 2_000
const SAMPLE_MS = 250
const READ_TIMEOUT_MS = 1_000

/** Major faults and bytes read: a spinning or waiting child moves neither. Null when unreadable. */
async function readLoadCounters(pid: number): Promise<string | null> {
  try {
    const [stat, io] = await Promise.all([
      readFile(`/proc/${pid}/stat`, 'utf8'),
      readFile(`/proc/${pid}/io`, 'utf8')
    ])
    const majorFaults = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[9]
    const readBytes = /^read_bytes: (\d+)$/m.exec(io)?.[1]
    return majorFaults && readBytes ? `${majorFaults} ${readBytes}` : null
  } catch {
    return null
  }
}

/**
 * Calls `onTimeout` once the child had `timeoutMs` to answer. With `mayLoadUntilMs` (performance.now),
 * a child still loading its program from a slow disk gets longer. Returns how to stop it.
 */
export function watchDaemonStartup(
  { pid }: Pick<ChildProcess, 'pid'>,
  { timeoutMs, mayLoadUntilMs }: { timeoutMs: number; mayLoadUntilMs?: number },
  onTimeout: (isStillLoading: boolean) => void
): () => void {
  if (mayLoadUntilMs === undefined || !pid || process.platform !== 'linux') {
    const timer = setTimeout(() => onTimeout(false), timeoutMs)
    return () => clearTimeout(timer)
  }
  const startedAt = performance.now()
  const answerBy = startedAt + timeoutMs
  const loadedBy = Math.max(
    answerBy,
    Math.min(startedAt + BUN_SLOW_START_TIMEOUT_MS, mayLoadUntilMs)
  )
  let counters: string | null = null
  let movedAt = -Infinity
  let isStopped = false
  const check = async (): Promise<void> => {
    // Busy file threads must not hold up the limit.
    const next = await withTimeout(readLoadCounters(pid), READ_TIMEOUT_MS, null)
    if (isStopped) {
      return
    }
    const now = performance.now()
    if (next === null) {
      movedAt = -Infinity
    } else if (counters !== null && next !== counters) {
      movedAt = now
    }
    counters = next
    const isStillLoading = now - movedAt <= LOAD_WINDOW_MS
    const endsAt = isStillLoading ? loadedBy : answerBy
    if (now >= endsAt) {
      onTimeout(isStillLoading)
      return
    }
    timer = setTimeout(() => void check(), Math.min(SAMPLE_MS, endsAt - now))
  }
  // An ordinary start answers long before the first check.
  let timer = setTimeout(() => void check(), Math.max(0, timeoutMs - LOAD_WINDOW_MS))
  return () => {
    isStopped = true
    clearTimeout(timer)
  }
}
