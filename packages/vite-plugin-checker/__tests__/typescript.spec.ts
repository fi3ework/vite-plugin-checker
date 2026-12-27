import path from 'node:path'
import { x } from 'tinyexec'
import { describe, expect, it, vi } from 'vitest'

import { TscChecker } from '../src/checkers/typescript/main'

// The native compiler has no ts.sys. Stop at the spawn boundary so the test
// never starts a watcher or executes a content mapper.
vi.mock('typescript', () => ({ default: {} }))
vi.mock('tinyexec', () => ({ x: vi.fn() }))

describe('TypeScript external code opt-in', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const checker = new TscChecker()

  it.each([
    { typescript: true, enabled: false },
    { typescript: { runExternalCode: false }, enabled: false },
    // JavaScript configs may pass a truthy string instead of a boolean.
    {
      typescript: { runExternalCode: 'false' as unknown as boolean },
      enabled: false,
    },
    { typescript: { runExternalCode: true }, enabled: true },
    { typescript: { buildMode: true, runExternalCode: true }, enabled: true },
    {
      typescript: { tsconfigPath: 'tsconfig.json', runExternalCode: true },
      enabled: true,
    },
  ])('checks $typescript in dev and build', async ({ typescript, enabled }) => {
    const { buildBin } = checker.build
    if (typeof buildBin !== 'function') throw new Error('Expected tsc options')
    const [, buildArgs] = buildBin({ typescript }, { root })
    expect(buildArgs.includes('--runExternalCode')).toBe(enabled)

    const stop = new Error('stop before spawn')
    vi.mocked(x).mockImplementationOnce(() => {
      throw stop
    })
    const diagnostic = checker.createDiagnostic({
      typescript,
      enableBuild: true,
      overlay: false,
      terminal: true,
    })
    await expect(diagnostic.configureServer({ root })).rejects.toBe(stop)
    const [, watchArgs] = vi.mocked(x).mock.lastCall!
    expect(watchArgs).toContain('--watch')
    expect(watchArgs?.includes('--runExternalCode')).toBe(enabled)
  })
})
