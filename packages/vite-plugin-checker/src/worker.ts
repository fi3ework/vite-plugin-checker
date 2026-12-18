import { parentPort, Worker, workerData } from 'node:worker_threads'
import type { ConfigEnv } from 'vite'
import { emitFileChange } from './checkers/_shared/lintWatcher.js'
import { colorize, setTerminalColors } from './colors.js'
import { consoleLog, reportStatus, setTerminalHyperlinks } from './logger.js'
import type {
  BuildCheckBin,
  BuildInCheckers,
  CheckerDiagnostic,
  ConfigAction,
  ConfigureServeChecker,
  ConfigureServerAction,
  FileChangeAction,
  ServeAndBuildChecker,
  ServeChecker,
  SharedConfig,
} from './types.js'
import { ACTION_TYPES } from './types.js'

interface WorkerScriptOptions {
  absFilename: string
  buildBin: BuildCheckBin
  serverChecker: ServeChecker
}

export interface Script<T> {
  mainScript: () => (
    config: T & SharedConfig,
    env: ConfigEnv,
  ) => ServeAndBuildChecker
  workerScript: () => void
}

export function createScript<T extends Partial<BuildInCheckers>>({
  absFilename,
  buildBin,
  serverChecker,
}: WorkerScriptOptions): Script<T> {
  type CheckerConfig = T & SharedConfig

  return {
    mainScript: () => {
      // initialized in main thread
      const createWorker = (
        checkerConfig: CheckerConfig,
        env: ConfigEnv,
      ): ConfigureServeChecker => {
        const isBuild = env.command === 'build'
        const worker = new Worker(absFilename, {
          workerData: { env, checkerConfig, isCheckerWorker: true },
        })

        if (!isBuild) {
          worker.unref()
        }

        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
        return {
          worker,
          config: (config) => {
            if (isBuild) return // just run the command

            const configAction: ConfigAction = {
              type: ACTION_TYPES.config,
              payload: config,
            }
            worker.postMessage(configAction)
          },
          configureServer: (serverConfig) => {
            const configureServerAction: ConfigureServerAction = {
              type: ACTION_TYPES.configureServer,
              payload: serverConfig,
            }

            worker.postMessage(configureServerAction)
          },
        }
      }

      return (config, env) => {
        return {
          serve: createWorker(config, env),
          build: { buildBin },
        }
      }
    },
    workerScript: () => {
      // runs in worker thread
      let diagnostic: CheckerDiagnostic | null = null
      if (!parentPort)
        throw Error('should have parentPort as file runs in worker thread')
      const isBuild = workerData.env.command === 'build'
      // only run bin command and do not listen message in build mode

      const port = parentPort.on(
        'message',
        (action: ConfigAction | ConfigureServerAction | FileChangeAction) => {
          switch (action.type) {
            case ACTION_TYPES.config: {
              setTerminalColors(action.payload.terminalColors)
              setTerminalHyperlinks(action.payload.terminalHyperlinks)
              const checkerConfig: T & SharedConfig = workerData.checkerConfig
              diagnostic = serverChecker.createDiagnostic(checkerConfig)
              diagnostic.config(action.payload)
              break
            }
            case ACTION_TYPES.configureServer: {
              if (!diagnostic)
                throw Error(
                  'diagnostic should be initialized in `config` hook of Vite',
                )
              const target = diagnostic
              ;(async () => target.configureServer(action.payload))().catch(
                (error) => {
                  consoleLog(
                    colorize(
                      'red',
                      error instanceof Error
                        ? (error.stack ?? error.message)
                        : String(error),
                    ),
                    'error',
                  )
                  reportStatus('failed', error)
                },
              )
              break
            }
            case ACTION_TYPES.fileChange: {
              emitFileChange(action.payload)
              break
            }
          }
        },
      )

      if (isBuild) {
        port.unref()
      }
    },
  }
}
