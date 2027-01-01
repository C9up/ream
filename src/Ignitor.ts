/**
 * Ignitor — AdonisJS-compatible application bootstrap.
 *
 * Usage (like AdonisJS):
 *   new Ignitor(APP_ROOT, { importer: IMPORTER })
 *     .tap((app) => {
 *       app.booting(async () => { await import('#start/env.js') })
 *       app.listen('SIGTERM', () => app.terminate())
 *     })
 *     .httpServer()
 *     .start()
 *
 * @implements FR17, FR20, FR23
 */

import { inspect } from 'node:util'
import { RuntimeException } from '@c9up/flare'
import { Application } from './Application.js'
import type { BodyParserConfig } from './bodyparser/BodyParserMiddleware.js'
import type { Console } from './console/Console.js'
import type { CommandLoader, Kernel as ConsoleKernelInstance } from './console/Kernel.js'
import { type CommandClass, isCommandClass } from './console/types.js'
import { hmrClientScript, hmrEndpoint, hotLoaderActive } from './dev/hmr.js'
import { devHostGuard } from './dev/hostGuard.js'
import { devServerUrl, inDevServer, printReadyBanner } from './dev/readyBanner.js'
import { installShortcuts } from './dev/shortcuts.js'
import type { DirectoriesNode } from './directories.js'
import type { ErrorEvent } from './ErrorBoundary.js'
import { ErrorBoundary } from './ErrorBoundary.js'
import { loadEnvFiles } from './env/loadEnvFiles.js'
import { callNative, callNativeAsync } from './errors/native.js'
import { prettyPrintError } from './errors/prettyPrintError.js'
import type { Emitter } from './events/Emitter.js'
import type { ShutdownHandle } from './GracefulShutdown.js'
import { installGracefulShutdown } from './GracefulShutdown.js'
import { startHotReload } from './HotReload.js'
import type { HttpKernelRequest, HttpKernelResponse } from './HttpKernel.js'
import { createHttpKernel } from './HttpKernel.js'
import { ExceptionHandler } from './http/Exception.js'
import { type ChildLoggerSource, HttpContext } from './http/HttpContext.js'
import { RequestValidator } from './http/RequestValidator.js'
import { cookieDefaultsFromConfig } from './http/Response.js'
import { type WebSocketEvent, WebSocketHub } from './http/WebSocket.js'
import type { MiddlewareFunction } from './middleware/Pipeline.js'
import { MiddlewareRegistry } from './middleware/Pipeline.js'
import { MigrationRegistry } from './migrations/MigrationRegistry.js'
import type { AppContext, ProviderContract } from './Provider.js'
import { callProviderPhase } from './Provider.js'
import {
  createProfiler,
  PROFILER_TOKEN_HEADER,
  type Profiler,
  profileRequest,
  profilerEndpoint,
  toolbarScript,
} from './profiler/index.js'
import { Router } from './router/Router.js'
import { CookieSigner, E_INSECURE_ENCRYPTER_KEY } from './security/CookieSigner.js'
import { SignedUrl } from './security/SignedUrl.js'
import { cancellableGrpc, type NativeGrpcHandler } from './server/nativeGrpc.js'
import {
  type NativeBodyLimits,
  type NativeConnectionConfig,
  type NativeWebSocketConfig,
  nativeBodyLimits,
  nativeConnectionConfig,
  nativeWebSocketConfig,
} from './server/nativeLimits.js'
import { type GrpcLimits, Server } from './server/Server.js'
import { clearApp, setApp } from './services/app.js'
import { clearEncryption, setEncryption } from './services/encryption.js'
import { clearLogger, setLogger } from './services/logger.js'
import { clearRouter, setRouter } from './services/router.js'
import { clearServer, setServer } from './services/server.js'
import { installSessionTemplateTags } from './session/templateTags.js'

/** Application environment. */
/**
 * Re-exported from `Application`, which is where it is declared: the
 * environment belongs to the application (a provider reads
 * `app.getEnvironment()`), and the Ignitor is only where the entry point
 * declares it. Two declarations would be two types that happen to look alike.
 */
export type { AppEnvironment } from './Application.js'

import type { AppEnvironment } from './Application.js'
import {
  E_APP_SHUTDOWN_FAILED,
  E_CONSOLE_DUPLICATE_COMMAND,
  E_CONSOLE_INVALID_COMMAND,
  E_IGNITOR_ALREADY_STARTED,
  E_IGNITOR_GRPC_UNSUPPORTED,
  E_IGNITOR_INVALID_PORT,
  E_IGNITOR_NO_SERVER_FACTORY,
  E_IGNITOR_WARMUP_ONLY,
  E_INVALID_PRELOAD_FILE,
  E_INVALID_PROVIDER,
  E_MISSING_PRELOAD_FILE,
  E_MISSING_PROVIDER_FILE,
  E_REAMRC_UNKNOWN_OPTION,
} from './errors/codes.js'

/**
 * Reamrc config — like AdonisJS adonisrc.ts with defineConfig().
 */
/** A command the CLI runs on the application's behalf. */
export interface AssetsCommand {
  command: string
  args?: string[]
}

/** What `assets` declares: a watcher for `dev`, a one-shot for `build`. */
export interface AssetsConfig {
  devServer?: AssetsCommand
  build?: AssetsCommand
}

export interface ReamrcConfig {
  providers?: Array<
    | (() => Promise<{ default: new (app: AppContext) => ProviderContract }>)
    | {
        file: () => Promise<{ default: new (app: AppContext) => ProviderContract }>
        environment?: string[]
      }
  >
  preloads?: Array<
    | (() => Promise<unknown>)
    | {
        file: () => Promise<unknown>
        environment?: string[]
      }
  >
  /**
   * Override the conventional directory layout. Merged over the defaults, so
   * only the directories that moved need naming.
   */
  directories?: Partial<DirectoriesNode>
  commands?: Array<() => Promise<unknown>>
  /**
   * Command shorthands — Console's `commandsAliases`. The value is the command the
   * alias stands for, flags included:
   *   `{ resource: 'make:controller --resource' }`
   */
  commandsAliases?: Record<string, string>
  modules?: {
    /** Path to the modules directory (relative to app root). Default: './app/modules' */
    path?: string
    /**
     * What to load from each module directory. Default `['routes', 'events']`.
     *
     * An entry names a file (`routes` → `routes.ts`) or, WITH A TRAILING
     * SLASH, a directory (`services/` → every module file under it,
     * recursively). The slash is required rather than inferred: falling back
     * to a directory of the same name made an application that holds
     * `routes/` as a directory execute every file in it on upgrade, having
     * asked for nothing. The
     * directory form is what makes decorator-registered code — `@Schedule()`,
     * and anything else that registers by being imported — discoverable
     * without a hand-written preload.
     *
     * An entry that matches nothing in any module is reported at boot: the
     * failure it otherwise produces is silence.
     */
    autoload?: string[]
  }
  /** Test suites and runner settings — the `tests` block of adonisrc.ts. */
  tests?: TestsConfig
  /**
   * The asset pipeline `ream dev` and `ream build` drive alongside the app.
   *
   * `devServer` is started beside the development server and killed with it;
   * `build` runs once, before the TypeScript build, and a non-zero exit stops
   * the build rather than shipping a bundle nobody rebuilt.
   *
   * Declared here because the CLI already reads it: without the type an app
   * that configures its asset build gets an excess-property error from
   * `defineConfig`, which is a strange way to learn that the option exists.
   */
  assets?: AssetsConfig
  /**
   * Files that are not modules but belong to the application.
   *
   * Translations, view templates, a mail signature: the build has no reason to
   * know about them, and without being told it ships a `dist/` that boots and
   * then cannot find them. Every pattern here is copied into the build output,
   * keeping its path relative to the project root.
   *
   * `reloadServer` decides what a change does in DEVELOPMENT, and the default
   * is the interesting half. Upstream registers translations with `false` —
   * the files are watched so the build copies them, and an edit does NOT
   * restart the server. A package that genuinely needs a restart asks for one
   * by passing `true`.
   */
  metaFiles?: MetaFileConfig[]
  /**
   * The phone app `ream android:*` builds from the app's aurora components
   * (read by the CLI, which checks every value: see "Mobile apps" in its
   * reference).
   */
  mobile?: MobileConfig
}

/** `mobile` in reamrc.ts: the phone app `ream android:*` builds. */
export interface MobileConfig {
  /** The app's name on the phone. */
  name: string
  /** The application id: dotted, each part starting with a letter (`ch.example.app`). */
  id: string
  /** The module that calls `run(App)` from `@c9up/orbit/react-native`. */
  entry: string
  /** versionName. Default `1.0.0`. */
  version?: string
  /** versionCode: a whole number from 1, raised for each store upload. */
  build?: number
  /** A PNG. */
  icon?: string
  /** The Tailwind entry compiled into orbit's style table. */
  css?: string
  android?: {
    /** `CAMERA` stands for `android.permission.CAMERA`; a dotted name is kept as written. */
    permissions?: string[]
    /** Default `['arm64-v8a', 'x86_64']`. */
    abis?: Array<'arm64-v8a' | 'x86_64' | 'armeabi-v7a' | 'x86'>
    /** The release keystore; its passwords come from REAM_ANDROID_STORE_PASSWORD / REAM_ANDROID_KEY_PASSWORD. */
    signing?: { keystore: string; alias: string }
  }
  /** Over-the-air updates (@c9up/robledo). */
  updates?: {
    /** The app's server, `…/__robledo`. */
    url: string
    /** What `ream generate:update-key` prints. */
    publicKey: string
    /** Where `ream android:publish` writes. Default `robledo`. */
    directory?: string
  }
}

