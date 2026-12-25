import os from 'node:os'
import path from 'node:path'

import { codeFrameColumns } from '@babel/code-frame'

import { supportsTerminalColors } from './colors.js'
import type { Snippet } from './protocol.js'

interface Position {
  line: number
  column?: number | undefined
}

export interface SourceLocation {
  start: Position
  end?: Position | undefined
}

function toZeroBasedPosition({ line, column }: Position): Position {
  return { line, column: column ? column - 1 : undefined }
}

/**
 * Create a code frame from source code and location
 * @param source source code
 * @param location 1-based location to highlight
 */
export function createFrame(source: string, location: SourceLocation): string {
  const { start, end } = location
  const zeroBased = {
    start: toZeroBasedPosition(start),
    end: end && toZeroBasedPosition(end),
  } as Parameters<typeof codeFrameColumns>[1]
  return codeFrameColumns(source, zeroBased, {
    forceColor: supportsTerminalColors(),
  })
    .split('\n')
    .map((line) => `  ${line}`)
    .join(os.EOL)
}

const SNIPPET_LINES_ABOVE = 2
const SNIPPET_LINES_BELOW = 3
const SNIPPET_MAX_RANGE_LINES = 10

/**
 * Extract the source lines around a 1-based location.
 */
export function createSnippet(
  source: string,
  location: SourceLocation,
  file?: string,
): Snippet | undefined {
  const lines = source.split(/\r?\n/)
  const line = location.start.line
  if (!(line >= 1 && line <= lines.length)) return undefined

  const endLine = Math.min(
    Math.max(location.end?.line || line, line),
    line + SNIPPET_MAX_RANGE_LINES,
  )
  const lastLine =
    lines.length > 1 && lines.at(-1) === '' ? lines.length - 1 : lines.length
  const start = Math.max(1, line - SNIPPET_LINES_ABOVE)
  const end = Math.min(
    Math.max(lastLine, endLine),
    endLine + SNIPPET_LINES_BELOW,
  )
  const lang = file ? path.extname(file.split('?')[0]!).slice(1) : ''

  return {
    start,
    lines: lines.slice(start - 1, end),
    ...(lang ? { lang } : {}),
  }
}

export function tsLikeLocToBabelLoc(
  tsLoc: Record<
    'start' | 'end',
    { line: number; character: number } /** 0-based */
  >,
): SourceLocation {
  return {
    start: { line: tsLoc.start.line + 1, column: tsLoc.start.character + 1 },
    end: { line: tsLoc.end.line + 1, column: tsLoc.end.character + 1 },
  }
}

export function lineColLocToBabelLoc(d: {
  line: number
  column: number
  endLine?: number
  endColumn?: number
}): SourceLocation {
  return {
    start: { line: d.line, column: d.column },
    end: { line: d.endLine || 0, column: d.endColumn },
  }
}

/**
 * Convert an [offset, length] range into a 1-based SourceLocation.
 * Set `encoding` to `'utf8'` when `offset` and `length` are UTF-8 byte counts.
 */
export function offsetRangeToBabelLocation(
  source: string,
  offset: number,
  length: number,
  encoding: 'utf16' | 'utf8' = 'utf16',
): SourceLocation {
  const isUtf8 = encoding === 'utf8'
  const startOffset = Math.max(0, offset)
  const endOffset = Math.max(startOffset, offset + length)

  let line = 1
  let column = 1
  let pos = 0
  let start: { line: number; column: number } | undefined

  for (let i = 0; i < source.length && pos < endOffset; ) {
    if (start === undefined && pos >= startOffset) {
      start = { line, column }
    }
    const ch = source[i]!
    if (ch === '\r' && source[i + 1] === '\n') {
      if (start === undefined && pos + 1 >= startOffset) {
        start = { line, column }
      }
      if (pos + 1 >= endOffset) break
      i += 2
      pos += 2
      line++
      column = 1
    } else if (
      ch === '\n' ||
      ch === '\r' ||
      ch === '\u2028' ||
      ch === '\u2029'
    ) {
      pos += isUtf8 && ch.charCodeAt(0) > 0x7f ? 3 : 1
      i++
      line++
      column = 1
    } else if (isUtf8) {
      const cp = source.codePointAt(i)!
      const units = cp > 0xffff ? 2 : 1
      pos += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
      i += units
      column += units
    } else {
      pos++
      i++
      column++
    }
  }

  return { start: start ?? { line, column }, end: { line, column } }
}
