import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import * as runCommandMod from '../src/checkers/_shared/runCommand'
import { getOxlintCommand, runOxlint } from '../src/checkers/oxlint/cli'
import * as codeFrameMod from '../src/codeFrame'
import * as sourcesMod from '../src/sources'

describe('runOxlint', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })
  it('converts UTF-8 byte spans for CRLF, multi-byte characters, emojis, and BOM', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oxlint-cli-test-'))
    try {
      const fixtures = {
        'crlf.js': '// åäöåäöåäöåäöåäö\r\nif (!!x) { yy(); }\r\nfoo();\r\n',
        'emoji.js': 'const a = "🚀"; if (!!x) { yy(); }\n',
        'bom.js': '\uFEFF// åäö\r\nif (!!x) { yy(); }\r\n',
        'span-nonascii.js': 'if (!!"åäö🚀") { yy(); }\n',
        'multiline.js': '// åäö\r\nif (!!\r\n  "åäö🚀"\r\n) { yy(); }\r\n',
      }

      await Promise.all(
        Object.entries(fixtures).map(([name, content]) =>
          fs.writeFile(path.join(dir, name), content, 'utf8'),
        ),
      )

      const diagnostics = await runOxlint(
        ['oxlint', '--format', 'json', ...Object.keys(fixtures)],
        dir,
      )

      const byFile = new Map(
        diagnostics
          .filter((d) => d.rule === 'eslint(no-extra-boolean-cast)')
          .map((d) => [path.basename(d.id ?? ''), d]),
      )

      expect(byFile.get('crlf.js')?.loc).toEqual({
        start: { line: 2, column: 5 },
        end: { line: 2, column: 8 },
      })
      expect(byFile.get('crlf.js')?.stripedCodeFrame).toContain(
        'if (!!x) { yy(); }',
      )
      expect(byFile.get('crlf.js')?.stripedCodeFrame).toContain('^^^')

      expect(byFile.get('emoji.js')?.loc).toEqual({
        start: { line: 1, column: 21 },
        end: { line: 1, column: 24 },
      })
      expect(byFile.get('bom.js')?.loc).toEqual({
        start: { line: 2, column: 5 },
        end: { line: 2, column: 8 },
      })
      expect(byFile.get('span-nonascii.js')?.loc).toEqual({
        start: { line: 1, column: 5 },
        end: { line: 1, column: 14 },
      })
      expect(byFile.get('multiline.js')?.loc).toEqual({
        start: { line: 2, column: 5 },
        end: { line: 3, column: 10 },
      })
      expect(byFile.get('multiline.js')?.stripedCodeFrame).toContain('^^')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to an empty code frame when rendering one diagnostic fails', async () => {
    const file = path.resolve('/repo/input.js')
    const source = 'if (!!x) { yy(); }\nif (!!z) { yy(); }\n'
    const originalCreateFrame = codeFrameMod.createFrame

    vi.spyOn(runCommandMod, 'runCommand').mockResolvedValue(
      JSON.stringify({
        diagnostics: [
          {
            message: 'Redundant double negation',
            code: 'eslint(no-extra-boolean-cast)',
            severity: 'warning',
            filename: file,
            labels: [{ span: { offset: 4, length: 3, line: 1, column: 5 } }],
          },
          {
            message: 'Redundant double negation',
            code: 'eslint(no-extra-boolean-cast)',
            severity: 'warning',
            filename: file,
            labels: [{ span: { offset: 23, length: 3, line: 2, column: 5 } }],
          },
        ],
      }),
    )
    vi.spyOn(sourcesMod, 'readSources').mockResolvedValue(
      new Map([[file, source]]),
    )
    vi.spyOn(codeFrameMod, 'createFrame').mockImplementation((text, loc) => {
      if (loc.start.line === 1) throw new Error('boom')
      return originalCreateFrame(text, loc)
    })

    const diagnostics = await runOxlint(['oxlint', '--format', 'json'], '/repo')

    expect(diagnostics).toHaveLength(2)
    expect(diagnostics[0]).toMatchObject({
      codeFrame: '',
      stripedCodeFrame: '',
      loc: { start: { line: 1, column: 5 }, end: { line: 1, column: 8 } },
    })
    expect(diagnostics[1]?.loc).toEqual({
      start: { line: 2, column: 5 },
      end: { line: 2, column: 8 },
    })
    expect(diagnostics[1]?.stripedCodeFrame).toContain('if (!!z) { yy(); }')
  })
})

describe('getOxlintCommand', () => {
  it.each([
    'oxlint --format unix src',
    'oxlint --format=unix src',
    'oxlint -f unix src',
    'oxlint -f=unix src',
  ])('replaces the format flag in "%s"', (lintCommand) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(getOxlintCommand(lintCommand)).toEqual([
      'oxlint',
      '--format',
      'json',
      'src',
    ])
  })
})