/**
 * One `metaFiles` entry.
 *
 * `reloadServer` is required rather than defaulted: whether an edit costs a
 * restart is the whole decision this entry exists to record, and a default
 * would let it be made by accident.
 */
export interface MetaFileConfig {
  /** Glob, relative to the project root — `resources/lang/**\/*.json`. */
  pattern: string
  /** Restart the development server when a matching file changes. */
  reloadServer: boolean
}

/** One test suite, as declared in the rc file (AdonisJS `tests.suites[]`). */
export interface TestSuiteConfig {
  /** Suite name — what `ream test <name>` selects. */
  name: string
  /**
   * The suite's files: a glob, several, or a callback returning their URLs
   * (helix `TestFiles`).
   */
  files: string | string[] | (() => URL[] | Promise<URL[]>)
  /** Per-test timeout for this suite, in ms. */
  timeout?: number
  /** Extra attempts on failure for this suite. */
  retries?: number
  /**
   * Configure the suite before it runs (helix `TestSuite.configure`). Receives
   * the same handle as the bootstrap's `configureSuite`, and runs after it.
   *
   * Costs an import of the rc file in every worker, since a function cannot
   * cross a process boundary — `configureSuite` in `tests/bootstrap.ts` does
   * the same job for free, and is what AdonisJS itself uses.
   */
  configure?: (suite: TestSuiteHandle) => void
}

/**
 * What a suite's `configure` receives — helix's `SuiteHandle`, re-declared here
 * so the rc file types without ream depending on the runner at type level.
 */
export interface TestSuiteHandle {
  readonly name: string
  setup(fn: () => void | Promise<void>): TestSuiteHandle
  teardown(fn: () => void | Promise<void>): TestSuiteHandle
  onTest(callback: (test: unknown) => void): TestSuiteHandle
  onGroup(callback: (group: unknown) => void): TestSuiteHandle
  bail(toggle?: boolean): TestSuiteHandle
}

/**
 * The `tests` block of the rc file — AdonisJS `adonisrc.ts` `tests`, field for
 * field. The runner that consumes it is helix; ream reads the file, exactly as
 * `@adonisjs/core` reads adonisrc and hands the suites to helix.
 */
export interface TestsConfig {
  /** Named suites. `ream test` with no argument runs them all, in order. */
  suites?: TestSuiteConfig[]
  /** Default per-test timeout, in ms. */
  timeout?: number
  /** `process.exit()` once the run ends instead of draining the event loop. */
  forceExit?: boolean
  /**
   * Ream particularity: the bootstrap module's path. AdonisJS hardcodes
   * `tests/bootstrap.ts`; that stays the default here, and this overrides it.
   */
  bootstrap?: string
}

/**
 * Every option the `tests` block accepts.
 *
 * Kept beside the interface because it is the same list: TypeScript's
 * excess-property check only fires on an object literal, so a key that reached
 * `defineConfig` through a variable or a spread is invisible to it.
 */
const TESTS_OPTIONS = ['bootstrap', 'forceExit', 'suites', 'timeout'] as const

/** defineConfig helper — like AdonisJS defineConfig(). */
export function defineConfig(config: ReamrcConfig): ReamrcConfig {
  // A key nobody reads is worse than a rejected one: an option that was
  // renamed, removed between versions, or simply mistyped sits in the rc file
  // doing nothing, and the run behaves as if it had never been written. Say so
  // instead, and list what the block does accept — which is also the answer to
  // "then where did my option go".
  const accepted: readonly string[] = TESTS_OPTIONS
  const unknown = Object.keys(config.tests ?? {}).filter((key) => !accepted.includes(key))
  if (unknown.length > 0) {
    throw Object.assign(new E_REAMRC_UNKNOWN_OPTION([unknown.map((k) => `\`${k}\``).join(', ')]), {
      help: `The \`tests\` block accepts: ${TESTS_OPTIONS.join(', ')}. An option removed between versions is gone from the rc file too — the runner is configured in the bootstrap module now.`,
    })
  }
  return config
}

/** Minimal interface for the HTTP server (NAPI or mock). */
export interface HyperServerLike {
  onRequest(callback: (request: HttpKernelRequest) => Promise<HttpKernelResponse>): void
  /** Optional — present on the real `HyperServer`; required once `server.grpc()` is used. */
  onGrpc?(callback: NativeGrpcHandler, limits?: GrpcLimits): void
  /** Optional — reports the calls a client gave up on; without it no call's signal aborts. */
  onGrpcCancel?(callback: (id: number) => void): void
  /**
   * Optional — present on the real `HyperServer` (Rust-backed), absent on
   * trivial test mocks. Ignitor only calls it when a shield config is set.
   */
  configureShield?(config: { pathTraversal: boolean; paramPollution: boolean }): void
  /** Optional — same lifecycle as `configureShield`. */
  configureTrustedProxies?(cidrs: string[]): void
  /** Optional — same lifecycle as `configureShield`. */
  configureRateLimit?(config: { max: number; windowSecs: number } | null): void
  /** Optional — same lifecycle as `configureShield`. */
  configureBodyLimits?(config: NativeBodyLimits): void
  /** Optional — same lifecycle as `configureShield`. */
  configureConnections?(config: NativeConnectionConfig): void
  /** Optional — same lifecycle as `configureShield`. Without it, every middleware runs in JavaScript. */
  loadModule?(file: string, config: string): void
  listen(): Promise<void>
  port(): Promise<number>
  close(): Promise<void>
  // Streaming primitives — optional so mock servers (no NAPI) opt out
  // by simply not implementing them; the `response.sse()` helper throws
  // a clean `STREAMING_UNSUPPORTED` error when called on such a host.
  registerStream?(streamId: string): Promise<boolean>
  writeStream?(streamId: string, chunk: string): Promise<boolean>
  writeStreams?(streamIds: string[], chunk: string): number[]
  /**
   * Byte-exact writes. Without it a download, `response.stream()` or a static
   * file is buffered whole and shipped base64-encoded in one response.
   */
  writeStreamBytes?(streamId: string, chunk: Uint8Array): Promise<boolean>
  closeStream?(streamId: string): Promise<boolean>
  onStreamDisconnect?(streamId: string, callback: () => void): void
  // WebSocket primitives — optional like the streaming ones: a server
  // without them answers a WebSocket route 501.
  configureWebSockets?(config: NativeWebSocketConfig): void
  onWebSocketEvent?(callback: (event: WebSocketEvent) => void): void
  registerWebSocket?(id: string): boolean
  discardWebSocket?(id: string): void
  webSocketSendText?(id: string, text: string): number
  webSocketSendBinary?(id: string, data: Uint8Array): number
  webSocketBufferedAmount?(id: string): number
  webSocketClose?(id: string, code?: number, reason?: string): boolean
}

/**
 * The WebSocket hub of a server that implements every primitive, wired to
 * its events; `undefined` for one that does not.
 */
function webSocketHubFor(
  server: HyperServerLike,
  onListenerError: (error: unknown) => void,
): WebSocketHub | undefined {
  const {
    onWebSocketEvent,
    registerWebSocket,
    discardWebSocket,
    webSocketSendText,
    webSocketSendBinary,
    webSocketBufferedAmount,
    webSocketClose,
  } = server
  if (
    onWebSocketEvent === undefined ||
    registerWebSocket === undefined ||
    discardWebSocket === undefined ||
    webSocketSendText === undefined ||
    webSocketSendBinary === undefined ||
    webSocketBufferedAmount === undefined ||
    webSocketClose === undefined
  ) {
    return undefined
  }
  const hub = new WebSocketHub(
    {
      registerWebSocket: registerWebSocket.bind(server),
      discardWebSocket: discardWebSocket.bind(server),
      webSocketSendText: webSocketSendText.bind(server),
      webSocketSendBinary: webSocketSendBinary.bind(server),
      webSocketBufferedAmount: webSocketBufferedAmount.bind(server),
      webSocketClose: webSocketClose.bind(server),
    },
    onListenerError,
  )
  onWebSocketEvent.call(server, (event) => hub.dispatch(event))
  return hub
}

export interface IgnitorConfig {
  /**
   * Bind port. Falls back to `process.env.PORT`, then to `3000`. Prefer the
   * environment: the fallback is read when the server binds, AFTER `booting()`
   * has loaded `#start/env`, whereas a value passed here is fixed at
   * construction — before `.env` has been read at all.
   *
   * It stays available because a test harness booting several applications in
   * one process needs to hand each one an ephemeral port it has already picked.
   */
  port?: number
  /**
   * Bind address of the HTTP server. Falls back to `process.env.HOST`, then to
   * `0.0.0.0` in production (a container has to accept traffic from outside its
   * own network namespace) and `localhost` everywhere else.
   */
  host?: string
  serverFactory?: (port: number, host: string) => HyperServerLike
  importer?: (filePath: string) => Promise<unknown>
  watchDirs?: string[]
  /**
   * Install SIGTERM/SIGINT handlers that drain the server on shutdown
   * (close the port, abort live SSE connections, shut providers down) instead
   * of letting the process be force-killed with in-flight work dropped. This is
   * what lets `ream dev` restart cleanly and an orchestrator's rolling deploy
   * finish in-flight requests. Web mode only. Default: `true`. Set `false` to
   * opt out (embedding hosts that manage their own signals, or test harnesses
   * that boot many Ignitors in one process).
   */
  gracefulShutdown?: boolean
  /**
   * Host names the development pages (`/__ream/…`: the profiler, its toolbar,
   * the reload stream) answer besides IP literals, `localhost`, `.localhost`
   * names and the bind host — Vite's `server.allowedHosts`. A leading `.`
   * allows a domain and its subdomains. `true` allows any host, which leaves
   * those pages open to DNS rebinding. Development only.
   */
  allowedHosts?: string[] | true
}

