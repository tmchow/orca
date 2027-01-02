import type { AppState } from '@/store/types'
import {
  getWorktreeExecutionHostId,
  type ExecutionHostId
} from '#shared/execution-host/execution-host'
import type { SavedThread } from './thread-record'

type MovedWorkspaces = ReadonlyMap<string, readonly { host: ExecutionHostId; id: string }[]>

/** By former id: what it became, and where it names a listed workspace again. */
export function movedWorkspaces(
  worktreesByRepo: AppState['worktreesByRepo'],
  repos: AppState['repos']
): MovedWorkspaces {
  const moved = new Map<string, { host: ExecutionHostId; id: string }[]>()
  const rows = Object.values(worktreesByRepo).flat()
  for (const row of rows) {
    row.priorWorktreeIds?.forEach((id) => moved.set(id, []))
  }
  if (moved.size === 0) {
    return moved
  }
  const repoById = new Map(repos.map((repo) => [repo.id, repo]))
  for (const row of rows) {
    const host = getWorktreeExecutionHostId(row, repoById.get(row.repoId))
    for (const id of new Set([row.id, ...(row.priorWorktreeIds ?? [])])) {
      moved.get(id)?.push({ host, id: row.id })
    }
  }
  return moved
}

/**
 * A workspace's id holds its folder, so a saved thread follows one that moved, unless two could be it. Its key is
 * settled after. `newest`: what this window has yet to merge into the row.
 */
export function rowsInMovedWorkspaces(
  rows: Map<string, SavedThread>,
  moved: MovedWorkspaces,
  newest: (key: string) => SavedThread | undefined
): Map<string, SavedThread> {
  let result = rows
  for (const [key, row] of moved.size > 0 ? rows : []) {
    const places = moved.get(row.workspace)?.filter(({ host }) => host === row.host)
    if (places?.length === 1 && places[0].id !== row.workspace) {
      result = result === rows ? new Map(rows) : result
      result.set(key, { ...(newest(key) ?? row), workspace: places[0].id })
    }
  }
  return result
}
