import type { Stats } from 'node:fs'
import path from 'node:path'
import { parentPort } from 'node:worker_threads'
import {
  ACTION_TYPES,
  type FileChangeEvent,
  type WatchTargetsAction,
} from '../../types.js'

const ALWAYS_IGNORED_RE = /(?:^|[\\/])(?:node_modules|\.git)(?:[\\/]|$)/

type FileChangeListener = (event: FileChangeEvent) => void

const listeners = new Set<FileChangeListener>()

export function isWithinPath(filePath: string, target: string): boolean {
  if (filePath === target) return true
  const prefix = target.endsWith(path.sep) ? target : target + path.sep
  return filePath.startsWith(prefix)
}

export function emitFileChange(event: FileChangeEvent): void {
  for (const listener of [...listeners]) {
    listener(event)
  }
}

export interface LintWatcherOptions {
  root: string
  ignored?: (path: string, stats?: Stats) => boolean
  onChange: (absPath: string) => void
  onUnlink: (absPath: string) => void
}

export interface LintWatcher {
  close(): void
}

/**
 * Subscribe to file change events forwarded from Vite's `server.watcher` for
 * the given lint targets. `node_modules` and `.git` below `root` are always
 * skipped.
 */
export function watchLintTargets(
  target: string | string[],
  { root, ignored, onChange, onUnlink }: LintWatcherOptions,
): LintWatcher {
  const targets = [
    ...new Set(
      (Array.isArray(target) ? target : [target]).map((t) =>
        path.resolve(root, t),
      ),
    ),
  ]

  const listener: FileChangeListener = ({ event, file }) => {
    const absPath = path.resolve(root, file)
    if (!targets.some((t) => isWithinPath(absPath, t))) return
    if (ALWAYS_IGNORED_RE.test(path.relative(root, absPath))) return
    if (ignored?.(absPath)) return

    if (event === 'unlink') {
      onUnlink(absPath)
    } else {
      onChange(absPath)
    }
  }

  listeners.add(listener)

  const action: WatchTargetsAction = {
    type: ACTION_TYPES.watchTargets,
    payload: targets,
  }
  parentPort?.postMessage(action)

  return {
    close() {
      listeners.delete(listener)
    },
  }
}
