import { EventEmitter } from 'node:events'
import path from 'node:path'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest'

import {
  OVERLAY_ENTRY_PATH,
  OVERLAY_PATH,
  wrapVirtualPrefix,
} from '../src/client'
import { createHub } from '../src/hub'
import { checker } from '../src/main'
import {
  EVENT_HELLO,
  EVENT_SNAPSHOT,
  EVENT_STATUS,
  EVENT_UPDATE,
} from '../src/protocol'
import {
  ACTION_TYPES,
  DiagnosticLevel,
  type DiagnosticRecord,
  type UserPluginConfig,
} from '../src/types'

const { execMock, buildBinMock, configureServerMock, workers } = vi.hoisted(
  () => ({
    execMock: vi.fn(),
    buildBinMock: vi.fn(() => ['tsc', ['--noEmit']] as const),
    configureServerMock: vi.fn(),
    workers: [] as (import('node:events').EventEmitter & {
      postMessage: ReturnType<typeof vi.fn>
      terminate: ReturnType<typeof vi.fn>
    })[],
  }),
)

vi.mock('tinyexec', () => ({ x: execMock }))

vi.mock('../src/checkers/typescript/main', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    createServeAndBuild: () => {
      const worker = Object.assign(new EventEmitter(), {
        postMessage: vi.fn(),
        terminate: vi.fn(async () => {}),
      })
      workers.push(worker)
      return {
        serve: {
          config: vi.fn(),
          configureServer: configureServerMock,
          worker,
        },
        build: { buildBin: buildBinMock },
      }
    },
  }
})

interface FilteredHook {
  filter: { id: RegExp }
  handler: (id: string) => unknown
}

function getHook(name: 'resolveId' | 'load') {
  return checker({})[name] as unknown as FilteredHook
}

const runtimeIds = [OVERLAY_PATH, OVERLAY_ENTRY_PATH] as const

const unrelatedIds = [
  '/src/main.js',
  `${OVERLAY_PATH}?import`,
  `/foo${OVERLAY_ENTRY_PATH}.js`,
  '/@vite-plugin-checker-runtime-entry',
]

describe('resolveId', () => {
  const hook = getHook('resolveId')

  it('resolves runtime ids to virtual ids', () => {
    for (const id of runtimeIds) {
      expect(hook.filter.id.test(id)).toBe(true)
      expect(hook.handler(id)).toBe(wrapVirtualPrefix(id))
    }
  })

  it('ignores other ids when the filter is not applied', () => {
    for (const id of unrelatedIds) {
      expect(hook.filter.id.test(id)).toBe(false)
      expect(hook.handler(id)).toBeUndefined()
    }
  })
})

describe('load', () => {
  const hook = getHook('load')

  it('matches only the virtual runtime ids', () => {
    for (const id of runtimeIds) {
      expect(hook.filter.id.test(wrapVirtualPrefix(id))).toBe(true)
    }
    for (const id of unrelatedIds) {
      expect(hook.filter.id.test(id)).toBe(false)
      expect(hook.handler(id)).toBeUndefined()
    }
  })

  it('mounts the overlay with the resolved options', async () => {
    const plugin = checker({
      overlay: { position: 'tr', initialIsOpen: 'error' },
    }) as any
    await plugin.config({}, { command: 'serve', mode: 'development' })
    plugin.configResolved({
      root: '/project',
      base: '/app/',
      command: 'serve',
      logger: {},
      server: {},
      build: { watch: null },
    })

    expect(
      plugin.load.handler(wrapVirtualPrefix(OVERLAY_ENTRY_PATH)),
    ).toContain(
      JSON.stringify({
        uiUrl: '/app/__checker/',
        badge: 'auto',
        initialIsOpen: 'error',
        position: 'tr',
      }),
    )
  })
})

