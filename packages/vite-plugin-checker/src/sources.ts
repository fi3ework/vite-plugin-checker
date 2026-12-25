import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function normalizePath(p: string, cwd: string) {
  if (!p) return p
  let filename = p
  // oxlint outputs file:// URLs in JSON format
  if (filename.startsWith('file://')) {
    try {
      filename = fileURLToPath(filename)
    } catch {
      // Fall through so a malformed URL does not discard other diagnostics
    }
  }
  return path.resolve(cwd, filename)
}

export async function readSources(files: string[]) {
  const cache = new Map<string, string>()
  await Promise.all(
    files.map(async (file) => {
      try {
        const source = await fs.readFile(file, 'utf8')
        cache.set(file, source)
      } catch {
        // Ignore unreadable files; related diagnostics will be skipped.
      }
    }),
  )
  return cache
}
