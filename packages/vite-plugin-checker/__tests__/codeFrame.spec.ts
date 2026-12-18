import os from 'node:os'
import { stripVTControlCharacters as strip } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

import {
  createFrame,
  createSnippet,
  lineColLocToBabelLoc,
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
    const plain = createFrame('const a = 1', loc)
    expect(plain).not.toContain('\u001B[')
    expect(plain).toBe(['  > 1 | const a = 1', '      |       ^'].join(os.EOL))

    setTerminalColors(true)
    const colored = createFrame('const a = 1', loc)
    expect(colored).toContain('\u001B[')
    expect(strip(colored)).toBe(plain)
  })

  it('formats single-line point and range markers with surrounding context', () => {
    const source = [
      'line 1',
      '',
      'const value = 123',
      'line 4',
      'line 5',
      'line 6',
      'line 7',
    ].join('\n')

    expect(createFrame(source, { start: { line: 3, column: 7 } })).toBe(
      [
        '    1 | line 1',
        '    2 |',
        '  > 3 | const value = 123',
        '      |       ^',
        '    4 | line 4',
        '    5 | line 5',
        '    6 | line 6',
      ].join(os.EOL),
    )

    expect(
      createFrame(source, {
        start: { line: 3, column: 7 },
        end: { line: 3, column: 12 },
      }),
    ).toBe(
      [
        '    1 | line 1',
        '    2 |',
        '  > 3 | const value = 123',
        '      |       ^^^^^',
        '    4 | line 4',
        '    5 | line 5',
        '    6 | line 6',
      ].join(os.EOL),
    )
  })

  it('formats multi-line ranges with and without columns', () => {
    const source = ['const x = {', '  a: 1,', '', '  b: 2,', '}'].join('\n')

    expect(
      createFrame(source, {
        start: { line: 1, column: 11 },
        end: { line: 4, column: 4 },
      }),
    ).toBe(
      [
        '  > 1 | const x = {',
        '      |           ^',
        '  > 2 |   a: 1,',
        '      | ^^^^^^^',
        '  > 3 |',
        '      | ^',
        '  > 4 |   b: 2,',
        '      | ^^^',
        '    5 | }',
      ].join(os.EOL),
    )

    expect(
      createFrame(source, {
        start: { line: 2 },
        end: { line: 4 },
      }),
    ).toBe(
      [
        '    1 | const x = {',
        '  > 2 |   a: 1,',
        '  > 3 |',
        '  > 4 |   b: 2,',
        '    5 | }',
      ].join(os.EOL),
    )
  })

  it('preserves tabs in marker spacing and handles CRLF line endings', () => {
    const source = 'line 1\r\n\tconst a = 1\r\nline 3'
    expect(
      createFrame(source, {
        start: { line: 2, column: 8 },
        end: { line: 2, column: 9 },
      }),
    ).toBe(
      [
        '    1 | line 1',
        '  > 2 | \tconst a = 1',
        '      | \t      ^',
        '    3 | line 3',
      ].join(os.EOL),
    )
  })

  it('aligns gutters across multi-digit line numbers', () => {
    const source = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join(
      '\n',
    )
    expect(
      createFrame(source, {
        start: { line: 8, column: 1 },
        end: { line: 8, column: 5 },
      }),
    ).toBe(
      [
        '     6 | line 6',
        '     7 | line 7',
        '  >  8 | line 8',
        '       | ^^^^',
        '     9 | line 9',
        '    10 | line 10',
        '    11 | line 11',
      ].join(os.EOL),
    )
  })

  it('handles empty source, line-only locations, and missing endLine', () => {
    expect(createFrame('', { start: { line: 1, column: 1 } })).toBe(
      ['  > 1 |', '      | ^'].join(os.EOL),
    )
    expect(createFrame('a\nb\nc', { start: { line: 2 } })).toBe(
      ['    1 | a', '  > 2 | b', '    3 | c'].join(os.EOL),
    )
    expect(
      createFrame('a\nb\nc', lineColLocToBabelLoc({ line: 2, column: 1 })),
    ).toBe(['    1 | a', '  > 2 | b', '      | ^', '    3 | c'].join(os.EOL))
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
})