describe('devtools', () => {
  function setupDevTools(userConfig: UserPluginConfig, mode = 'dev') {
    const dock = { update: vi.fn() }
    const ctx = {
      mode,
      docks: { register: vi.fn(() => dock) },
      messages: { add: vi.fn(), update: vi.fn(), remove: vi.fn() },
    }
    const plugin = checker(userConfig) as any
    plugin.devtools.setup(ctx)
    return { register: ctx.docks.register, dock, plugin }
  }

  const entryPosition = (plugin: any) =>
    JSON.parse(
      plugin.load
        .handler(wrapVirtualPrefix(OVERLAY_ENTRY_PATH))
        .match(/const options = (.*);/)[1],
    ).position

  it('registers the Checker dock in dev', () => {
    expect(setupDevTools({}).register).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'vite-plugin-checker', type: 'iframe' }),
    )
  })

  it('moves the badge to the bottom right unless a position is set', () => {
    expect(entryPosition(checker({}))).toBe('bl')
    expect(entryPosition(setupDevTools({}).plugin)).toBe('br')
    expect(
      entryPosition(setupDevTools({ overlay: { position: 'tl' } }).plugin),
    ).toBe('tl')
  })

  it('does not register the dock in build mode or when disabled', () => {
    expect(setupDevTools({}, 'build').register).not.toHaveBeenCalled()
    expect(
      setupDevTools({ overlay: { devtools: false } }).register,
    ).not.toHaveBeenCalled()
    expect(setupDevTools({ overlay: false }).register).not.toHaveBeenCalled()
  })

  it('hides the dock while an integration claims DevTools', () => {
    const { dock, plugin } = setupDevTools({})

    const releaseA = plugin.api.claimDevTools('nuxt')
    const releaseB = plugin.api.claimDevTools('nuxt')
    releaseA()
    releaseA()
    expect(dock.update.mock.calls).toEqual([[{ when: 'false' }]])

    releaseB()
    expect(dock.update).toHaveBeenLastCalledWith({ when: undefined })
  })

  it('keeps the dock when DevTools is enabled explicitly', () => {
    const { dock, plugin } = setupDevTools({ overlay: { devtools: true } })
    plugin.api.claimDevTools('nuxt')
    expect(dock.update).not.toHaveBeenCalled()
  })

  it('keeps indicator and DevTools claims independent', () => {
    const { dock, plugin } = setupDevTools({})
    const releaseIndicator = plugin.api.claimIndicator('nuxt')
    expect(dock.update).not.toHaveBeenCalled()

    const releaseDevTools = plugin.api.claimDevTools('nuxt')
    releaseIndicator()
    expect(dock.update.mock.calls).toEqual([[{ when: 'false' }]])

    releaseDevTools()
    expect(dock.update).toHaveBeenLastCalledWith({ when: undefined })
  })
})

