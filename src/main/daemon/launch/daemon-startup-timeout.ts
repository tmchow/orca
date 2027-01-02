import { classifyDaemonBunAotFailure } from '../../bun-runtime/bun-aot-circuit-breaker'
import { LOCAL_PTY_STARTUP_FAIL_OPEN_TIMEOUT_MS } from './local-pty-startup-timeout'

/** Default readiness IPC budget; callers may allow longer. */
export const DAEMON_CHILD_STARTUP_TIMEOUT_MS = 10_000
/** It starts in about 0.1 s, and a terminal waits for Node behind it. */
const JIT_DAEMON_STARTUP_TIMEOUT_MS = 4_000
/** In all, for a Bun daemon that is still loading its program from a slow disk: what Node gets. */
export const BUN_SLOW_START_TIMEOUT_MS = DAEMON_CHILD_STARTUP_TIMEOUT_MS
/**
 * From the launcher's start. The rest of the app's wait is for getting to the launcher (measured up to
 * 10 s on a very slow disk), ending a Bun that missed (6 s), Node's full time and its lease (5 s).
 */
export const BUN_MAY_LOAD_FOR_MS =
  LOCAL_PTY_STARTUP_FAIL_OPEN_TIMEOUT_MS - 10_000 - 6_000 - DAEMON_CHILD_STARTUP_TIMEOUT_MS - 5_000
/** Extended Windows readiness budget; cold starts under antivirus can exceed 10 s. */
export const WINDOWS_DAEMON_STARTUP_TIMEOUT_MS = 30_000

export function resolveDaemonStartupTimeoutMs(
  startupTimeoutMs?: number,
  bunRole: 'daemon' | 'jit_daemon' | null = null
): number {
  if (process.platform === 'win32') {
    return startupTimeoutMs ?? WINDOWS_DAEMON_STARTUP_TIMEOUT_MS
  }
  const timeoutMs = startupTimeoutMs ?? DAEMON_CHILD_STARTUP_TIMEOUT_MS
  return bunRole === 'jit_daemon' ? Math.min(timeoutMs, JIT_DAEMON_STARTUP_TIMEOUT_MS) : timeoutMs
}

/** Node is next for the JIT daemon, so its launch must not wait for it a second time. */
export function isJitDaemonStartupTimeout(
  error: unknown,
  bunRole: 'daemon' | 'jit_daemon' | null
): boolean {
  return (
    bunRole === 'jit_daemon' &&
    classifyDaemonBunAotFailure(error).reason.startsWith('startup_timeout')
  )
}
