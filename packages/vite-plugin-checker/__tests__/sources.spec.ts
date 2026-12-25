import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

import { normalizePath } from '../src/sources'

describe('normalizePath', () => {
  it('resolves relative paths against cwd', () => {
    const cwd = path.resolve('project')
    expect(normalizePath('src/a.js', cwd)).toBe(path.join(cwd, 'src', 'a.js'))
  })

  it('converts file:// URLs to paths', () => {
    const file = path.resolve('project', 'index.js')
    expect(normalizePath(pathToFileURL(file).href, process.cwd())).toBe(file)
  })

  it('decodes percent-encoded file:// URLs', () => {
    const file = path.resolve('project', 'ž x.js')
    const url = pathToFileURL(file).href
    expect(url).toContain('%')
    expect(normalizePath(url, process.cwd())).toBe(file)
  })

  it.runIf(process.platform === 'win32')(
    'keeps the drive letter of Windows file:// URLs',
    () => {
      expect(normalizePath('file:///C:/project/index.js', 'C:\\cwd')).toBe(
        'C:\\project\\index.js',
      )
    },
  )
})