describe('build mode', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    execMock.mockReset()
    execMock.mockResolvedValue({ exitCode: 0 })
    buildBinMock.mockClear()
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never)
  })

  afterEach(() => {
    exitSpy.mockRestore()
  })

  async function startBuild(
    userConfig: UserPluginConfig,
    viteRoot = '/project',
    watch = false,
  ) {
    const plugin = checker(userConfig) as any
    await plugin.config({}, { command: 'build', mode: 'production' })
    plugin.configResolved({
      root: viteRoot,
      base: '/',
      command: 'build',
      isProduction: true,
      logger: {},
      server: {},
      build: { watch: watch ? {} : null },
    })
    plugin.buildStart()
    return plugin
  }

  async function runBuild(
    userConfig: UserPluginConfig,
    viteRoot = '/project',
    watch = false,
  ) {
    const plugin = await startBuild(userConfig, viteRoot, watch)
    await plugin.buildEnd()
  }

  it('runs checkers from the Vite root', async () => {
    await runBuild({ typescript: true }, '/monorepo/packages/app')

    expect(buildBinMock).toHaveBeenCalledWith(expect.anything(), {
      root: '/monorepo/packages/app',
    })
    expect(execMock).toHaveBeenCalledWith('tsc', ['--noEmit'], {
      nodeOptions: expect.objectContaining({ cwd: '/monorepo/packages/app' }),
    })
  })

  it('prefers the plugin root option over the Vite root', async () => {
    await runBuild(
      { typescript: true, root: '/monorepo' },
      '/monorepo/packages/app',
    )

    expect(buildBinMock).toHaveBeenCalledWith(expect.anything(), {
      root: '/monorepo',
    })
    expect(execMock).toHaveBeenCalledWith('tsc', ['--noEmit'], {
      nodeOptions: expect.objectContaining({ cwd: '/monorepo' }),
    })
  })

  it('falls back to node_modules/.bin from the working directory', async () => {
    await runBuild({ typescript: true }, '/monorepo/packages/app')

    const { env } = execMock.mock.calls[0]![2].nodeOptions
    const key = Object.keys(env).find((k) => /^path$/i.test(k))!
    const entries = env[key].split(path.delimiter)
    expect(entries[0]).toBe(path.join(process.cwd(), 'node_modules', '.bin'))
    expect(entries).toContain(
      path.join(path.parse(process.cwd()).root, 'node_modules', '.bin'),
    )
    expect(env[key].endsWith(process.env[key]!)).toBe(true)
  })

  it.each([
    ['default', undefined, true, 2],
    ['true', true, true, 2],
    ['warn', 'warn', true, undefined],
    ['false', false, false, undefined],
  ] as const)(
    'handles checker failure when enableBuild is %s',
    async (_, enableBuild, spawns, expectedExitCode) => {
      execMock.mockResolvedValue({ exitCode: 2 })

      await runBuild({ typescript: true, enableBuild })

      expect(execMock).toHaveBeenCalledTimes(spawns ? 1 : 0)
      if (spawns) {
        expect(execMock).toHaveBeenCalledWith('tsc', ['--noEmit'], {
          nodeOptions: expect.objectContaining({ stdio: 'inherit' }),
        })
      }
      if (expectedExitCode !== undefined) {
        expect(exitSpy).toHaveBeenCalledWith(expectedExitCode)
      } else {
        expect(exitSpy).not.toHaveBeenCalled()
      }
    },
  )

  it.each([
    ['a signal', 'SIGKILL', 'tsc: terminated by SIGKILL'],
    ['an unknown reason', null, 'tsc: terminated without an exit code'],
  ] as const)(
    'fails the build when a checker is terminated by %s',
    async (_, signalCode, message) => {
      const errorSpy = vi.spyOn(console, 'error').mockReturnValue()
      onTestFinished(() => errorSpy.mockRestore())
      execMock.mockReturnValue(
        Object.assign(Promise.resolve({ exitCode: undefined }), { signalCode }),
      )

      await runBuild({ typescript: true })

      expect(exitSpy).toHaveBeenCalledWith(1)
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(message))
    },
  )

  it('does not exit on checker failure in build watch mode', async () => {
    execMock.mockResolvedValue({ exitCode: 2 })

    await runBuild({ typescript: true }, '/project', true)

    expect(execMock).toHaveBeenCalledOnce()
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('waits for checkers to finish in buildEnd when enableBuild is warn', async () => {
    let resolveExec!: (value: { exitCode: number }) => void
    execMock.mockReturnValue(
      new Promise((resolve) => {
        resolveExec = resolve
      }),
    )

    const plugin = await startBuild({ typescript: true, enableBuild: 'warn' })
    let finished = false
    const endPromise = plugin.buildEnd().then(() => {
      finished = true
    })

    await Promise.resolve()
    expect(finished).toBe(false)

    resolveExec({ exitCode: 2 })
    await endPromise
    expect(finished).toBe(true)
    expect(exitSpy).not.toHaveBeenCalled()
  })
})