/**
 * Ignitor — boots and wires the Ream framework.
 *
 * Lifecycle: register → boot → start → ready → shutdown
 */
export class Ignitor {
  #app: Application
  #router: Router
  #server: Server
  #middleware: MiddlewareRegistry
  /** Where each data package registers its migration runner. See `MigrationRegistry`. */
  #migrations: MigrationRegistry
  #errorBoundary: ErrorBoundary
  /**
   * The APP_KEY-backed signer, when there is one. Held so `stop()` can release
   * the `services/encryption` locator against the exact instance it installed
   * — an unguarded clear would tear down a newer Ignitor's binding.
   */
  #signer?: CookieSigner
  /**
   * The bound logger, when a provider supplied one. Held so `stop()` releases
   * the locator against the exact instance it installed.
   */
  #logger?: ChildLoggerSource
  #_httpServer?: HyperServerLike
  #config: IgnitorConfig
  #appRoot?: URL
  #reamrc?: ReamrcConfig
  #providers: ProviderContract[] = []
  /** The rc file's preload entries, checked by the register phase. */
  #preloadEntries: RcEntry[] = []
  #errorListeners: Array<(event: ErrorEvent) => void> = []
  #phase: 'created' | 'registered' | 'booted' | 'started' | 'ready' | 'shutdown' = 'created'
  #hotReloadCleanup?: () => void
  #shutdownHandle?: ShutdownHandle
  #host?: string
  /**
   * Stops listening for the dev-server keys. Only ever set under `ream dev`.
   *
   * Removed on shutdown, or a terminal left in raw mode would swallow the
   * next command you type after the server exits.
   */
  #removeShortcuts?: () => void
  #console?: Console

  // Inline configuration (for simple use or testing)
  #inlineRoutes?: (router: Router) => void
  #inlineMiddleware: MiddlewareFunction[] = []
  #inlineNamedMiddleware: Array<[string, MiddlewareFunction]> = []
  #inlineProviderFactories: Array<(app: Application) => ProviderContract> = []

