import assert from 'node:assert'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parentPort } from 'node:worker_threads'
import type * as typescript from 'typescript'

import { Checker } from '../../Checker.js'
import { createFrame, createSnippet } from '../../codeFrame.js'
import { colorize } from '../../colors.js'
import {
  consoleLog,
  diagnosticToTerminalLog,
  ensureCall,
  type NormalizedDiagnostic,
  normalizeTsDiagnostic,
  reportDiagnostics,
  reportStatus,
  wrapCheckerSummary,
} from '../../logger.js'
import {
  type CreateDiagnostic,
  DiagnosticLevel,
  type TscConfig,
} from '../../types.js'
import {
  forceNoEmitOnSolutionBuilderHost,
  getTscBuildArgs,
  resolveBuildMode,
} from '../tscUtils.js'

const __filename = fileURLToPath(import.meta.url)
let createServeAndBuild: any

function externalCodeArgs(config: TscConfig | undefined) {
  return typeof config === 'object' && config?.runExternalCode === true
    ? ['--runExternalCode']
    : []
}

const createDiagnostic: CreateDiagnostic<'typescript'> = (pluginConfig) => {
  let terminal = true
  let currDiagnostics: NormalizedDiagnostic[] = []

  return {
    config: async ({ enableTerminal }) => {
      terminal = enableTerminal
    },
    async configureServer({ root }) {
      assert(pluginConfig.typescript, 'config.typescript should be `false`')
      const finalConfig =
        pluginConfig.typescript === true
          ? {
              root,
              tsconfigPath: 'tsconfig.json',
              typescriptPath: 'typescript',
              buildMode: undefined,
            }
          : {
              root: pluginConfig.typescript.root ?? root,
              tsconfigPath:
                pluginConfig.typescript.tsconfigPath ?? 'tsconfig.json',
              typescriptPath:
                pluginConfig.typescript.typescriptPath ?? 'typescript',
              buildMode: pluginConfig.typescript.buildMode,
            }

      let configFile: string | undefined
      const typescriptSpecifier = path.isAbsolute(finalConfig.typescriptPath)
        ? pathToFileURL(finalConfig.typescriptPath).href
        : finalConfig.typescriptPath
      const ts: typeof typescript = await import(typescriptSpecifier).then(
        (r) => r.default || r,
      )

      // TS v7 (Corsa) removed the entire ts namespace from the root import.
      // `ts.sys`, `ts.findConfigFile()`, `ts.createWatchCompilerHost()`, etc.
      // are gone. Fall back to spawning `tsc --noEmit --watch` as a child
      // process and parse its stdout for diagnostics.
      const isTsV7 = !ts.sys

      if (isTsV7) {
        const { x } = await import('tinyexec')
        const { existsSync, readFileSync } = await import('node:fs')
        const { createRequire } = await import('node:module')
        const { stripVTControlCharacters: strip } = await import('node:util')

        const tsconfigPath = path.resolve(
          finalConfig.root,
          finalConfig.tsconfigPath,
        )
        if (!existsSync(tsconfigPath)) {
          throw new Error(`Failed to find tsconfig.json: ${tsconfigPath}`)
        }

        const isBuildMode = resolveBuildMode(
          finalConfig.buildMode,
          tsconfigPath,
        )
        const args = [
          ...(isBuildMode ? ['-b'] : ['--noEmit']),
          '--watch',
          '--pretty',
          'false',
          ...externalCodeArgs(pluginConfig.typescript),
        ]
        // In build mode the project path is a positional argument to `-b`;
        // `tsc -b -p <path>` is rejected. Non-build mode uses `-p`.
        if (isBuildMode) {
          args.push(tsconfigPath)
        } else {
          args.push('-p', tsconfigPath)
        }

        let tscBin = 'tsc'
        let runWithNode = false
        try {
          const requireFromRoot = createRequire(
            path.join(finalConfig.root, 'noop.js'),
          )
          // `typescriptPath` may be a bare specifier ('typescript') or an
          // absolute path to the module entry, so resolve the entry first and
          // walk up to the nearest package.json to locate `bin/tsc`.
          const tsEntry = requireFromRoot.resolve(finalConfig.typescriptPath)
          let dir = path.dirname(tsEntry)
          while (dir !== path.dirname(dir)) {
            if (existsSync(path.join(dir, 'package.json'))) break
            dir = path.dirname(dir)
          }
          tscBin = path.join(dir, 'bin', 'tsc')
          runWithNode = existsSync(tscBin)
        } catch {}

        // Silence the child's own Node warnings (e.g. experimental-feature
        // notices) so they don't get surfaced as checker diagnostics; tsc
        // reports through stdout, stderr is reserved for real failures.
        const tscEnv = { ...process.env, NODE_NO_WARNINGS: '1' }
        const tscOptions = {
          nodeOptions: { cwd: finalConfig.root, env: tscEnv },
        }
        const tsc = runWithNode
          ? x(process.execPath, [tscBin, ...args], tscOptions)
          : x(tscBin, args, tscOptions)
        const tscProcess = tsc.process

        let logChunk = ''
        let prevReport = ''

        // Buffer partial lines across `data` chunks; tsc may split a line
        // (or a multi-line diagnostic) across chunk boundaries.
        let stdoutBuffer = ''
        // Accumulates continuation lines of a multi-line diagnostic message.
        let pendingDiag: NormalizedDiagnostic | null = null

        const flushPendingDiag = () => {
          if (!pendingDiag) return
          currDiagnostics.push(pendingDiag)
          logChunk +=
            os.EOL + diagnosticToTerminalLog(pendingDiag, 'TypeScript')
          pendingDiag = null
        }

        const handleLine = (rawLine: string) => {
          // Strip \r and timestamp prefix that tsc --watch prepends to each line
          const line = rawLine
            .replace(/\r$/, '')
            .replace(/^\d{1,2}:\d{2}:\d{2}\s+[AP]M\s+-\s+/, '')

          // Parse: "<file>(<line>,<col>): error TS<code>: <message>"
          // This is the --pretty false format; the pretty format uses
          // "<file>:<line>:<col> - error TS<code>: <message>" instead.
          const diagMatch = line.match(
            /^(.+?)\((\d+),(\d+)\): (error|warning) TS(\d+): (.+)$/,
          )
          if (diagMatch) {
            flushPendingDiag()
            const [, file, lineStr, colStr, severity, tsCode, message] =
              diagMatch
            const lineNum = +lineStr!
            const colNum = +colStr!

            // tsc outputs paths relative to its cwd (finalConfig.root);
            // resolve to absolute so readFileSync works in the worker thread
            const absFile = path.resolve(finalConfig.root, file!)

            const loc = { start: { line: lineNum, column: colNum } }
            let codeFrame: string | undefined
            let stripedCodeFrame: string | undefined
            let snippet: NormalizedDiagnostic['snippet']
            if (existsSync(absFile)) {
              try {
                const source = readFileSync(absFile, 'utf-8')
                codeFrame = createFrame(source, loc)
                stripedCodeFrame = strip(codeFrame)
                snippet = createSnippet(source, loc, absFile)
              } catch {}
            }

            pendingDiag = {
              message: `TS${tsCode}: ${message}`,
              code: `TS${tsCode}`,
              conclusion: '',
              id: absFile,
              checker: 'TypeScript',
              codeFrame,
              stripedCodeFrame,
              snippet,
              loc,
              level:
                severity === 'warning'
                  ? DiagnosticLevel.Warning
                  : DiagnosticLevel.Error,
            }
            return
          }

          // Parse: "Found X errors." or "Found X errors. Watching for file changes."
          if (/File change detected/.test(line)) {
            reportStatus('checking')
            return
          }

          const summaryMatch = line.match(/Found (\d+) errors?\./)
          if (summaryMatch) {
            flushPendingDiag()
            const errorCount = +summaryMatch[1]!
            reportDiagnostics(currDiagnostics)
            // Capture logChunk before resetting; ensureCall defers via setTimeout
            const capturedLogChunk = logChunk
            ensureCall(() => {
              if (terminal) {
                const color = errorCount > 0 ? 'red' : 'green'
                const report = colorize(
                  color,
                  (errorCount > 0 ? capturedLogChunk : '') +
                    os.EOL +
                    wrapCheckerSummary(
                      'TypeScript',
                      errorCount > 0
                        ? `Found ${errorCount} error(s)`
                        : 'No errors',
                    ),
                )
                // One edit can reach the watcher as several events, and tsc
                // then compiles and reports again with the same result.
                if (report === prevReport) return
                prevReport = report
                consoleLog(report, errorCount > 0 ? 'error' : 'info')
              }
            })
            logChunk = ''
            currDiagnostics = []
            return
          }

          // A non-empty, non-summary line while a diagnostic is open is a
          // continuation of its (multi-line) message.
          if (pendingDiag && line.trim() !== '') {
            pendingDiag.message += os.EOL + line
          }
        }

        assert(
          tscProcess?.stdout && tscProcess.stderr,
          'tsc was spawned without pipes for its output',
        )

        tscProcess.stdout.on('data', (chunk: Buffer) => {
          stdoutBuffer += chunk.toString()
          const lines = stdoutBuffer.split('\n')
          stdoutBuffer = lines.pop() ?? ''
          for (const rawLine of lines) handleLine(rawLine)
        })

        tscProcess.stderr.on('data', (chunk: Buffer) => {
          consoleLog(colorize('red', chunk.toString()), 'error')
        })

        tscProcess.on('error', (err: Error) => {
          consoleLog(
            colorize('red', `TypeScript checker failed: ${err.message}`),
            'error',
          )
          reportStatus('failed', err)
        })

        const killTsc = () => {
          tsc.kill()
        }
        parentPort?.on('close', killTsc)
        process.on('exit', killTsc)

        return
      }

      configFile = ts.findConfigFile(
        finalConfig.root,
        ts.sys.fileExists,
        finalConfig.tsconfigPath,
      )

      if (configFile === undefined) {
        throw Error(
          `Failed to find a valid tsconfig.json: ${finalConfig.tsconfigPath} at ${finalConfig.root} is not a valid tsconfig`,
        )
      }

      let logChunk = ''
      let prevReport = ''

      // https://github.com/microsoft/TypeScript/blob/a545ab1ac2cb24ff3b1aaf0bfbfb62c499742ac2/src/compiler/watch.ts#L12-L28
      const reportDiagnostic = (diagnostic: typescript.Diagnostic) => {
        const normalizedDiagnostic = normalizeTsDiagnostic(diagnostic)
        if (normalizedDiagnostic === null) {
          return
        }

        currDiagnostics.push(normalizedDiagnostic)
        logChunk +=
          os.EOL + diagnosticToTerminalLog(normalizedDiagnostic, 'TypeScript')
      }

      const reportWatchStatusChanged: typescript.WatchStatusReporter = (
        diagnostic,
        _newLine,
        _options,
        errorCount,
        // eslint-disable-next-line max-params
      ) => {
        if (diagnostic.code === 6031) return
        // https://github.com/microsoft/TypeScript/issues/32542
        // https://github.com/microsoft/TypeScript/blob/dc237b317ed4bbccd043ddda802ffde00362a387/src/compiler/diagnosticMessages.json#L4086-L4088
        switch (diagnostic.code) {
          case 6031:
          case 6032:
            // clear current error and use the newer errors
            logChunk = ''
            // currErr = null
            currDiagnostics = []
            reportStatus('checking')
            return
          case 6193: // 1 Error
          case 6194: // 0 errors or 2+ errors
            reportDiagnostics(currDiagnostics)
        }

        ensureCall(() => {
          if (errorCount === 0) {
            logChunk = ''
          }

          if (terminal) {
            const color = errorCount && errorCount > 0 ? 'red' : 'green'
            const report = colorize(
              color,
              logChunk +
                os.EOL +
                wrapCheckerSummary(
                  'TypeScript',
                  diagnostic.messageText.toString(),
                ),
            )
            if (report === prevReport) return
            prevReport = report
            consoleLog(report, errorCount ? 'error' : 'info')
          }
        })
      }

      // https://github.com/microsoft/TypeScript/issues/32385
      // https://github.com/microsoft/TypeScript/pull/33082/files
      const createProgram = ts.createEmitAndSemanticDiagnosticsBuilderProgram

      if (resolveBuildMode(finalConfig.buildMode, configFile)) {
        const host = forceNoEmitOnSolutionBuilderHost(
          ts,
          ts.createSolutionBuilderWithWatchHost(
            ts.sys,
            createProgram,
            reportDiagnostic,
            undefined,
            reportWatchStatusChanged,
          ),
        )

        ts.createSolutionBuilderWithWatch(host, [configFile], {}).build()
      } else {
        const host = ts.createWatchCompilerHost(
          configFile,
          { noEmit: true },
          ts.sys,
          createProgram,
          reportDiagnostic,
          reportWatchStatusChanged,
        )

        ts.createWatchProgram(host)
      }
    },
  }
}

export class TscChecker extends Checker<'typescript'> {
  public constructor() {
    super({
      name: 'typescript',
      absFilePath: __filename,
      build: {
        buildBin: (config, { root }) => [
          'tsc',
          [
            ...getTscBuildArgs(
              typeof config.typescript === 'object' ? config.typescript : {},
              root,
            ),
            ...externalCodeArgs(config.typescript),
          ],
        ],
      },
      createDiagnostic,
    })
  }

  public init() {
    const _createServeAndBuild = super.initMainThread()
    createServeAndBuild = _createServeAndBuild
    super.initWorkerThread()
  }
}

export { createServeAndBuild }

const tscChecker = new TscChecker()
tscChecker.prepare()
tscChecker.init()