describe('serve mode with NODE_ENV=production', () => {
  beforeEach(() => {
    execMock.mockReset()
    execMock.mockResolvedValue({ exitCode: 0 })
    buildBinMock.mockClear()
  })

  async function runServe(userConfig: UserPluginConfig) {
    const plugin = checker(userConfig) as any
    await plugin.config({}, { command: 'serve', mode: 'production' })
    plugin.configResolved({
      root: '/project',
      base: '/',
      command: 'serve',
      isProduction: true,
      logger: {},
      server: {},
      build: { watch: null },
    })
    return plugin
  }

  it('does not run build checkers and still injects the overlay', async () => {
    const plugin = await runServe({ typescript: true })

    plugin.buildStart()
    expect(execMock).not.toHaveBeenCalled()

    const code = plugin.transform.handler('', clientEntry)
    expect(code).toContain(`import("${OVERLAY_ENTRY_PATH}")`)
  })
})

const clientEntry = '/project/node_modules/vite/dist/client/client.mjs'

describe('transform', () => {
  const clientEntries = [
    clientEntry,
    '/project/node_modules/.pnpm/vite@8.0.0/node_modules/vite/dist/client/client.mjs',
    '/project/node_modules/rolldown-vite/dist/client/client.mjs',
    'C:\\project\\node_modules\\vite\\dist\\client\\client.mjs',
  ]

  it('injects the runtime entry into the Vite client in serve mode', async () => {
    const plugin = checker({}) as any
    await plugin.config({}, { command: 'serve', mode: 'development' })

    for (const id of clientEntries) {
      expect(plugin.transform.filter.id.test(id)).toBe(true)
      const code = plugin.transform.handler('client();', id)
      expect(code).toMatch(/^client\(\);\n/)
      expect(code).toContain(`import("${OVERLAY_ENTRY_PATH}")`)
      expect(code).toContain('typeof document !== "undefined"')
      expect(code).toContain('!globalThis.__VITE_PLUGIN_CHECKER_PAGE__')
    }
  })

  it('ignores other modules', async () => {
    const plugin = checker({}) as any
    await plugin.config({}, { command: 'serve', mode: 'development' })

    for (const id of [
      '/project/src/main.ts',
      '/project/node_modules/vite/dist/client/env.mjs',
      '/project/node_modules/not-vite/dist/client/client.mjs',
    ]) {
      expect(plugin.transform.filter.id.test(id)).toBe(false)
      expect(plugin.transform.handler('', id)).toBeUndefined()
    }
  })

  it('does not inject when the overlay is disabled', async () => {
    const plugin = checker({ overlay: false }) as any
    await plugin.config({}, { command: 'serve', mode: 'development' })

    expect(plugin.transform.handler('', clientEntry)).toBeUndefined()
  })

  it('does not inject in build mode', async () => {
    const plugin = checker({}) as any
    await plugin.config({}, { command: 'build', mode: 'production' })

    expect(plugin.transform.handler('', clientEntry)).toBeUndefined()
  })
})

