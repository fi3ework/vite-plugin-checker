import path from 'node:path'
import { DiagnosticLevel, type OxlintConfig } from '../../types.js'
import { getOxlintCommand, mapSeverity } from './cli.js'

export interface ResolvedOptions {
  watchTarget: string | string[]
  logLevel?: DiagnosticLevel[]
  command: string[]
  debounceMs?: number
}

export function resolveOptions(
  root: string,
  config: Exclude<OxlintConfig, false>,
  resolveAliasPaths?: string[],
): ResolvedOptions {
  const options = config === true ? { lintCommand: 'oxlint' } : config
  const watchTarget = resolveWatchTarget(root, options.watchPath)
  const targets = Array.isArray(watchTarget) ? watchTarget : [watchTarget]
  if (resolveAliasPaths?.length) {
    for (const p of resolveAliasPaths) {
      if (!targets.includes(p)) targets.push(p)
    }
  }
  return {
    watchTarget: targets,
    logLevel: options.dev?.logLevel?.map((l) => mapSeverity(l)) ?? [
      DiagnosticLevel.Warning,
      DiagnosticLevel.Error,
    ],
    command: getOxlintCommand(options.lintCommand ?? 'oxlint'),
    debounceMs: options.dev?.debounceMs,
  }
}

function resolveWatchTarget(
  root: string,
  watchPath?: string | string[],
): string | string[] {
  return Array.isArray(watchPath)
    ? watchPath.map((p) => path.resolve(root, p))
    : typeof watchPath === 'string'
      ? path.resolve(root, watchPath)
      : root
}
