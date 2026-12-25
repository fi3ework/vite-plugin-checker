import { afterEach, describe, expect, it } from 'vitest'

import {
  createFrame,
  createSnippet,
  lineColLocToBabelLoc,
  offsetRangeToBabelLocation,
  tsLikeLocToBabelLoc,
} from '../src/codeFrame'
import { setTerminalColors } from '../src/colors'

describe('code frame', () => {
  afterEach(() => {
    setTerminalColors(false)
  })

  it('highlights only when terminal colours are enabled', () => {
    const loc = { start: { line: 1, column: 7 }, end: { line: 1, column: 8 } }

    setTerminalColors(false)
    expect(createFrame('const a = 1', loc)).not.toContain('\u001B[')

    setTerminalColors(true)
    expect(createFrame('const a = 1', loc)).toContain('\u001B[')
  })

  it('should add 1 offset to TS location', () => {
    const babelLoc = tsLikeLocToBabelLoc({
      start: { line: 1, character: 2 },
      end: { line: 3, character: 4 },
    })

    expect(babelLoc).toEqual({
      start: { line: 2, column: 3 },
      end: { line: 4, column: 5 },
    })
  })

  it('extracts the lines around a location', () => {
    const source = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join(
      '\r\n',
    )

    expect(
      createSnippet(source, { start: { line: 10 } }, '/p/App.vue?vue'),
    ).toEqual({
      start: 8,
      lines: ['line 8', 'line 9', 'line 10', 'line 11', 'line 12', 'line 13'],
      lang: 'vue',
    })
    expect(
      createSnippet(source, { start: { line: 1 }, end: { line: 2 } }),
    ).toEqual({
      start: 1,
      lines: ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'],
    })
    expect(createSnippet(source, { start: { line: 19 } })!.lines).toEqual([
      'line 17',
      'line 18',
      'line 19',
      'line 20',
    ])
  })

  it('caps the snippet of a long range', () => {
    const source = Array.from({ length: 100 }, (_, i) => `${i + 1}`).join('\n')
    const snippet = createSnippet(source, {
      start: { line: 5 },
      end: { line: 90 },
    })
    expect(snippet!.lines.at(-1)).toBe('18')
  })

  it('does not treat the final newline as a line of its own', () => {
    expect(createSnippet('a\nb\n', { start: { line: 1 } })!.lines).toEqual([
      'a',
      'b',
    ])
    expect(createSnippet('a\nb\n', { start: { line: 3 } })!.lines).toEqual([
      'a',
      'b',
      '',
    ])
  })

  it('returns no snippet for a line outside the source', () => {
    expect(createSnippet('a\nb', { start: { line: 0 } })).toBeUndefined()
    expect(createSnippet('a\nb', { start: { line: 3 } })).toBeUndefined()
  })

  it('transform location without offset', () => {
    const babelLoc = lineColLocToBabelLoc({
      line: 1,
      column: 2,
      endLine: 3,
      endColumn: 4,
    })

    expect(babelLoc).toEqual({
      start: { line: 1, column: 2 },
      end: { line: 3, column: 4 },
    })
  })

  it('treats CRLF and unicode line separators as single line breaks in offsetRangeToBabelLocation', () => {
    const source = 'foo\r\nbar\r\nbaz'

    const locOnLf = offsetRangeToBabelLocation(source, 4, 3)
    expect(locOnLf).toEqual({
      start: { line: 1, column: 4 },
      end: { line: 2, column: 3 },
    })
    expect(() => createFrame(source, locOnLf)).not.toThrow()

    expect(offsetRangeToBabelLocation(source, 4, 0)).toEqual({
      start: { line: 1, column: 4 },
      end: { line: 1, column: 4 },
    })

    const multiLoc = offsetRangeToBabelLocation(source, 1, 6)
    expect(multiLoc).toEqual({
      start: { line: 1, column: 2 },
      end: { line: 2, column: 3 },
    })
    expect(() => createFrame(source, multiLoc)).not.toThrow()

    expect(offsetRangeToBabelLocation('a\rb\u2028c\u2029d', 6, 1)).toEqual({
      start: { line: 4, column: 1 },
      end: { line: 4, column: 2 },
    })
  })

  it('clamps out-of-bounds and negative offsets in offsetRangeToBabelLocation', () => {
    const source = 'abc\r\ndef'
    const loc = offsetRangeToBabelLocation(source, 50, 10)
    expect(loc).toEqual({
      start: { line: 2, column: 4 },
      end: { line: 2, column: 4 },
    })
    expect(() => createFrame(source, loc)).not.toThrow()

    expect(offsetRangeToBabelLocation('abcdef', -2, 5)).toEqual({
      start: { line: 1, column: 1 },
      end: { line: 1, column: 4 },
    })
    expect(offsetRangeToBabelLocation('', 5, 3)).toEqual({
      start: { line: 1, column: 1 },
      end: { line: 1, column: 1 },
    })
  })

  it('converts UTF-8 byte offsets with multi-byte characters, emojis, and unicode line breaks', () => {
    const source = '\uFEFF// åäö\r\nconst a = "🚀"\u2028!!x'
    const target = '!!x'
    const byteOffset = Buffer.byteLength(
      source.slice(0, source.indexOf(target)),
      'utf8',
    )
    const loc = offsetRangeToBabelLocation(
      source,
      byteOffset,
      Buffer.byteLength(target, 'utf8'),
      'utf8',
    )
    expect(loc).toEqual({
      start: { line: 3, column: 1 },
      end: { line: 3, column: 4 },
    })
    expect(() => createFrame(source, loc)).not.toThrow()
  })

  it('keeps snippet lines aligned on LF/CRLF when lines contain unicode separators', () => {
    const code = '/* a\u2028b */\na {\n  colr: red;\n}\n'
    const snippet = createSnippet(code, { start: { line: 3, column: 3 } })!
    expect(snippet.lines[3 - snippet.start]).toBe('  colr: red;')
  })
})