  /**
   * Create the Ignitor.
   *
   * AdonisJS-style:
   *   new Ignitor(APP_ROOT, { importer: IMPORTER })
   *
   * Simple-style:
   *   new Ignitor({ port: 3000, serverFactory: ... })
   */
  constructor(appRootOrConfig?: URL | IgnitorConfig, config?: IgnitorConfig) {
    if (appRootOrConfig instanceof URL) {
      this.#appRoot = appRootOrConfig
      this.#config = config ?? {}
    } else {
      this.#config = appRootOrConfig ?? {}
    }

    this.#app = new Application({ importer: this.#config.importer })
    this.#router = new Router()
    this.#server = new Server(this.#router)
    // Over the router: a name `router.named()` declared resolves on routes,
    // RPC methods and GraphQL resolvers alike.
    this.#middleware = new MiddlewareRegistry(this.#router)
    this.#migrations = new MigrationRegistry()
    this.#errorBoundary = new ErrorBoundary((event) => this.#handleError(event), this.isDevMode())

    // Register framework services in container
    this.#app.container.singleton('router', () => this.#router)
    this.#app.container.singleton('server', () => this.#server)
    this.#app.container.singleton('middleware', () => this.#middleware)
    // Always bound, even with no data package: an EMPTY registry is what lets
    // the CLI tell "this app has no migrations" from "this app predates the
    // registry" and say something useful in each case.
    this.#app.container.singleton('migrations', () => this.#migrations)
    this.#app.container.singleton('app', () => this.#app)
    // AdonisJS binds the config store too, so code that only needs settings can
    // resolve `config` instead of taking the whole application.
    this.#app.container.singleton('config', () => this.#app.config)
    // The HttpContext CLASS, so an integration provider can extend it the way
    // AdonisJS does — `HttpContext.getter('view', …)` is how the view layer
    // attaches `ctx.view`. Exported from the barrel too, but a provider that
    // must stay agnostic reaches it through the container instead of importing
    // ream at runtime.
    this.#app.container.singleton('HttpContext', () => HttpContext)
    // The seam a package installs its per-request messages provider or error
    // reporter on. Bound rather than imported so an i18n provider can reach it
    // without depending on ream — which is the only reason it is a container
    // token and not just an import.
    this.#app.container.singleton('requestValidator', () => RequestValidator)
    // `appRoot` is the URL passed to `new Ignitor(new URL('../', import.meta.url))`.
    // Providers resolve it through the container so they can interpret
    // relative paths in config files (e.g. `pages.root: './resources/pages'`)
    // against the project root — same convention `modules.path` uses.
    if (this.#appRoot) {
      const root = this.#appRoot
      this.#app.container.singleton('appRoot', () => root)
      // Also expose it on the Application for the AdonisJS-style path helpers
      // (`app.makePath`, `app.configPath`, `app.migrationsPath`, …).
      this.#app.setAppRoot(root)
    }

    // Set service singletons so route/kernel files can import them
    setApp(this.#app)
    setRouter(this.#router)
    setServer(this.#server)
  }

  // ─── Configuration ────────────────────────────────────────

  /**
   * Access the Application instance before start.
   * Like AdonisJS: .tap((app) => { app.booting(...) })
   */
  tap(callback: (app: Application) => void): this {
    callback(this.#app)
    return this
  }

  /**
   * Set the application environment.
   *
   * Stored on the Application, which is where a provider reads it
   * (`app.getEnvironment()`, the AdonisJS shape). The Ignitor keeps the setter
   * because that is where the entry point declares it.
   */
  setEnvironment(env: AppEnvironment): this {
    this.#app.setEnvironment(env)
    return this
  }

  getEnvironment(): AppEnvironment {
    return this.#app.getEnvironment()
  }

  /**
   * Load the reamrc config (equivalent to adonisrc.ts).
   */
  useRcFile(reamrc: ReamrcConfig): this {
    this.#reamrc = reamrc
    // Hand the app its directory overrides now rather than at boot: a path
    // helper called from a provider's register() must already see them.
    this.#app.rcContents(reamrc)
    return this
  }

  // === Inline configuration (simple mode / testing) ===

  /** Define routes inline (simple mode). */
  routes(callback: (router: Router) => void): this {
    this.#inlineRoutes = callback
    return this
  }

  /** Add global middleware inline. */
  use(mw: MiddlewareFunction): this {
    this.#inlineMiddleware.push(mw)
    return this
  }

  /** Register a named middleware inline. */
  named(name: string, mw: MiddlewareFunction): this {
    this.#inlineNamedMiddleware.push([name, mw])
    return this
  }

  /** Register a provider inline (for testing or simple apps). */
  provider(factory: (app: Application) => ProviderContract): this {
    this.#inlineProviderFactories.push(factory)
    return this
  }

  /** Listen for error events. */
  onError(listener: (event: ErrorEvent) => void): this {
    this.#errorListeners.push(listener)
    return this
  }

  /** Set a config value. */
  configure(key: string, value: unknown): this {
    this.#app.config.set(key, value)
    return this
  }

  // ─── Mode selection ───────────────────────────────────────

  /** Configure for HTTP server mode. */
  httpServer(): this {
    this.#app.setEnvironment('web')
    return this
  }

  /** Configure for CLI/console mode. Returns a ConsoleKernel for dispatching commands. */
  console(): ConsoleKernel {
    this.#app.setEnvironment('console')
    return new ConsoleKernel(this)
  }

  /** Configure for test mode. */
  testMode(): this {
    this.#app.setEnvironment('test')
    return this
  }

  // ─── Lifecycle ────────────────────────────────────────────

  /**
   * Register the encryption service, once the environment is loaded.
   *
   * NOT in the constructor: `APP_KEY` lives in `.env`, and `.env` is read at
   * the top of `start()`. Reading it earlier saw only what the shell had
   * already exported, so a scaffolded app — whose key IS in `.env` — got no
   * signer at all, and every signed cookie and signed URL was refused.
   *
   * Upstream has the same ordering: the environment is loaded and validated
   * before the services that read it are wired.
   */
  #registerEncryption(): void {
    // Encryption / cookie-signing service (AdonisJS `APP_KEY` idiom). Registered
    // only when APP_KEY is set; HttpContext hands it to Response/Request so
    // `cookie()` can sign, `encryptedCookie()` can encrypt and `request.cookie()`
    // can verify.
    //
    // Without APP_KEY those methods REFUSE rather than degrading to plain
    // values: an app that asked for a signed cookie and silently got an
    // unsigned one reads the client's own input back as though it had been
    // verified. `plainCookie()` is how an unsigned value is written and read.
    const appKey = process.env.APP_KEY
    // Cleared first: a previous application in this process may have left its
    // own signer in the locator, and inheriting it would sign this
    // application's cookies with a key it never configured.
    setEncryption(undefined)
    if (appKey) {
      if (appKey.length < 16) {
        throw new E_INSECURE_ENCRYPTER_KEY()
      }
      const signer = new CookieSigner(appKey)
      this.#app.container.singleton('encryption', () => signer)
      this.#signer = signer
      setEncryption(signer)
      // Signed-URL helper (same APP_KEY): the router signs via makeSignedUrl,
      // HttpContext hands it to the request so hasValidSignature() can verify.
      const signedUrl = new SignedUrl({ secret: appKey })
      this.#app.container.singleton('signedUrl', () => signedUrl)
      this.#router.setSignedUrl(signedUrl)
    }
  }

  /**
   * Assemble the application WITHOUT running it — the shape a codegen pass, a
   * route listing or a config dump needs.
   *
   * Stops after the providers have started and the preload files have been
   * imported: routes and commands are declared, but no HTTP server listens and
   * no `ready()` hook fires. A provider that opens a connection pool or starts
   * a worker there is asked not to, through `app.getMode()`.
   *
   * Mirrors upstream's warm-up: an app created in `warmup` mode stops at the
   * warmed state, and `start()` refuses to take it further.
   */
  async warmUp(): Promise<Ignitor> {
    this.#app.setMode('warmup')
    if (this.#phase !== 'created') {
      throw Object.assign(
        new E_IGNITOR_ALREADY_STARTED([
          `warmUp() called while in phase '${this.#phase}' — an Ignitor boots once`,
        ]),
        { help: 'Create a new Ignitor instance instead of re-warming this one.' },
      )
    }
    await this.#loadEnvironmentFiles()
    this.#registerEncryption()
    try {
      await this.#phaseRegister()
      await this.#phaseBoot()
      await this.#phaseStart()
    } catch (err) {
      // Same rollback as start(): a partial warm-up may have opened watchers
      // or tickers, and the original error is the one worth surfacing.
      try {
        await this.stop()
      } catch {
        /* surface the boot error, not the rollback error */
      }
      throw err
    }
    return this
  }

  async start(): Promise<Ignitor> {
    // Checked before the phase guard: "assembled for inspection" is a more
    // useful thing to be told than "already started", and it is the reason.
    if (this.#app.getMode() !== 'run') {
      throw new E_IGNITOR_WARMUP_ONLY([this.#app.getMode()])
    }
    // Double-start guard: a second start() would re-run phaseRegister and
    // instantiate + register every reamrc provider a second time.
    if (this.#phase !== 'created') {
      throw Object.assign(
        new E_IGNITOR_ALREADY_STARTED([
          `start() called while in phase '${this.#phase}' — an Ignitor boots once`,
        ]),
        { help: 'Create a new Ignitor instance instead of restarting this one.' },
      )
    }
    await this.#loadEnvironmentFiles()
    this.#registerEncryption()
    try {
      await this.#phaseRegister()
      await this.#phaseBoot()
      await this.#phaseStart()
      // Console documents its `consoleApp` service as available once the application has
      // booted, so the locator is installed here rather than on first use —
      // `import consoleApp from '@c9up/ream/services/console'` must not throw in a running
      // app. Only the façade is built (three small modules); loading the
      // commands themselves stays lazy, inside `consoleApp.boot()`.
      await this.consoleApp()
      await this.#phaseReady()
    } catch (err) {
      // A throw mid-boot (e.g. a provider ready() failing AFTER the HTTP port
      // is bound) must release everything the partial boot opened — port,
      // scheduler tickers, watchers — or the process hangs with leaked
      // resources. Best-effort: the original boot error stays the one thrown.
      try {
        await this.stop()
      } catch {
        /* surface the boot error, not the rollback error */
      }
      throw err
    }
    return this
  }

  /**
   * Load `.env` files into `process.env` before config and providers boot —
   * mirroring AdonisJS, which loads env in BOTH the HTTP and the consoleApp (console)
   * flows. Without this, `ream migrate` and other console commands booted in a
   * clean subprocess never saw the `.env` the web server got from the shell.
   *
   * Uses Node's built-in parser (no dependency). Values already present in
   * `process.env` win, so the shell / CI always overrides the files.
   */
  async #loadEnvironmentFiles(): Promise<void> {
    if (!this.#appRoot) return
    await loadEnvFiles(this.#appRoot, { skipEnvLocal: this.#app.getEnvironment() === 'test' })
  }

  /**
   * Give the template engine `@error` / `@errors` / `@inputError` /
   * `@flashMessage`, as AdonisJS's session plugin does — through the engine
   * package's module singleton, guarded by `usingInker` (see
   * `installSessionTemplateTags`). An app with no template layer skips this.
   */
  async #registerSessionTemplateTags(): Promise<void> {
    await installSessionTemplateTags(this.#app.usingInker === true)
  }

  async #phaseRegister(): Promise<void> {
    // Auto-load config/*.ts files into app.config
    await this.#autoloadConfig()

    // Every rc entry is checked before any is loaded, as the rc file is
    // parsed upstream: a mistyped entry fails the boot by name instead of
    // as a TypeError halfway through it.
    const providerEntries = (this.#reamrc?.providers ?? []).map((entry) =>
      rcEntry(entry, 'provider'),
    )
    const preloadEntries = (this.#reamrc?.preloads ?? []).map((entry) => rcEntry(entry, 'preload'))

    // Load providers from reamrc
    for (const providerEntry of providerEntries) {
      // Skip providers not matching current environment
      const env = providerEntry.environment
      if (env && !env.includes(this.#app.getEnvironment())) continue

      const ProviderClass = providerClassOf(await providerEntry.file(), providerEntry.file)
      const instance = new ProviderClass(this.#app)
      this.#providers.push(instance)
      this.#app.register(instance)
    }
    this.#preloadEntries = preloadEntries

    // Register inline providers
    for (const factory of this.#inlineProviderFactories) {
      const instance = factory(this.#app)
      this.#providers.push(instance)
      this.#app.register(instance)
    }

    this.#phase = 'registered'
  }

  async #phaseBoot(): Promise<void> {
    await this.#app.boot()
    // A provider is what binds `'logger'` — ream declares the contract and
    // implements none — so the locator can only be filled once they have all
    // booted. Absent is a normal state: `ctx.logger` falls back to console and
    // `services/logger` says which package to install.
    const container = this.#app.container
    if (container.has('logger')) {
      this.#logger = await container.resolve<ChildLoggerSource>('logger')
      setLogger(this.#logger)
    }
    this.#phase = 'booted'
  }

  async #phaseStart(): Promise<void> {
    // What the injected reload script listens to, mounted BEFORE the socket
    // accepts anything. Registered in `ready()` it came up after the server was
    // already serving, so a page loaded in that window asked for a route that
    // did not exist yet.

    // Providers start BEFORE the preload files, matching upstream's warm-up
    // order (`providers.start()` → `starting` hooks → preloads). A preload is
    // where an app writes its routes and kernel, and those reach for services
    // a provider wires in `start()`; importing them first hands them a
    // half-built container.
    for (const provider of this.#providers) {
      await callProviderPhase(provider, 'start')
    }

    // `app.starting()` hooks: after the providers started, before the
    // preloads — upstream's warm-up order.
    await this.#app.runStartingHooks()

    // Import preload files (routes.ts, kernel.ts, etc.).
    //
    // Filtered on the environment first, then imported TOGETHER — upstream's
    // `PreloadsManager.import()` is a filter followed by one `Promise.all`, and
    // this used to walk them one at a time.
    //
    // The consequence is worth knowing: evaluation order between two preload
    // files is now whichever finishes loading first, so an application cannot
    // rely on the array's order to decide which of two overlapping routes
    // answers. Work that must be ordered belongs inside ONE preload, where the
    // order is the file's own — which is how upstream applications are written.
    const applicable = this.#preloadEntries.filter(({ environment }) => {
      return !environment || environment.includes(this.#app.getEnvironment())
    })
    await Promise.all(applicable.map((preloadEntry) => preloadEntry.file()))

    // Auto-load module files (routes.ts, etc.) from modules directory
    await this.#autoloadModules()

    // Apply inline configuration
    for (const mw of this.#inlineMiddleware) {
      this.#middleware.use(mw)
    }
    for (const [name, mw] of this.#inlineNamedMiddleware) {
      this.#middleware.register(name, mw)
    }
    if (this.#inlineRoutes) {
      this.#inlineRoutes(this.#router)
    }

    this.#phase = 'started'
  }

  /**
   * Whether this process should bind an HTTP server.
   *
   * Not the same question as "is the environment 'web'". A test harness needs
   * the HTTP surface — it passes a `serverFactory` precisely to get one — but
   * it also needs to declare itself as `test`, because that is what an
   * environment-scoped provider entry reads. Tying the two together forced a
   * test bootstrap to call `httpServer()`, which set the environment to
   * `'web'`, so `{ environment: ['web'] }` excluded nothing from a test run and
   * a scheduled task fired in the middle of the suite.
   *
   * A test process that passes no factory still gets no server, and no error.
   */
  #servesHttp(): boolean {
    const environment = this.#app.getEnvironment()
    if (environment === 'web') return true
    return environment === 'test' && this.#config.serverFactory !== undefined
  }

  async #phaseReady(): Promise<void> {
    // Boot the Server (resolves lazy error handler etc.)
    await this.#server.boot()

    // Before the kernel: the kernel's server middleware and its dev script
    // both read it.
    await this.#startProfiler()

    // Start HTTP server if this process serves one
    if (this.#servesHttp() && this.#config.serverFactory) {
      // Build the HttpKernel with server middleware + router middleware.
      // The streaming backend is resolved lazily — the HyperServer is
      // created a few lines down, after the kernel — so the kernel
      // closes over the `this.#_httpServer` slot and reads it on every
      // request through the factory.
      // Created with the server below; the kernel reads it per request.
      let webSocketHub: WebSocketHub | undefined
      // Every preload has run: freeze the routes, as upstream's server does
      // when it boots. A faulty route table stops the application here.
      this.#router.commit()
      const frameworkMiddleware = this.#frameworkServerMiddleware()
      const kernel = createHttpKernel({
        router: this.#router,
        middleware: this.#middleware,
        container: this.#app.container,
        exceptionHandler:
          this.#server.getErrorHandler() ?? new ExceptionHandler(!this.#app.inProduction),
        serverMiddleware: [...frameworkMiddleware, ...this.#server.getServerMiddleware()],
        routerMiddleware: this.#router.getRouterMiddleware(),
        devScript: this.#devScript(),
        onError: (error, ctx) => {
          this.#errorBoundary.serviceError('HttpKernel', error, ctx.id)
        },
        // AdonisJS `config/app.ts` → `http: { allowMethodSpoofing: true }`.
        allowMethodSpoofing: this.#app.config.get<boolean>('app.http.allowMethodSpoofing') === true,
        // AdonisJS `config/app.ts` → `http: { cookie: { … } }`, over its defaults.
        cookie: cookieDefaultsFromConfig(this.#app.config.get<unknown>('app.http.cookie')),
        streamBackend: () => {
          const server = this.#_httpServer
          if (
            server &&
            typeof server.registerStream === 'function' &&
            typeof server.writeStream === 'function' &&
            typeof server.closeStream === 'function' &&
            typeof server.onStreamDisconnect === 'function'
          ) {
            // Narrow to a backend-shaped record. All four methods are
            // present at this point — the check above guards mocked
            // servers without forcing a structural cast.
            return {
              registerStream: server.registerStream.bind(server),
              writeStream: server.writeStream.bind(server),
              // One crossing for a whole broadcast, when the host has it.
              writeStreams:
                typeof server.writeStreams === 'function'
                  ? server.writeStreams.bind(server)
                  : undefined,
              // The byte channel is what lets a download be streamed rather
              // than read whole into memory; a host without it still gets SSE.
              writeStreamBytes:
                typeof server.writeStreamBytes === 'function'
                  ? server.writeStreamBytes.bind(server)
                  : undefined,
              closeStream: server.closeStream.bind(server),
              onStreamDisconnect: server.onStreamDisconnect.bind(server),
            }
          }
          return undefined
        },
        webSocketHub: () => webSocketHub,
      })

      // Read HERE, not at construction: `#start/env` runs in `booting()`, so a
      // PORT living in `.env` does not exist in `process.env` until this point.
      // Reading it early bound 3000 while every later reader — the boot banner
      // included — saw 3007 and said so. Same lazy rule as `host` below.
      const desiredPort = this.#config.port ?? Number(process.env.PORT || 3000)
      if (!Number.isInteger(desiredPort) || desiredPort < 0 || desiredPort > 65535) {
        throw new E_IGNITOR_INVALID_PORT([String(process.env.PORT)])
      }
      // Port-scan fallback (+1..+19) is a DEV convenience only. In production
      // a silent drift to :3001 while the LB targets :3000 is an outage —
      // bind the configured port and let EADDRINUSE fail loudly. The probe
      // also has an inherent TOCTOU; acceptable in dev, not in prod.
      const availablePort = this.#app.inProduction
        ? desiredPort
        : await findAvailablePort(desiredPort)
      this.#host =
        this.#config.host ?? process.env.HOST ?? (this.#app.inProduction ? '0.0.0.0' : 'localhost')
      // Every call into the native server below goes through `callNative`, so
      // a refusal (a bad host, a trusted proxy that is not one, a taken port)
      // surfaces as its coded ream error rather than as the native JSON.
      const factory = this.#config.serverFactory
      const host = this.#host
      const httpServer = callNative(() => factory(availablePort, host))
      this.#_httpServer = httpServer
      httpServer.onRequest(kernel)
      webSocketHub = webSocketHubFor(this.#_httpServer, (error) => {
        this.#errorBoundary.serviceError('WebSocket', error)
      })
      this.#server.reportWebSocketSupport(webSocketHub !== undefined)
      // AdonisJS `config/app.ts` → `http` has no WebSocket block (no core
      // WebSocket upstream); `http.webSocket` sits next to the timeouts.
      if (typeof httpServer.configureWebSockets === 'function') {
        const config = nativeWebSocketConfig(this.#app.config.get<unknown>('app.http'))
        callNative(() => httpServer.configureWebSockets?.(config))
      }
      const grpc = this.#server.getGrpcHandler()
      if (grpc) {
        if (typeof httpServer.onGrpc !== 'function') {
          throw new E_IGNITOR_GRPC_UNSUPPORTED()
        }
        const calls = cancellableGrpc(grpc)
        const limits = this.#server.getGrpcLimits()
        callNative(() => httpServer.onGrpcCancel?.(calls.onCancel))
        callNative(() => httpServer.onGrpc?.(calls.onCall, limits))
      }
      // Pre-resolve client IPs in Rust from the trusted-proxy CIDRs before
      // listen. Security filtering itself lives in @c9up/blackhole.
      const trustedProxies = this.#server.getTrustedProxies()
      if (trustedProxies.length > 0 && typeof httpServer.configureTrustedProxies === 'function') {
        callNative(() => httpServer.configureTrustedProxies?.([...trustedProxies]))
      }
      // Body limits from `config/bodyparser.ts`, enforced while the native
      // server reads a body: nothing past them is ever buffered.
      const bodyparser = this.#app.config.get<BodyParserConfig>('bodyparser')
      if (bodyparser && typeof httpServer.configureBodyLimits === 'function') {
        const limits = nativeBodyLimits(bodyparser)
        callNative(() => httpServer.configureBodyLimits?.(limits))
      }
      // AdonisJS `config/app.ts` → `http: { headersTimeout, requestTimeout,
      // keepAliveTimeout }`, plus `maxConnections`.
      if (typeof httpServer.configureConnections === 'function') {
        const config = nativeConnectionConfig(this.#app.config.get<unknown>('app.http'))
        callNative(() => httpServer.configureConnections?.(config))
      }
      // The first server middleware may have a half that runs before
      // JavaScript. In development the framework's own pages come first, so
      // there it runs in JavaScript alone.
      if (typeof httpServer.loadModule === 'function' && frameworkMiddleware.length === 0) {
        const half = await this.#server.nativeHalf(this.#app.container)
        if (half) callNative(() => httpServer.loadModule?.(half.file, half.config))
      }
      await callNativeAsync(() => httpServer.listen())

      // Whoever opened the socket closes it. `app.terminate()` runs the
      // `terminating` hooks in reverse before shutting the providers down, so
      // an application terminated by ANY path — this Ignitor's signal handler,
      // an `app.listen('SIGTERM', () => app.terminate())` the entry point wired
      // itself, a crash handler — drains the HTTP server. It used to skip it:
      // `terminate()` shut the providers down and called `process.exit(0)`,
      // which could win the race against a drain already in progress.
      this.#app.terminating(() => this.stop())

      // Wire OS-signal graceful shutdown. Without it the process never closes
      // the HTTP server on SIGTERM/SIGINT, so live keep-alive / SSE sockets keep
      // the event loop alive — a `ream dev` restart or Ctrl+C ends in a watcher
      // force-kill, and an orchestrator's rolling deploy drops in-flight work.
      // It terminates the APPLICATION rather than stopping this Ignitor, so
      // there is one authority however the shutdown was triggered.
      if (this.#config.gracefulShutdown !== false) {
        this.#shutdownHandle = installGracefulShutdown({
          onShutdown: () => this.#app.terminate(),
          logger: {
            info: (message) => this.#emitSystemInfo('GracefulShutdown', message, 'info'),
            error: (message) => this.#emitSystemInfo('GracefulShutdown', message, 'error'),
          },
        })
      }
    } else if (this.#app.getEnvironment() === 'web' && !this.#config.serverFactory) {
      throw new E_IGNITOR_NO_SERVER_FACTORY()
    }

    // Install error boundary
    this.#errorBoundary.install()

    // Publish the flash-message tags to the template engine, if one is
    // installed. After boot(), so the engine's own provider has bound it;
    // before ready(), so a provider that pre-renders finds the tags in place.
    await this.#registerSessionTemplateTags()

    // Call ready() on providers
    for (const provider of this.#providers) {
      await callProviderPhase(provider, 'ready')
    }

    // `app.ready()` hooks: after every provider's ready(), before the state
    // turns ready — upstream's order.
    await this.#app.runReadyHooks()

    // Core domain event: the app finished booting (all providers ready).
    // Emitted once through the bus when events are wired — zero hot-path cost.
    if (this.#app.container.has('events')) {
      const bus = await this.#app.container.resolve<Emitter>('events')
      bus.emit('app:ready', { environment: this.#app.getEnvironment() })
    }

    // Dev-mode change watcher. IMPORTANT: this does NOT attempt an in-process
    // reload. The previous implementation cleared the router + service registry
    // and re-invoked the reamrc preload thunks — but a dynamic import() of an
    // already-loaded ESM module returns the CACHED module without re-executing
    // its body (the thunk's specifier is opaque, so it cannot be cache-busted).
    // The "reload" therefore destroyed every preload-registered route on the
    // first file save and never restored them.
    //
    // Module-level reloading now happens OUTSIDE the Ignitor: `ream dev` loads
    // `@c9up/ream/hot`, which registers its own module hooks and can invalidate
    // the ESM cache — the loader hook this comment used to ask for. What is
    // left here only surfaces an informational event for hosts that embed the
    // Ignitor without that loader. With the loader active it would watch the
    // same directories a second time and claim a restart is required for an
    // edit the loader just swapped in place, so it is not started.
    if (this.isDevMode() && !hotLoaderActive()) {
      const watchDirs = this.#config.watchDirs ?? ['app', 'start']
      this.#hotReloadCleanup = startHotReload({
        watchDirs,
        onReload: () => {
          this.#handleError({
            type: 'system.info',
            source: 'HotReload',
            message:
              'File change detected — a process restart is required to apply it (`ream dev` restarts automatically).',
            severity: 'info',
            timestamp: new Date().toISOString(),
          })
        },
        logger: {
          info: (msg) =>
            this.#handleError({
              type: 'system.info',
              source: 'HotReload',
              message: msg,
              severity: 'info',
              timestamp: new Date().toISOString(),
            }),
        },
      })
    }

    // Ready LAST: the HTTP server is listening and every provider's ready()
    // hook has run. A health check that greens before this points a load
    // balancer at a process that cannot answer.
    this.#app.markReady()
    this.#phase = 'ready'

    // The address, once there is one to print. Upstream's dev server prints
    // this sticker when the child reports ready; here the child prints it,
    // because a port found by scanning past a taken 3000 is known only to the
    // process that bound it.
    const bound = this.#_httpServer
    if (inDevServer() && this.#host !== undefined && bound !== undefined) {
      const port = await callNativeAsync(() => bound.port())
      printReadyBanner({
        host: this.#host,
        port,
        mode: 'HMR',
        bootMs: performance.now(),
      })
      // The keys upstream's dev server answers to. Installed here for the same
      // reason the sticker is printed here: `o` needs the address.
      this.#removeShortcuts = installShortcuts({ url: devServerUrl(this.#host, port) })
    }
  }

  /**
   * Auto-load config/*.ts files into app.config store.
   * Each file's default export is stored under its filename (without extension).
   * e.g. config/database.ts → app.config.get('database')
   */
  async #autoloadConfig(): Promise<void> {
    const { readdirSync, existsSync } = await import('node:fs')
    const { join, basename } = await import('node:path')
    const { fileURLToPath, pathToFileURL } = await import('node:url')

    const configDir = this.#appRoot
      ? join(fileURLToPath(this.#appRoot), 'config')
      : join(process.cwd(), 'config')

    if (!existsSync(configDir)) return

    const files = readdirSync(configDir)
      .filter((f: string) => (f.endsWith('.ts') || f.endsWith('.js')) && !f.startsWith('.'))
      .sort()

    for (const file of files) {
      const key = basename(file).replace(/\.(ts|js)$/, '')
      const mod = await import(pathToFileURL(join(configDir, file)).href)
      // A config file that declares `export default` owns the value it exports,
      // even when that value is `undefined` — that is how a module says "I am
      // not configured", and a provider's `if (!config) return` guard has to be
      // able to see it. Testing the binding rather than the value is what keeps
      // that readable; `mod.default ?? mod` turns the absent value back into the
      // truthy namespace and makes the guard unreachable.
      //
      // Without a `default` binding, the named exports become the config, which
      // is what AdonisJS does (`fsImportAll`). Spread rather than stored as-is:
      // an ESM namespace is sealed and null-prototype, so a later merge into
      // this entry would fail on it.
      this.#app.config.set(key, 'default' in mod ? mod.default : { ...mod })
    }
  }

  /**
   * Auto-load module files (routes.ts, etc.) from the modules directory.
   * Scans modules.path for subdirectories and imports matching files.
   */
  async #autoloadModules(): Promise<void> {
    const modulesConfig = this.#reamrc?.modules
    if (!modulesConfig?.path) return

    const { readdirSync, existsSync } = await import('node:fs')
    const { join, resolve } = await import('node:path')
    const { fileURLToPath } = await import('node:url')

    // Resolve modules path relative to app root or cwd
    const basePath = this.#appRoot
      ? join(fileURLToPath(this.#appRoot), modulesConfig.path)
      : resolve(modulesConfig.path)

    if (!existsSync(basePath)) return

    const autoloadFiles = modulesConfig.autoload ?? ['routes', 'events']
    const moduleDirs = readdirSync(basePath, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()

    // Entries that matched nothing in ANY module. A single module without a
    // `routes.ts` is normal; an entry that matches nowhere is a name that does
    // not exist, and the cost of getting it wrong is silence — a decorator
    // nobody imported is never registered, and nothing says so.
    const matched = new Set<string>()

    for (const moduleDir of moduleDirs) {
      for (const entry of autoloadFiles) {
        // A trailing slash is the whole opt-in: `services/` walks a directory,
        // `routes` names a file. Explicit, because the alternative — falling
        // back to a directory of the same name — changes what an existing
        // application executes without it asking.
        const asDirectory = entry.endsWith('/')
        const name = asDirectory ? entry.slice(0, -1) : entry
        const loaded = await this.#autoloadEntry(join(basePath, moduleDir, name), asDirectory)
        if (loaded) matched.add(entry)
      }
    }

    const missing = autoloadFiles.filter((entry) => !matched.has(entry))
    if (missing.length > 0) {
      // eslint-disable-next-line no-console -- the logger is bound by a provider, and this runs before them
      console.warn(
        `[ream] reamrc modules.autoload: ${missing.map((m) => `"${m}"`).join(', ')} matched nothing under ` +
          `${modulesConfig.path}/*/. An entry names a file (\`routes\` → \`routes.ts\`) or, ` +
          `with a trailing slash, a directory (\`services/\` → every module file under it).`,
      )
    }
  }

  /**
   * Load one autoload entry: a module file, or every module file in a directory.
   *
   * Directories are supported because that is what an entry like `services`
   * reads as, and naming one used to load NOTHING — a configuration no-op with
   * no error, which is the worst shape a missing import can take. A
   * `@Schedule()` in a file nobody imports is simply never discovered, and the
   * application starts perfectly.
   *
   * Answers whether anything was loaded, so a name that matches nowhere can be
   * reported rather than ignored.
   */
  async #autoloadEntry(entryPath: string, asDirectory: boolean): Promise<boolean> {
    const { existsSync, readdirSync, statSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { pathToFileURL } = await import('node:url')

    // A file, unless the entry asked for a directory. NOT "a file, or else a
    // directory of the same name": an application whose module holds
    // `routes/` as a DIRECTORY would then execute every file in it the day it
    // upgraded, having asked for nothing. That shipped in 0.2.20 and killed a
    // test server long after boot, silently, because what those files started
    // outlived the import.
    if (!asDirectory) {
      for (const ext of ['.ts', '.js']) {
        const filePath = `${entryPath}${ext}`
        if (existsSync(filePath)) {
          await import(pathToFileURL(filePath).href)
          return true
        }
      }
      return false
    }

    if (!existsSync(entryPath) || !statSync(entryPath).isDirectory()) return false

    // Sorted, so a module that depends on load order behaves the same
    // everywhere rather than on whatever the filesystem returns.
    const entries = readdirSync(entryPath, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    let loaded = false
    for (const entry of entries) {
      const child = join(entryPath, entry.name)
      if (entry.isDirectory()) {
        if (await this.#autoloadEntry(child, true)) loaded = true
        continue
      }
      // `.d.ts` declares types and executes nothing; importing it is a parse
      // error under a runtime that does not strip types.
      if (entry.name.endsWith('.d.ts')) continue
      if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.js')) continue
      await import(pathToFileURL(child).href)
      loaded = true
    }
    return loaded
  }

  /**
   * Graceful shutdown. Every step runs even when an earlier one throws — a
   * failing `httpServer.close()` must not leave the error boundary installed,
   * providers un-shutdown (open DB pools), or the locators bound. Errors are
   * aggregated and rethrown at the end.
   */
  async stop(): Promise<void> {
    const errors: unknown[] = []

    // First: a terminal left in raw mode swallows the next command you type
    // after the server exits, and that outlives the process.
    this.#removeShortcuts?.()
    this.#removeShortcuts = undefined

    // Release the consoleApp locator first — ownership-guarded, so a second Ignitor
    // having rebound it is left alone.
    if (this.#console !== undefined) {
      const consoleApp = this.#console
      this.#console = undefined
      try {
        const { clearConsole } = await import('./services/console.js')
        clearConsole(consoleApp)
      } catch {
        /* the module never loaded — nothing to clear */
      }
    }

    const attempt = async (step: () => void | Promise<void>): Promise<void> => {
      try {
        await step()
      } catch (err) {
        errors.push(err)
      }
    }

    // Remove the SIGTERM/SIGINT listeners first. On the signal path this is a
    // no-op (the handlers already fired); on a programmatic stop() it prevents
    // a leaked listener per Ignitor.
    await attempt(() => {
      this.#shutdownHandle?.cleanup()
      this.#shutdownHandle = undefined
    })
    await attempt(() => {
      if (this.#hotReloadCleanup) this.#hotReloadCleanup()
    })
    await attempt(async () => {
      // Closed: no socket can be opened any more, so nothing should offer one.
      this.#server.reportWebSocketSupport(false)
      if (this.#_httpServer) await this.#_httpServer.close()
    })
    await attempt(() => this.#errorBoundary.uninstall())
    await attempt(() => this.#app.shutdown())

    // Release the process-wide service locators (ownership-guarded): a stopped
    // app must not keep its container/router reachable through the module
    // singletons, and must not clobber a newer Ignitor's bindings.
    clearApp(this.#app)
    clearRouter(this.#router)
    clearServer(this.#server)
    // `signedUrl` is what the router was handed; the signer behind
    // `services/encryption` is the same object, so releasing it here keeps the
    // locator from outliving the app that built it.
    if (this.#signer) clearEncryption(this.#signer)
    if (this.#logger) clearLogger(this.#logger)

    this.#phase = 'shutdown'
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) {
      throw new E_APP_SHUTDOWN_FAILED(errors, 'Ignitor.stop() completed with errors')
    }
  }

  // ─── Accessors ────────────────────────────────────────────

  async port(): Promise<number> {
    const server = this.#_httpServer
    return server ? callNativeAsync(() => server.port()) : 0
  }

  /**
   * The address the HTTP server was bound to. Resolved at start; undefined
   * before that (and in non-web environments). Use it in the boot banner —
   * printing a hardcoded `localhost` for a server bound to `0.0.0.0` sends
   * you looking in the wrong place.
   */
  host(): string | undefined {
    return this.#host
  }

  getApp(): Application {
    return this.#app
  }

  /**
   * The application root passed to `new Ignitor(new URL('../', import.meta.url))`.
   * Undefined for inline/test ignitors created without one.
   */
  getAppRoot(): URL | undefined {
    return this.#appRoot
  }

  /** Has the application already been started? */
  isStarted(): boolean {
    return this.#phase === 'started' || this.#phase === 'ready'
  }

  /**
   * The `consoleApp` façade — the programmatic console.
   *
   * Built on demand: the console modules are only imported when something
   * actually reaches for them, so an HTTP-only boot does not pay for the CLI.
   */
  async consoleApp(): Promise<Console> {
    if (this.#console !== undefined) return this.#console

    const [{ Console }, { setConsole }] = await Promise.all([
      import('./console/Console.js'),
      import('./services/console.js'),
    ])
    const { kernel, load } = await new ConsoleKernel(this).build()
    const consoleApp = new Console({ kernel, load })

    this.#console = consoleApp
    setConsole(consoleApp)
    this.#app.container.singleton('console', () => consoleApp)
    return consoleApp
  }

  /** The loaded rc file, if `useRcFile()` was called. */
  getRcFile(): ReamrcConfig | undefined {
    return this.#reamrc
  }

  /** The custom module importer, when the app provided one. */
  getImporter(): ((filePath: string) => Promise<unknown>) | undefined {
    return this.#config.importer
  }

  getRouter(): Router {
    return this.#router
  }

  getServer(): Server {
    return this.#server
  }

  /**
   * Get the kernel callback (for serverless / testing). Memoized — building a
   * kernel per call would discard its compiled-pipeline cache every time.
   */
  getKernel(): (request: HttpKernelRequest) => Promise<HttpKernelResponse> {
    this.#router.commit()
    this.#kernel ??= createHttpKernel({
      router: this.#router,
      middleware: this.#middleware,
      container: this.#app.container,
      exceptionHandler:
        this.#server.getErrorHandler() ?? new ExceptionHandler(!this.#app.inProduction),
      serverMiddleware: this.#server.getServerMiddleware(),
      routerMiddleware: this.#router.getRouterMiddleware(),
      devScript: this.#devScript(),
    })
    return this.#kernel
  }

  #kernel?: (request: HttpKernelRequest) => Promise<HttpKernelResponse>

  isDevMode(): boolean {
    return this.#app.inDev
  }

  /**
   * What development appends to an HTML page: the reload client, and the
   * debug toolbar once a profile exists for the request.
   *
   * Gated on the environment rather than on the hot loader being present: the
   * reload script is just as useful without it, since a restart is exactly
   * what it detects. In production this is `undefined` and the response is
   * untouched.
   *
   * The token is read back off the response rather than passed along a side
   * channel — the profiling middleware has already stamped it there, which is
   * also where a client outside the page reads it (Symfony's `X-Debug-Token`).
   */
  #devScript(): ((ctx: HttpContext) => string) | undefined {
    if (!this.isDevMode()) return undefined
    return (ctx) => {
      const nonce = ctx.response.nonce
      const reload = hmrClientScript(nonce)
      const token = ctx.response.getHeader(PROFILER_TOKEN_HEADER)
      return token === undefined ? reload : reload + toolbarScript(token, nonce)
    }
  }

  /**
   * The profiler, in development only.
   *
   * It needs the application's emitter — `db:query` is where the database
   * panel comes from — so it is built here rather than in a field initialiser,
   * once the container has one. An application without an event bus still gets
   * every other panel.
   */
  async #startProfiler(): Promise<void> {
    if (!this.isDevMode() || this.#profiler !== undefined) return
    const events = this.#app.container.has('events')
      ? await this.#app.container.resolve<Emitter>('events')
      : { on: () => undefined }
    // Imported here, at start, rather than at the top: the barrel imports this
    // module, and its `VERSION` is what the release bump rewrites.
    const { VERSION } = await import('./index.js')
    this.#profiler = createProfiler(events, [], {
      version: VERSION,
      environment: process.env.REAM_ENV ?? process.env.NODE_ENV ?? 'development',
    })
  }

  #profiler?: Profiler

  /**
   * The server middleware the framework itself contributes, ahead of the
   * application's.
   *
   * Development only, and the order is the point:
   *
   *  1. the profiler's own pages, which must not appear in their own history;
   *  2. the hot-reload stream, which answers first because it arrives once a
   *     second per open tab and its content depends on nothing — no user, no
   *     session, no body. Behind an application's middleware it paid for the
   *     whole stack each time, which for anything that resolves a user from a
   *     cookie meant a `SELECT` per second for a string holding a process id
   *     and a counter. It is also open for as long as the tab is, so profiling
   *     it would leave one profile unfinished forever;
   *  3. everything else, wrapped in a profile.
   */
  #frameworkServerMiddleware(): MiddlewareFunction[] {
    if (!this.isDevMode()) return []
    // First of all: the pages below answer only a host this server is meant to
    // be reached by (DNS rebinding).
    const guard = devHostGuard({
      allowedHosts: this.#config.allowedHosts,
      bindHost: () => this.#host,
    })
    const profiler = this.#profiler
    if (profiler === undefined) return [guard, hmrEndpoint()]
    return [guard, profilerEndpoint(profiler), hmrEndpoint(), profileRequest(profiler)]
  }

  getPhase(): string {
    return this.#phase
  }

  #handleError(event: ErrorEvent): void {
    for (const listener of this.#errorListeners) {
      try {
        listener(event)
      } catch {
        /* Don't let listeners crash */
      }
    }
  }

  /**
   * Surface an informational/diagnostic message through the same channel as
   * HotReload — error listeners see it, nothing crashes. Used for the graceful
   * shutdown logger so drain progress / timeouts are observable.
   */
  #emitSystemInfo(source: string, message: string, kind: 'info' | 'error'): void {
    this.#handleError({
      type: kind === 'error' ? 'system.error' : 'system.info',
      source,
      message,
      severity: kind === 'error' ? 'critical' : 'info',
      timestamp: new Date().toISOString(),
    })
  }
}

export { prettyPrintError }

/**
 * ConsoleKernel — boots the app in console mode and dispatches a command.
 *
 * Console parity: `new Ignitor(...).console().handle(process.argv.slice(2))`.
 *
 * Commands come from two places, as in Console:
 *   1. the app's own `commands/` directory, discovered automatically;
 *   2. `reamrc.commands[]`, which registers commands shipped by packages.
 *
 * The application is booted lazily — only for a command declaring
 * `options.startApp`. A generator has no reason to open a database
 * connection, and paying the boot cost on every `--help` is worse than
 * pointless: it fails on a machine where the DB is simply not running.
 */
export class ConsoleKernel {
  #ignitor: Ignitor
  #started = false

  constructor(ignitor: Ignitor) {
    this.#ignitor = ignitor
  }

  /**
   * Build the console kernel and the function that fills it.
   *
   * Shared by `handle()` (the CLI) and the `consoleApp` façade (programmatic use), so
   * both see exactly the same commands — discovery plus `reamrc.commands` —
   * instead of two loaders drifting apart.
   */
  async build(): Promise<{ kernel: ConsoleKernelInstance; load: () => Promise<void> }> {
    const { Kernel } = await import('./console/Kernel.js')

    const kernel = new Kernel({
      binaryName: 'ream',
      // A `staysAlive` command ends itself through `this.terminate()`; the
      // kernel deliberately does not tear the app down for those.
      onTerminate: async () => {
        if (this.#started) await this.#ignitor.stop()
      },
      startApp: async () => {
        // The façade can be used from an already-running application; starting
        // it a second time would re-register providers.
        if (!this.#ignitor.isStarted()) {
          await this.#ignitor.start()
          this.#started = true
        }
        const app = this.#ignitor.getApp()
        app.container.singleton('consoleKernel', () => kernel)
        return app
      },
    })

    // Discovery is registered as a LOADER, not run beside the kernel: `boot()`
    // is then the single moment commands come in, whether they were found on
    // disk, declared in the rc file, or added by an application's own loader.
    kernel.addLoader(this.#commandLoader(kernel))

    const load = async (): Promise<void> => {
      const aliases = this.#ignitor.getRcFile()?.commandsAliases
      if (aliases !== undefined) {
        for (const [alias, expansion] of Object.entries(aliases)) {
          kernel.addAlias(alias, expansion)
        }
      }
      await kernel.boot()
    }

    return { kernel, load }
  }

  async handle(argv: string[]): Promise<void> {
    const { kernel, load } = await this.build()
    await load()

    let staysAlive = false
    try {
      // `process.execArgv` IS what node was started with — Console's `nodeArgs`,
      // which a command reads to know how the process was launched.
      const result = await kernel.handle(argv, process.execArgv)
      staysAlive = result.staysAlive
    } finally {
      // A throwing command must still release the Ignitor's resources
      // (scheduler tickers, watchers) — otherwise the CLI process hangs.
      // A `staysAlive` command keeps them on purpose.
      if (this.#started && !staysAlive) await this.#ignitor.stop()
    }
  }

  /**
   * The application's commands, as a loader the kernel consumes at boot.
   *
   * Two sources, one collection: the `commands/` directory and the rc file's
   * `commands[]`. Collecting them together is what lets a command listed in
   * both be reported as the duplicate it is.
   */
  #commandLoader(kernel: ConsoleCommandKernel): CommandLoader {
    const found = new Map<string, CommandClass>()

    return {
      getMetaData: async () => {
        await this.#loadFrameworkCommands(found)
        await this.#discoverAppCommands(kernel, found)
        await this.#loadPackageCommands(found)
        // Imported here, not at the top of the file: the console stack is only
        // loaded for a console dispatch, and a static import would pull it into
        // every HTTP boot.
        const { serializeCommand } = await import('./console/Kernel.js')
        return [...found.values()].map(serializeCommand)
      },
      getCommand: async (metadata) => found.get(metadata.commandName) ?? null,
    }
  }

  /**
   * Register the framework's own commands (`@c9up/ream/commands`).
   *
   * AdonisJS lists its equivalent in the rc file, which its starter kit writes.
   * Ream registers them here instead, and first: these were subcommands of the
   * `ream` binary before they were classes, so an application that upgrades
   * would otherwise lose them without ever having asked for them. Loading them
   * first also means an application that ships a command of the same name wins
   * — the later registration replaces this one.
   */
  async #loadFrameworkCommands(found: Map<string, CommandClass>): Promise<void> {
    const loader = await import('./commands/index.js')
    for (const metadata of await loader.getMetaData()) {
      const command = await loader.getCommand(metadata)
      if (command !== null) found.set(command.commandName, command)
    }
  }

  /**
   * Load every command in the app's `commands/` directory.
   *
   * Tolerant by design: a module that does not default-export a command is
   * reported and skipped rather than aborting the whole CLI. Discovery scans a
   * conventional directory, so a stray helper file there must not make
   * `ream list` unusable. Explicitly declared entries (`reamrc.commands`) are
   * held to a stricter standard — see {@link #loadPackageCommands}.
   */
  async #discoverAppCommands(
    kernel: ConsoleCommandKernel,
    found: Map<string, CommandClass>,
  ): Promise<void> {
    const root = this.#ignitor.getAppRoot()
    if (root === undefined) return

    // The framework's own `FsLoader`, with the application's importer plugged
    // in: scanning a directory for commands is written once, and an app that
    // compiles its sources differently only replaces the import.
    const { FsLoader } = await import('./console/loaders.js')
    const importModule = (file: URL): Promise<unknown> => this.#importModule(file)

    const loader = new (class extends FsLoader {
      protected override import(file: URL): Promise<unknown> {
        return importModule(file)
      }
    })(new URL('commands/', root)).onSkipped((fileName) => {
      // Tolerant by design: discovery scans a conventional directory, so a
      // stray helper there must not make `ream list` unusable.
      kernel.logger.warning(`Skipped ${fileName} in commands/ — no default-exported command class.`)
    })

    for (const metadata of await loader.getMetaData()) {
      const command = await loader.getCommand(metadata)
      if (command !== null) found.set(command.commandName, command)
    }
  }

  /**
   * Register commands declared in `reamrc.commands[]` — the channel for
   * commands shipped by packages, which discovery cannot see.
   *
   * Strict: an entry listed by hand that does not resolve to a command is a
   * configuration error, and silently ignoring it is how a command "disappears"
   * with no explanation.
   */
  async #loadPackageCommands(found: Map<string, CommandClass>): Promise<void> {
    const declared = this.#ignitor.getRcFile()?.commands
    if (!declared) return

    for (const entry of declared) {
      const module = await entry()

      // A package with several commands ships ONE loader — `getMetaData()` +
      // `getCommand()` — so its rc entry is one line and `ream list` reads
      // metadata without importing a single command class. That is what makes
      // this channel usable for a package that has six of them, and why
      // requiring a default export per command pushed packages to wire
      // themselves into the CLI binary instead.
      const loader = loaderOf(module)
      if (loader) {
        for (const metadata of await loader.getMetaData()) {
          const loaded = await loader.getCommand(metadata)
          if (loaded !== null) found.set(loaded.commandName, loaded)
        }
        continue
      }

      const command = commandOf(module)
      if (command === undefined) {
        throw Object.assign(
          new E_CONSOLE_INVALID_COMMAND([
            'An entry of reamrc.ts `commands` is neither a command loader nor a default-exported command class.',
          ]),
          {
            help: 'Ship `export function getMetaData()` + `export function getCommand(metadata)` for a package with several commands, or `export default class X { static commandName = "..."; static description = "..."; run() {} }` for one.',
          },
        )
      }

      // The most likely duplicate after the move to auto-discovery: a command
      // living in `commands/` AND still listed by hand. Say so, rather than
      // leaving the user to guess which two registrations collided.
      const existing = found.get(command.commandName)
      if (existing !== undefined && existing !== command) {
        throw Object.assign(new E_CONSOLE_DUPLICATE_COMMAND([command.commandName]), {
          help: 'Commands in commands/ are discovered automatically — remove this entry from reamrc.ts `commands`, which is only for commands shipped by packages.',
        })
      }
      found.set(command.commandName, command)
    }
  }

  /** Honour the app's custom importer when it provided one. */
  async #importModule(file: URL): Promise<unknown> {
    const importer = this.#ignitor.getImporter()
    if (importer === undefined) return import(file.href)

    const root = this.#ignitor.getAppRoot()
    const relative = root === undefined ? file.href : `./${file.href.slice(root.href.length)}`
    return importer(relative)
  }
}

/** The slice of the console kernel this class drives. */
interface ConsoleCommandKernel {
  addAlias(alias: string, expansion: string): unknown
  logger: { warning(message: string): void }
}

/** The command a module default-exports, or undefined when it exports none. */
/**
 * A module that enumerates its own commands — the shape AdonisJS packages ship
 * and the one `CommandLoader` already describes.
 */
function isCommandLoader(mod: unknown): mod is CommandLoader {
  return (
    typeof mod === 'object' &&
    mod !== null &&
    typeof Reflect.get(mod, 'getMetaData') === 'function' &&
    typeof Reflect.get(mod, 'getCommand') === 'function'
  )
}

function loaderOf(mod: unknown): CommandLoader | undefined {
  return isCommandLoader(mod) ? mod : undefined
}

function commandOf(mod: unknown): CommandClass | undefined {
  if (typeof mod !== 'object' || mod === null) return undefined
  const value = Reflect.get(mod, 'default')
  return isCommandClass(value) ? value : undefined
}

async function findAvailablePort(desired: number): Promise<number> {
  const net = await import('node:net')
  for (let port = desired; port < desired + 20; port++) {
    const available = await new Promise<boolean>((resolve) => {
      const server = net.createServer()
      server.listen(port, () => server.close(() => resolve(true)))
      server.on('error', () => resolve(false))
    })
    if (available) return port
  }
  return desired
}

/** An rc `providers` or `preloads` entry, normalised to its object form. */
interface RcEntry {
  file: () => unknown
  environment?: string[]
}

function isThunk(value: unknown): value is () => unknown {
  return typeof value === 'function'
}

/**
 * Normalise an rc entry, or raise the error upstream raises for it: a bare
 * function is the `file` of an entry for every environment.
 */
function rcEntry(entry: unknown, kind: 'provider' | 'preload'): RcEntry {
  if (isThunk(entry)) return { file: entry }
  const file: unknown =
    typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'file') : undefined
  if (!file) {
    throw kind === 'provider'
      ? new E_MISSING_PROVIDER_FILE([inspect(entry)])
      : new E_MISSING_PRELOAD_FILE([inspect(entry)])
  }
  if (!isThunk(file)) {
    throw kind === 'provider'
      ? new E_INVALID_PROVIDER([inspect(entry)])
      : new E_INVALID_PRELOAD_FILE([inspect(entry)])
  }
  const environment: unknown =
    typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'environment') : undefined
  return { file, environment: isStringList(environment) ? environment : undefined }
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/** A provider class constructed with the application. */
type ProviderClass = new (app: AppContext) => ProviderContract

function isProviderClass(value: unknown): value is ProviderClass {
  return typeof value === 'function' && value.toString().startsWith('class ')
}

/**
 * The provider class a provider module exports by default, or the
 * `RuntimeException` upstream raises when it has none, or it is not a class.
 */
function providerClassOf(providerExports: unknown, file: () => unknown): ProviderClass {
  const ProviderClass: unknown =
    typeof providerExports === 'object' && providerExports !== null
      ? Reflect.get(providerExports, 'default')
      : undefined
  if (!ProviderClass) {
    throw new RuntimeException(
      `Invalid exports from "${file.toString()}" provider. It must have a default export`,
    )
  }
  if (!isProviderClass(ProviderClass)) {
    throw new RuntimeException(`Default export from module "${file.toString()}" is not a class`)
  }
  return ProviderClass
}
