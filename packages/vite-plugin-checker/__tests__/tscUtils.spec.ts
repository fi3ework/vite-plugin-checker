import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  forceNoEmitOnSolutionBuilderHost,
  getTscBuildArgs,
} from '../src/checkers/tscUtils'

describe('forceNoEmitOnSolutionBuilderHost', () => {
  let tmp: string

  beforeEach(() => {
    // forward slashes match what TS's canonical file names look like; using a
    // mixed-slash path on Windows trips an internal TS Debug.assert when it
    // attaches diagnostics to a failed parse.
    tmp = fs
      .mkdtempSync(path.join(os.tmpdir(), 'vpc-tscutils-'))
      .replace(/\\/g, '/')
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  function makeHost() {
    return ts.createSolutionBuilderWithWatchHost(
      ts.sys,
      ts.createEmitAndSemanticDiagnosticsBuilderProgram,
    )
  }

  it('leaves a well-formed referenced project untouched', () => {
    const refPath = path.posix.join(tmp, 'tsconfig.app.json')
    fs.writeFileSync(
      refPath,
      JSON.stringify({
        compilerOptions: { target: 'ESNext', noEmit: false, composite: true },
        include: ['main.ts'],
      }),
    )
    fs.writeFileSync(path.posix.join(tmp, 'main.ts'), 'export const x = 1\n')

    const host = forceNoEmitOnSolutionBuilderHost(ts, makeHost())
    const parsed = host.getParsedCommandLine!(refPath)

    expect(parsed).toBeDefined()
    expect(parsed!.errors).toHaveLength(0)
    // a valid composite referenced project must be allowed to emit; forcing
    // noEmit here would break `tsc --build` invariants.
    expect(parsed!.options.noEmit).toBe(false)
  })

  it('returns undefined for a missing referenced project', () => {
    const host = forceNoEmitOnSolutionBuilderHost(ts, makeHost())
    expect(
      host.getParsedCommandLine!(path.posix.join(tmp, 'does-not-exist.json')),
    ).toBeUndefined()
  })

  it('forces noEmit even when the referenced project is empty', () => {
    const refPath = path.posix.join(tmp, 'tsconfig.app.json')
    fs.writeFileSync(refPath, '')

    const host = forceNoEmitOnSolutionBuilderHost(ts, makeHost())
    const parsed = host.getParsedCommandLine!(refPath)

    expect(parsed).toBeDefined()
    expect(parsed!.options.noEmit).toBe(true)
  })

  it('forces noEmit even when the referenced project is partial JSON', () => {
    const refPath = path.posix.join(tmp, 'tsconfig.app.json')
    fs.writeFileSync(refPath, '{\n  "compilerOptions": {')

    const host = forceNoEmitOnSolutionBuilderHost(ts, makeHost())
    const parsed = host.getParsedCommandLine!(refPath)

    expect(parsed).toBeDefined()
    expect(parsed!.options.noEmit).toBe(true)
  })

  it('builds a referenced project whose include resolves to only `.d.ts` files', () => {
    const leafDir = path.posix.join(tmp, 'leaf')
    fs.mkdirSync(leafDir, { recursive: true })
    fs.writeFileSync(path.posix.join(leafDir, 'types.d.ts'), 'export {}\n')
    fs.writeFileSync(
      path.posix.join(leafDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { noEmit: true, composite: false },
        include: ['./types.d.ts'],
      }),
    )

    const rootPath = path.posix.join(tmp, 'tsconfig.json')
    fs.writeFileSync(
      rootPath,
      JSON.stringify({
        files: [],
        references: [{ path: './leaf/tsconfig.json' }],
      }),
    )

    const host = forceNoEmitOnSolutionBuilderHost(ts, makeHost())
    const builder = ts.createSolutionBuilderWithWatch(host, [rootPath], {})
    expect(() => builder.build()).not.toThrow()
  })
})

describe('getTscBuildArgs', () => {
  let tmp: string
  let src: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpc-tscargs-'))
    src = path.join(tmp, 'src')
    fs.mkdirSync(src)
    fs.writeFileSync(path.join(tmp, 'tsconfig.json'), '{}')
    fs.writeFileSync(path.join(tmp, 'tsconfig.app.json'), '{}')
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('lets tsc find the project when no root or tsconfigPath is set', () => {
    expect(getTscBuildArgs({}, src)).toEqual(['--noEmit'])
    expect(getTscBuildArgs({ buildMode: true }, src)).toEqual(['-b'])
  })

  it('finds tsconfigPath in a parent of the root', () => {
    const expected = path.join('..', 'tsconfig.app.json')
    expect(getTscBuildArgs({ tsconfigPath: 'tsconfig.app.json' }, src)).toEqual(
      ['--noEmit', '-p', expected],
    )
    expect(
      getTscBuildArgs(
        { tsconfigPath: 'tsconfig.app.json', buildMode: true },
        src,
      ),
    ).toEqual(['-b', expected])
  })

  it('resolves a relative root from process.cwd()', () => {
    const root = path.relative(process.cwd(), tmp)
    expect(getTscBuildArgs({ root }, src)).toEqual([
      '--noEmit',
      '-p',
      path.join('..', 'tsconfig.json'),
    ])
  })

  it('uses build mode for a solution-style tsconfig unless disabled', () => {
    fs.writeFileSync(
      path.join(tmp, 'tsconfig.json'),
      `{
        // solution
        "files": [],
        "references": [{ "path": "./tsconfig.app.json" },],
      }`,
    )
    expect(getTscBuildArgs({}, src)).toEqual(['-b'])
    expect(getTscBuildArgs({ buildMode: false }, src)).toEqual(['--noEmit'])
  })

  it('computes the project path from the real directory of a symlinked cwd', () => {
    const deep = path.join(tmp, 'shared', 'deep')
    fs.mkdirSync(deep, { recursive: true })
    const link = path.join(tmp, 'link')
    fs.symlinkSync(deep, link, 'junction')

    expect(
      getTscBuildArgs({ tsconfigPath: 'tsconfig.app.json', root: tmp }, link),
    ).toEqual(['--noEmit', '-p', path.join('..', '..', 'tsconfig.app.json')])
    expect(
      getTscBuildArgs(
        { root: tmp, tsconfigPath: path.join('sub', 'nested', 'missing.json') },
        link,
      ),
    ).toEqual([
      '--noEmit',
      '-p',
      path.join('..', '..', 'sub', 'nested', 'missing.json'),
    ])
    expect(
      getTscBuildArgs(
        { root: tmp, tsconfigPath: 'tsconfig.app.json' },
        path.join(link, 'missing-cwd', 'nested'),
      ),
    ).toEqual([
      '--noEmit',
      '-p',
      path.join('..', '..', '..', '..', 'tsconfig.app.json'),
    ])
  })

  it('preserves a symlinked config directory without dereferencing it', () => {
    const sharedConfig = path.join(tmp, 'shared', 'config')
    fs.mkdirSync(sharedConfig, { recursive: true })
    fs.writeFileSync(path.join(sharedConfig, 'tsconfig.json'), '{}')
    fs.symlinkSync(sharedConfig, path.join(tmp, 'config'), 'junction')

    expect(
      getTscBuildArgs(
        { tsconfigPath: path.join('config', 'tsconfig.json') },
        tmp,
      ),
    ).toEqual(['--noEmit', '-p', path.join('config', 'tsconfig.json')])
    expect(
      getTscBuildArgs(
        { root: tmp, tsconfigPath: path.join('config', 'tsconfig.json') },
        src,
      ),
    ).toEqual(['--noEmit', '-p', path.join('..', 'config', 'tsconfig.json')])
  })

  it('uses `.` when the resolved project path equals cwd', () => {
    expect(getTscBuildArgs({ tsconfigPath: '.' }, src)).toEqual([
      '--noEmit',
      '-p',
      '.',
    ])
    expect(
      getTscBuildArgs({ tsconfigPath: '.', buildMode: true }, src),
    ).toEqual(['-b', '.'])
  })

  it('passes through a tsconfigPath that does not exist', () => {
    expect(getTscBuildArgs({ tsconfigPath: 'missing.json' }, src)).toEqual([
      '--noEmit',
      '-p',
      'missing.json',
    ])
    expect(
      getTscBuildArgs(
        { tsconfigPath: 'missing.json' },
        path.join(tmp, 'missing-cwd'),
      ),
    ).toEqual(['--noEmit', '-p', 'missing.json'])
  })
})
