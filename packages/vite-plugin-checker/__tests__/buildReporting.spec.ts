import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execa } from 'execa'
import { expect, it } from 'vitest'

const distMain = pathToFileURL(
  path.resolve('packages/vite-plugin-checker/dist/main.js'),
).href
const viteEntry = import.meta.resolve('vite')

it.each([
  ['default', undefined, false, true],
  ['report only', 'warn', true, true],
  ['disabled', false, true, false],
] as const)(
  'handles TypeScript errors in %s mode',
  async (_, enableBuild, succeeds, reports) => {
    const root = mkdtempSync(path.join(tmpdir(), 'vpc-build-reporting-'))
    try {
      writeFileSync(
        path.join(root, 'index.html'),
        '<script type="module" src="/main.ts"></script>',
      )
      writeFileSync(
        path.join(root, 'main.ts'),
        'const count: number = "bad"\nconsole.log(count)\n',
      )
      writeFileSync(
        path.join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'ESNext',
            moduleResolution: 'Bundler',
            target: 'ESNext',
            strict: true,
          },
          include: ['main.ts'],
        }),
      )
      const script = path.join(root, 'build.mjs')
      writeFileSync(
        script,
        `
        import { build } from ${JSON.stringify(viteEntry)}
        import { checker } from ${JSON.stringify(distMain)}
        await build({
          configFile: false,
          root: ${JSON.stringify(root)},
          plugins: [checker({ typescript: true, enableBuild: ${JSON.stringify(enableBuild)} })],
        })
      `,
      )
      const { exitCode, all } = await execa(process.execPath, [script], {
        all: true,
        reject: false,
        timeout: 15_000,
      })
      if (succeeds) {
        expect(exitCode, all).toBe(0)
        expect(existsSync(path.join(root, 'dist', 'index.html'))).toBe(true)
      } else {
        expect(exitCode, all).not.toBe(0)
      }
      if (reports) {
        expect(all).toContain('TS2322')
      } else {
        expect(all).not.toContain('TS2322')
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