describe('dev server state', () => {
  const root = path.resolve('/project')
  const file = path.join(root, 'src', 'main.ts')
  const record: DiagnosticRecord = {
    message: `Type 'number' is not assignable to type 'string'.`,
    stack: '',
    id: file,
    checkerId: 'TypeScript',
    level: DiagnosticLevel.Error,
    loc: { file, line: 1, column: 7 },
    code: 'TS2322',
  }

  async function serve(userConfig: UserPluginConfig = { typescript: true }) {
    const plugin = checker(userConfig) as any
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
    await plugin.config({}, { command: 'serve', mode: 'development' })
    plugin.configResolved({
      root,
      base: '/app/',
      command: 'serve',
      isProduction: false,
      logger,
      server: { origin: undefined },
      build: { watch: null },
    })

    const handlers = new Map<string, (...args: any[]) => void>()
    const ws = {
      on: vi.fn((event: string, handler: (...args: any[]) => void) => {
        handlers.set(event, handler)
      }),
      send: vi.fn(),
    }
    const middlewares = { use: vi.fn() }
    plugin.configureServer({
      watcher: new EventEmitter(),
      ws,
      middlewares,
      config: { root, base: '/app/' },
    })

    return {
      api: plugin.api as import('../src/protocol').CheckerApi,
      ws,
      middlewares,
      handlers,
      logger,
      worker: workers.at(-1)!,
    }
  }

  const sent = (ws: { send: ReturnType<typeof vi.fn> }, event: string) =>
    ws.send.mock.calls
      .filter(([name]) => name === event)
      .map(([, data]) => data)

  it('exposes the api before a dev server exists', () => {
    const { api } = checker({ typescript: true })

    expect(api!.protocol).toBe(1)
    expect(api!.getState()).toEqual([])
    expect(api!.getUiUrl()).toBe('/__checker/')
  })

  it('publishes worker diagnostics through the api and the HMR channel', async () => {
    const { api, ws, worker } = await serve()
    const events: unknown[] = []
    api.subscribe((event) => events.push(event))

    expect(api.getState()[0]).toMatchObject({
      id: 'typescript',
      label: 'TypeScript',
      status: 'starting',
    })

    worker.emit('message', {
      type: ACTION_TYPES.diagnostics,
      payload: [record],
    })

    const [state] = api.getState()
    expect(state).toMatchObject({ status: 'idle' })
    expect(state!.diagnostics).toEqual([
      expect.objectContaining({
        checkerId: 'typescript',
        code: 'TS2322',
        displayFile: 'src/main.ts',
        line: 1,
        column: 7,
      }),
    ])
    expect(events.map((e: any) => e.type)).toEqual(['update', 'status'])
    expect(sent(ws, EVENT_UPDATE)).toEqual([
      { checkerId: 'typescript', files: { [file]: state!.diagnostics } },
    ])
    expect(sent(ws, EVENT_STATUS).at(-1)).toMatchObject({
      checkerId: 'typescript',
      status: 'idle',
    })
  })

  it('answers a client hello with a snapshot', async () => {
    const { handlers, worker } = await serve()
    worker.emit('message', {
      type: ACTION_TYPES.diagnostics,
      payload: [record],
    })

    const client = { send: vi.fn() }
    handlers.get(EVENT_HELLO)!({ protocol: 1 }, client)

    expect(client.send).toHaveBeenCalledWith(EVENT_SNAPSHOT, {
      protocol: 1,
      checkers: [expect.objectContaining({ id: 'typescript' })],
      indicatorClaimed: false,
    })
  })

  it('broadcasts indicator claims only when the claimed state flips', async () => {
    const { api, ws } = await serve()

    const releaseA = api.claimIndicator('my-bad')
    const releaseB = api.claimIndicator('nuxt')
    releaseA()
    releaseA()
    expect(sent(ws, EVENT_SNAPSHOT)).toEqual([
      expect.objectContaining({ indicatorClaimed: true }),
    ])

    releaseB()
    expect(sent(ws, EVENT_SNAPSHOT).at(-1)).toMatchObject({
      indicatorClaimed: false,
    })
  })

  it('marks a checker failed when its worker reports or crashes', async () => {
    const { api, logger, worker } = await serve()

    worker.emit('message', {
      type: ACTION_TYPES.status,
      payload: { status: 'failed', error: 'tsconfig.json not found' },
    })
    expect(api.getState()[0]).toMatchObject({
      status: 'failed',
      error: 'tsconfig.json not found',
    })

    worker.emit('error', new Error('worker crashed'))
    expect(api.getState()[0]).toMatchObject({ error: 'worker crashed' })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('worker crashed'),
    )
  })

  it('includes the Vite base in the UI URL', async () => {
    const { api } = await serve()
    expect(api.getUiUrl()).toBe('/app/__checker/')
  })

  it('keeps a copy of the api working', async () => {
    const plugin = checker({ typescript: true }) as any
    const copy = { ...plugin.api } as import('../src/protocol').CheckerApi
    await plugin.config({}, { command: 'serve', mode: 'development' })
    plugin.configResolved({
      root,
      base: '/app/',
      logger: {},
      server: {},
      build: { watch: null },
    })

    expect(copy.getUiUrl()).toBe('/app/__checker/')
  })

  it('adds DevTools claims to a hub registered by 1.0.0', async () => {
    const config = {
      root,
      base: '/',
      logger: {},
      server: {},
      build: { watch: null },
    }
    const registry = Symbol.for('vite-plugin-checker:hubs:1')
    const scope = globalThis as any
    scope[registry] ??= new WeakMap()
    const legacy: any = createHub('/__checker/')
    delete legacy.devtoolsClaims
    delete legacy.devtoolsClaimListeners
    scope[registry].set(config, legacy)

    const plugin = checker({ typescript: true }) as any
    await plugin.config({}, { command: 'serve', mode: 'development' })
    plugin.api.claimDevTools('nuxt')
    plugin.configResolved(config)
    const register = vi.fn(() => ({ update: vi.fn() }))
    plugin.devtools.setup({
      mode: 'dev',
      docks: { register },
      messages: { add: vi.fn(), update: vi.fn(), remove: vi.fn() },
    })

    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({ when: 'false' }),
    )
  })

  async function serveShared(
    count: number,
    beforeResolve: (plugins: any[]) => void = () => {},
  ) {
    const config = {
      root,
      base: '/app/',
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
      server: {},
      build: { watch: null },
    }
    const handlers = new Map<string, (...args: any[]) => void>()
    const ws = {
      on: vi.fn((event: string, handler: (...args: any[]) => void) => {
        handlers.set(event, handler)
      }),
      send: vi.fn(),
    }
    const middlewares = { use: vi.fn() }
    const server = { watcher: new EventEmitter(), ws, middlewares, config }
    const plugins = Array.from(
      { length: count },
      () => checker({ typescript: true }) as any,
    )
    const events: unknown[] = []
    plugins.at(-1).api.subscribe((event: unknown) => events.push(event))
    for (const plugin of plugins) {
      await plugin.config({}, { command: 'serve', mode: 'development' })
    }
    beforeResolve(plugins)
    for (const plugin of plugins) plugin.configResolved(config)
    for (const plugin of plugins) plugin.configureServer(server)
    return {
      plugins,
      ws,
      handlers,
      middlewares,
      events,
      workers: workers.slice(-count),
    }
  }

  it('shares checkers, the page and the overlay between instances', async () => {
    const { plugins, ws, handlers, middlewares, events, workers } =
      await serveShared(2)
    const [first, second] = plugins

    for (const plugin of plugins) {
      expect(
        plugin.api
          .getState()
          .map((c: { id: string; label: string }) => [c.id, c.label]),
      ).toEqual([
        ['typescript', 'TypeScript'],
        ['typescript-2', 'TypeScript (2)'],
      ])
    }
    expect(middlewares.use).toHaveBeenCalledOnce()
    expect(ws.on).toHaveBeenCalledOnce()

    workers[0]!.emit('message', {
      type: ACTION_TYPES.diagnostics,
      payload: [record],
    })
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'update', checkerId: 'typescript' }),
    )
    expect(sent(ws, EVENT_UPDATE)).toHaveLength(1)

    const client = '/node_modules/vite/dist/client/client.mjs'
    expect(first.transform.handler('', client)).toBeTypeOf('string')
    expect(second.transform.handler('', client)).toBeUndefined()
    const entry = wrapVirtualPrefix(OVERLAY_ENTRY_PATH)
    expect(first.load.handler(entry)).toBeTypeOf('string')
    expect(second.load.handler(entry)).toBeUndefined()

    second.api.claimIndicator('host')
    const reply = { send: vi.fn() }
    handlers.get(EVENT_HELLO)!({}, reply)
    expect(reply.send).toHaveBeenCalledWith(
      EVENT_SNAPSHOT,
      expect.objectContaining({
        indicatorClaimed: true,
        checkers: [
          expect.objectContaining({ id: 'typescript' }),
          expect.objectContaining({ id: 'typescript-2' }),
        ],
      }),
    )
  })

  it('keeps a DevTools claim made before the instances share state', async () => {
    const { plugins } = await serveShared(2, ([, second]) => {
      second.api.claimDevTools('host')
    })
    const register = vi.fn(() => ({ update: vi.fn() }))
    plugins[0].devtools.setup({
      mode: 'dev',
      docks: { register },
      messages: { add: vi.fn(), update: vi.fn(), remove: vi.fn() },
    })

    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({ when: 'false' }),
    )
  })

  it('serves the diagnostics page from the dev server', async () => {
    const { middlewares } = await serve()
    expect(middlewares.use).toHaveBeenCalledOnce()
  })

  it('keeps the api and the diagnostics page working when the overlay is disabled', async () => {
    const { api, ws, worker } = await serve({
      typescript: true,
      overlay: false,
    })
    worker.emit('message', {
      type: ACTION_TYPES.diagnostics,
      payload: [record],
    })

    expect(api.getState()[0]!.diagnostics).toHaveLength(1)
    expect(sent(ws, EVENT_UPDATE)).toHaveLength(1)
  })
})

