import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

import { normalizePath } from '../src/sources'

describe('normalizePath', () => {
  const cwd = path.resolve('cwd')
  const project = path.resolve('project')

  it('returns empty paths unchanged', () => {
    expect(normalizePath('', cwd)).toBe('')
  })

  it('resolves relative paths and normalizes absolute paths without decoding', () => {
    expect(normalizePath('src/a%20b.js', cwd)).toBe(
      path.join(cwd, 'src', 'a%20b.js'),
    )
    expect(normalizePath(`${project}/src/./a.js`, cwd)).toBe(
      path.join(project, 'src', 'a.js'),
    )
  })

  it.each(['index.js', 'ž x.js', 'a#b%c.js'])(
    'converts file:// URL for %s',
    (name) => {
      const file = path.join(project, name)
      expect(normalizePath(pathToFileURL(file).href, cwd)).toBe(file)
    },
  )

  it('falls back to resolving malformed file:// URLs without throwing', () => {
    expect(normalizePath('file:///bad%ZZ.js', cwd)).toBe(
      path.resolve(cwd, 'file:///bad%ZZ.js'),
    )
  })

  it.runIf(process.platform === 'win32')(
    'keeps the drive letter of Windows file:// URLs',
    () => {
      expect(normalizePath('file:///C:/project/%C5%BE%20x.js', 'D:\\cwd')).toBe(
        'C:\\project\\ž x.js',
      )
    },
  )
})
