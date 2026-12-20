import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'vite'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { checker } from '../dist/main.js'
import {
  emitFileChange,
  isWithinPath,
  type LintWatcher,
  watchLintTargets,
} from '../src/checkers/_shared/lintWatcher'

describe('watchLintTargets', () => {
  const root = path.resolve('/project')
  let watcher: LintWatcher | undefined

  afterEach(() => {
    watcher?.close()
    watcher = undefined
  })

  function startWatching(options?: {
    target?: string | string[]
    ignored?: (p: string) => boolean
  }) {
    const changed: string[] = []
    const unlinked: string[] = []
    watcher = watchLintTargets(options?.target ?? root, {
      root,
      ignored: options?.ignored,
      onChange: (p) => changed.push(p),
      onUnlink: (p) => unlinked.push(p),
    })
    return { changed, unlinked }
  }

  it('reports added, changed and removed files with absolute paths', () => {
    const { changed, unlinked } = startWatching()

    const added = path.join(root, 'src', 'added.js')
    const existing = path.join(root, 'src', 'existing.js')

    emitFileChange({ event: 'add', file: added })
    emitFileChange({ event: 'change', file: existing })
    emitFileChange({ event: 'unlink', file: added })

    expect(changed).toEqual([added, existing])
    expect(unlinked).toEqual([added])
  })

  it('filters events to configured directory and single-file targets', () => {
    const singleFile = path.join(root, 'config.js')
    const { changed, unlinked } = startWatching({
      target: ['lib', 'config.js'],
    })

    const libFile = path.join(root, 'lib', 'util.js')
    const libSibling = path.join(root, 'lib-extra', 'util.js')
    const srcFile = path.join(root, 'src', 'other.js')

    emitFileChange({ event: 'add', file: libFile })
    emitFileChange({ event: 'add', file: libSibling })
    emitFileChange({ event: 'add', file: srcFile })
    emitFileChange({ event: 'change', file: singleFile })
    emitFileChange({ event: 'unlink', file: singleFile })

    expect(changed).toEqual([libFile, singleFile])
    expect(unlinked).toEqual([singleFile])
  })

  it('never reports files under .git or node_modules', () => {
    const { changed, unlinked } = startWatching()

    const gitLock = path.join(root, '.git', 'index.lock')
    const dependency = path.join(root, 'node_modules', 'dep', 'index.js')
    const marker = path.join(root, 'src', 'marker.js')

    emitFileChange({ event: 'change', file: gitLock })
    emitFileChange({ event: 'add', file: dependency })
    emitFileChange({ event: 'unlink', file: dependency })
    emitFileChange({ event: 'add', file: marker })

    expect(changed).toEqual([marker])
    expect(unlinked).toEqual([])
  })

  it('applies custom ignore matchers', () => {
    const { changed, unlinked } = startWatching({
      ignored: (p) => p.endsWith('.css'),
    })

    const style = path.join(root, 'src', 'style.css')
    const marker = path.join(root, 'src', 'marker.js')

    emitFileChange({ event: 'add', file: style })
    emitFileChange({ event: 'unlink', file: style })
    emitFileChange({ event: 'add', file: marker })

    expect(changed).toEqual([marker])
    expect(unlinked).toEqual([])
  })

  it('stops reporting changes after close()', () => {
    const { changed } = startWatching()

    watcher!.close()
    watcher = undefined

    emitFileChange({
      event: 'change',
      file: path.join(root, 'src', 'after-close.js'),
    })
    expect(changed).toEqual([])
  })
})

describe('isWithinPath', () => {
  it('matches exact paths and descendants without matching sibling prefixes', () => {
    const dir = path.resolve('/project/src')
    expect(isWithinPath(dir, dir)).toBe(true)
    expect(isWithinPath(path.join(dir, 'a.ts'), dir)).toBe(true)
    expect(isWithinPath(path.resolve('/project/src-other/a.ts'), dir)).toBe(
      false,
    )
  })
})

describe('server.watcher integration', () => {
  it('watches an external watchPath via Vite server.watcher', async () => {
    const workspace = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'vpc-external-watch-')),
    )
    const viteRoot = path.join(workspace, 'app')
    const shared = path.join(workspace, 'shared')
    fs.mkdirSync(viteRoot)
    fs.mkdirSync(shared)
    const file = path.join(shared, 'style.css')
    fs.writeFileSync(file, 'a { color: red; }\n')

    const plugin = checker({
      stylelint: {
        lintCommand: 'stylelint "../shared/**/*.css"',
        watchPath: '../shared',
        dev: {
          debounceMs: 20,
          overrideConfig: {
            config: {
              rules: {
                'block-no-empty': true,
              },
            },
          },
        },
      },
      terminal: false,
      overlay: false,
    })
    const server = await createServer({
      configFile: false,
      root: viteRoot,
      logLevel: 'silent',
      server: {
        middlewareMode: true,
        ws: false,
        watch: { usePolling: true, interval: 20 },
      },
      plugins: [plugin],
    })

    try {
      await vi.waitFor(
        () => {
          expect(plugin.api!.getState()[0]?.status).toBe('idle')
          expect(server.watcher.getWatched()[shared]).toContain('style.css')
        },
        { timeout: 15_000 },
      )

      fs.writeFileSync(file, 'a {}\n')
      await vi.waitFor(
        () => {
          expect(
            plugin
              .api!.getState()[0]
              ?.diagnostics.some(
                (d) => d.file === file && d.code === 'block-no-empty',
              ),
          ).toBe(true)
        },
        { timeout: 15_000 },
      )

      fs.rmSync(file)
      await vi.waitFor(
        () => {
          expect(plugin.api!.getState()[0]?.diagnostics).toEqual([])
        },
        { timeout: 15_000 },
      )
    } finally {
      await server.close()
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  }, 20_000)
})