describe('configureServer', () => {
  it('does not clear the terminal on file changes', async () => {
    const clearScreen = vi.fn()
    const logger = {
      clearScreen,
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
    }
    const plugin = checker({ typescript: true }) as any

    await plugin.config({}, { command: 'serve', mode: 'development' })
    plugin.configResolved({
      root: '/project',
      base: '/',
      command: 'serve',
      isProduction: false,
      logger,
      server: { origin: undefined },
      build: { watch: null },
    })

    const watcher = new EventEmitter()
    plugin.configureServer({
      watcher,
      ws: { on: vi.fn(), send: vi.fn() },
      middlewares: { use: vi.fn() },
      config: { root: '/project', base: '/' },
    })

    watcher.emit('change', 'src/index.ts')
    expect(clearScreen).not.toHaveBeenCalled()
  })

  it('forwards server.watcher events to workers matching watchTargets', async () => {
    workers.length = 0
    const plugin = checker({ typescript: true }) as any
    await plugin.config({}, { command: 'serve', mode: 'development' })
    const config = {
      root: path.resolve('/project'),
      base: '/',
      command: 'serve',
      isProduction: false,
      logger: {},
      server: { origin: undefined },
      build: { watch: null },
    }
    plugin.configResolved(config)

    const watcher = Object.assign(new EventEmitter(), { add: vi.fn() })
    plugin.configureServer({
      watcher,
      ws: { on: vi.fn(), send: vi.fn() },
      middlewares: { use: vi.fn() },
      config,
    })

    const worker = workers[0]!
    const srcTarget = path.resolve('/project/src')
    const externalTarget = path.resolve('/shared')
    worker.emit('message', {
      type: ACTION_TYPES.watchTargets,
      payload: [srcTarget, externalTarget],
    })

    expect(watcher.add).toHaveBeenCalledTimes(1)
    expect(watcher.add).toHaveBeenCalledWith(externalTarget)

    const matchedFile = path.resolve('/project/src/index.ts')
    const unmatchedFile = path.resolve('/project/docs/readme.md')
    watcher.emit('add', matchedFile)
    watcher.emit('change', unmatchedFile)
    watcher.emit('unlink', matchedFile)

    expect(worker.postMessage).toHaveBeenCalledTimes(2)
    expect(worker.postMessage).toHaveBeenNthCalledWith(1, {
      type: ACTION_TYPES.fileChange,
      payload: { event: 'add', file: matchedFile },
    })
    expect(worker.postMessage).toHaveBeenNthCalledWith(2, {
      type: ACTION_TYPES.fileChange,
      payload: { event: 'unlink', file: matchedFile },
    })

    await plugin.closeBundle.call({
      environment: { getTopLevelConfig: () => config },
    })
    watcher.emit('change', matchedFile)
    expect(worker.postMessage).toHaveBeenCalledTimes(2)
  })

  it('registers watchTargets on server.watcher when experimental.bundledDev is set', async () => {
    workers.length = 0
    const plugin = checker({ typescript: true }) as any
    await plugin.config({}, { command: 'serve', mode: 'development' })
    const config = {
      root: path.resolve('/project'),
      base: '/',
      command: 'serve',
      isProduction: false,
      logger: {},
      server: { origin: undefined },
      build: { watch: null },
      experimental: { bundledDev: true },
    }
    plugin.configResolved(config)

    const watcher = Object.assign(new EventEmitter(), { add: vi.fn() })
    plugin.configureServer({
      watcher,
      ws: { on: vi.fn(), send: vi.fn() },
      middlewares: { use: vi.fn() },
      config,
    })

    const srcTarget = path.resolve('/project/src')
    workers[0]!.emit('message', {
      type: ACTION_TYPES.watchTargets,
      payload: [srcTarget],
    })

    expect(watcher.add).toHaveBeenCalledWith(srcTarget)
  })

  it('forwards watcher events for multiple plugin instances on the same server', async () => {
    workers.length = 0
    const first = checker({ typescript: true }) as any
    const second = checker({ typescript: true }) as any
    await first.config({}, { command: 'serve', mode: 'development' })
    await second.config({}, { command: 'serve', mode: 'development' })
    const config = {
      root: path.resolve('/project'),
      base: '/',
      command: 'serve',
      isProduction: false,
      logger: {},
      server: { origin: undefined },
      build: { watch: null },
    }
    first.configResolved(config)
    second.configResolved(config)

    const watcher = Object.assign(new EventEmitter(), { add: vi.fn() })
    const server = {
      watcher,
      ws: { on: vi.fn(), send: vi.fn() },
      middlewares: { use: vi.fn() },
      config,
    }
    first.configureServer(server)
    second.configureServer(server)

    const target = path.resolve('/project/src')
    workers[0]!.emit('message', {
      type: ACTION_TYPES.watchTargets,
      payload: [target],
    })
    workers[1]!.emit('message', {
      type: ACTION_TYPES.watchTargets,
      payload: [target],
    })

    const changedFile = path.resolve('/project/src/app.ts')
    watcher.emit('change', changedFile)

    expect(workers[0]!.postMessage).toHaveBeenCalledWith({
      type: ACTION_TYPES.fileChange,
      payload: { event: 'change', file: changedFile },
    })
    expect(workers[1]!.postMessage).toHaveBeenCalledWith({
      type: ACTION_TYPES.fileChange,
      payload: { event: 'change', file: changedFile },
    })
  })

  it('resolves relative watcher paths against server.watch.cwd when configured', async () => {
    workers.length = 0
    const cwd = path.resolve('/workspace')
    const root = path.join(cwd, 'project')
    const file = path.join(root, 'src', 'app.ts')
    const plugin = checker({ typescript: true, overlay: false }) as any
    await plugin.config({}, { command: 'serve', mode: 'development' })
    const config = {
      root,
      base: '/',
      command: 'serve',
      isProduction: false,
      logger: {},
      server: { origin: undefined, watch: { cwd } },
      build: { watch: null },
    }
    plugin.configResolved(config)

    const watcher = Object.assign(new EventEmitter(), { add: vi.fn() })
    plugin.configureServer({
      watcher,
      ws: { on: vi.fn(), send: vi.fn() },
      middlewares: { use: vi.fn() },
      config,
    })

    const worker = workers[0]!
    worker.emit('message', {
      type: ACTION_TYPES.watchTargets,
      payload: [root],
    })
    watcher.emit('change', path.relative(cwd, file))

    expect(worker.postMessage).toHaveBeenCalledWith({
      type: ACTION_TYPES.fileChange,
      payload: { event: 'change', file },
    })

    await plugin.closeBundle.call({
      environment: { getTopLevelConfig: () => config },
    })
  })
})
