import os from 'node:os'
import path from 'node:path'

import { colorize } from './colors.js'
import type { Snippet } from './protocol.js'

interface Position {
  line: number
  column?: number | undefined
}

export interface SourceLocation {
  start: Position
  end?: Position | undefined
}

const NEWLINE = /\r\n|[\n\r\u2028\u2029]/
const FRAME_LINES_ABOVE = 2
const FRAME_LINES_BELOW = 3

type FrameMarker = true | [column: number, length: number]

function getMarkerLines(
  location: SourceLocation,
  lines: string[],
): { start: number; end: number; markerLines: Map<number, FrameMarker> } {
  const startLine = location.start.line
  const startCol = location.start.column ? location.start.column - 1 : undefined
  const hasValidEnd =
    location.end !== undefined &&
    location.end.line > 0 &&
    location.end.line >= startLine
  const endLine = hasValidEnd ? location.end!.line : startLine
  const endCol = hasValidEnd
    ? location.end!.column
      ? location.end!.column - 1
      : undefined
    : startCol

  const start =
    startLine > 0 ? Math.max(startLine - (FRAME_LINES_ABOVE + 1), 0) : 0
  const end =
    endLine > 0
      ? Math.min(lines.length, endLine + FRAME_LINES_BELOW)
      : lines.length

  const markerLines = new Map<number, FrameMarker>()
  if (startLine <= 0) {
    return { start, end, markerLines }
  }

  const lineDiff = endLine - startLine
  if (lineDiff > 0) {
    for (let i = 0; i <= lineDiff; i++) {
      const lineNumber = startLine + i
      if (startCol === undefined) {
        markerLines.set(lineNumber, true)
      } else if (i === 0) {
        const lineLength = lines[lineNumber - 1]?.length ?? 0
        markerLines.set(lineNumber, [
          startCol,
          Math.max(1, lineLength - startCol),
        ])
      } else if (i === lineDiff) {
        markerLines.set(lineNumber, [0, Math.max(1, endCol ?? 0)])
      } else {
        const lineLength = lines[lineNumber - 1]?.length ?? 0
        markerLines.set(lineNumber, [0, Math.max(1, lineLength)])
      }
    }
  } else if (startCol === undefined) {
    markerLines.set(startLine, true)
  } else {
    const length = endCol !== undefined ? Math.max(1, endCol - startCol) : 1
    markerLines.set(startLine, [startCol, length])
  }

  return { start, end, markerLines }
}

/**
 * Create a code frame from source code and location
 * @param source source code
 * @param location 1-based location to highlight
 */
export function createFrame(source: string, location: SourceLocation): string {
  const lines = source.split(NEWLINE)
  const { start, end, markerLines } = getMarkerLines(location, lines)
  const numberMaxWidth = String(end).length
  const blankGutter = colorize('gray', ` ${' '.repeat(numberMaxWidth)} |`)
  const markerArrow = colorize(['red', 'bold'], '>')

  const result: string[] = []
  for (let i = start; i < end; i++) {
    const line = lines[i]!
    const lineNumber = i + 1
    const gutter = colorize(
      'gray',
      ` ${String(lineNumber).padStart(numberMaxWidth, ' ')} |`,
    )
    const marker = markerLines.get(lineNumber)
    const content = line.length > 0 ? ` ${line}` : ''

    if (marker) {
      result.push(`  ${markerArrow}${gutter}${content}`)
      if (Array.isArray(marker)) {
        const [col, length] = marker
        const spacing = line.slice(0, col).replace(/[^\t]/g, ' ')
        const carets = colorize(['red', 'bold'], '^'.repeat(length))
        result.push(`   ${blankGutter} ${spacing}${carets}`)
      }
    } else {
      result.push(`   ${gutter}${content}`)
    }
  }

  return result.join(os.EOL)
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
 * Convert a [startOffset, length] range into a Babel-compatible SourceLocation.
 * - Lines/columns are 1-based.
 * - Offsets and length are clamped to source bounds.
 * - Single-pass up to the end offset, minimal allocations.
 */
export function offsetRangeToBabelLocation(
  source: string,
  offset: number,
  length: number,
): SourceLocation {
  const defaultPos = { line: 1, column: 1 }

  if (!source || source.length === 0) {
    return { start: { ...defaultPos }, end: { ...defaultPos } }
  }

  const startIndex = offset
  const endIndex = offset + length

  let line = 1
  let column = 1

  let start: { line: number; column: number } | null = null

  for (let i = 0; i < endIndex; i++) {
    if (i === startIndex) {
      start = { line, column }
    }
    // '\n' charCode is 10
    if (source[i] === '\n') {
      line++
      column = 1
    } else {
      column++
    }
  }

  start ??= { line, column }
  const end = { line, column }

  return { start, end }
}
