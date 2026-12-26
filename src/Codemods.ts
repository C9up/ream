import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  appendToLiteral,
  findCall,
  findExportDefaultObject,
  isSingleExpression,
  matchClose,
  properties,
  segments,
} from './codemods/source.js'
import {
  E_CODEMODS_FILE_NOT_FOUND,
  E_CODEMODS_INVALID_ENV_VALIDATION,
  E_CODEMODS_INVALID_ENV_VARIABLE,
  E_CODEMODS_INVALID_OPTION,
  E_CODEMODS_MIDDLEWARE_CONFLICT,
  E_CODEMODS_UNRECOGNIZED_SOURCE,
  E_CODEMODS_UNSAFE_PATH,
  E_REAM_STUB_NO_DESTINATION,
  E_REAM_STUB_NOT_FOUND,
  E_REAM_STUB_SYNTAX,
  E_REAM_STUB_UNSAFE_PATH,
} from './errors/codes.js'
import { existingInside } from './pathContainment.js'
import { render as renderTemplate, type StubState } from './stubs/template.js'

export type { StubState }

/** The environments a preload (or provider) entry can be scoped to. */
export type PreloadEnvironment = 'web' | 'console' | 'test' | 'repl'

const PRELOAD_ENVIRONMENTS: readonly PreloadEnvironment[] = ['web', 'console', 'test', 'repl']

/** Validation rules a configure hook adds to `start/env.ts`. */
export interface EnvValidationNode {
  /** Written once, as a banner comment above the rules this call adds. */
  leadingComment?: string
  /** Variable name → rule source, e.g. `{ REDIS_PORT: 'Env.schema.number()' }`. */
  variables: Record<string, string>
  /**
   * Replace a rule the file already has. Off by default, so a rule the user
   * edited survives a re-run; configure hooks pass their `--force` flag.
   */
  overwrite?: boolean
}

/** Options of {@link Codemods.addEnvVars}. */
export interface EnvVarsOptions {
  /**
   * Keys written EMPTY (`KEY=`) to `.env.example`, so a secret's development
   * value never lands in the committed file (AdonisJS `omitFromExample`).
   */
  omitFromExample?: string[]
  /**
   * Replace the line of a key the file already has, in place. Defaults to the
   * codemods' `force` flag, so a value the user set survives a re-run.
   */
  overwrite?: boolean
}

export interface Codemods {
  addProvider(importPath: string): Promise<void>
  addMetaFile(pattern: string, reloadServer?: boolean): Promise<void>
  addEnvVars(vars: Record<string, string>, options?: EnvVarsOptions): Promise<void>
  writeFile(filePath: string, content: string, options?: { force?: boolean }): Promise<void>
  makeUsingStub(
    stubsRoot: string,
    stubPath: string,
    state?: StubState,
    options?: { force?: boolean },
  ): Promise<GeneratedStub>
  registerCommand(importPath: string): Promise<void>
  registerMiddleware(
    importPath: string,
    options?: { tier?: 'server' | 'router'; position?: MiddlewarePosition },
  ): Promise<void>
  defineEnvValidations(definition: EnvValidationNode): Promise<string[]>
  addPreloadFile(modulePath: string, environments?: PreloadEnvironment[]): Promise<void>
}

/** What a stub may interpolate. Scalars only — a stub is text, not a program. */

/** Where a stub landed, and what it wrote there. */
export interface GeneratedStub {
  /** Relative to the project root. */
  path: string
  contents: string
  /**
   * What happened on disk, as in AdonisJS. `skipped`: the file was already
   * there and was left as it is, so what a hook does for a NEW file (declaring
   * the variables it reads, listing its TODOs) does not apply.
   */
  status: WriteStatus
}

export type WriteStatus = 'created' | 'force_created' | 'skipped'

/**
 * A stub, split into the destination it declares and the body it renders.
 *
 * The format is the one `ream-cli`'s generators already read, deliberately:
 * two stub dialects in one framework is a worse tax than the feature is worth.
 *
 *     ---
 *     to: config/visa.ts
 *     ---
 *     export default defineConfig({ ... })
 *
 * Adonis declares the same thing with `{{{ exports({ to: … }) }}}`, which is
 * JavaScript we cannot evaluate here — the front matter is that line, written
 * so a text substitution can read it.
 */
function splitFrontMatter(template: string): { to?: string; body: string } {
  const trimmed = template.replace(/^[\uFEFF\r\n]+/, '')
  if (!trimmed.startsWith('---')) return { body: template }

  const after = trimmed.slice(3).replace(/^\r?\n/, '')
  const end = after.indexOf('\n---')
  if (end === -1) {
    throw new E_REAM_STUB_SYNTAX([
      '[configure] stub front matter opened with `---` but never closed',
    ])
  }
  const block = after.slice(0, end)
  const body = after.slice(end + 4).replace(/^\r?\n/, '')

  let to: string | undefined
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const separator = line.indexOf(':')
    if (separator === -1) {
      throw new E_REAM_STUB_SYNTAX([`[configure] unreadable stub front-matter line: \`${line}\``])
    }
    const key = line.slice(0, separator).trim()
    const value = line.slice(separator + 1).trim()
    if (key === 'to') to = value
    // Any other key is ignored rather than refused: a stub written for a
    // later version of this loader must not break the current one.
  }
  return to === undefined ? { body } : { to, body }
}

type MiddlewareTier = 'server' | 'router'

function isMiddlewareTier(value: unknown): value is MiddlewareTier {
  return value === 'server' || value === 'router'
}

function findTierBlock(
  content: string,
  tier: MiddlewareTier,
): { start: number; end: number } | null {
  // Word-boundary prefix `(?:^|[^A-Za-z0-9_$.])` rejects `customServer.use` / `myRouter.use`
  // when scanning for the canonical `server` / `router` tier. The `.` exclusion also rejects
  // `obj.server.use` shapes. Match[1] captures the literal `<tier>.use([` so we can compute
  // the post-`[` cursor without including the boundary char.
  const marker = new RegExp(
    `(?:^|[^A-Za-z0-9_$.])(${tier}\\.use\\s*\\(\\s*(?:\\/\\*[\\s\\S]*?\\*\\/\\s*)?\\[)`,
  )
  const match = marker.exec(content)
  if (match === null || match[1] === undefined) return null
  const start = match.index + match[0].length
  // The array close pattern `\]\s*,?\s*\)` matches `])`, `],)`, `],\n)`, `]\n)` — every
  // canonical kernel shape produced by `ream new` or hand-formatted by Prettier. Using
  // this pattern (vs a bare `]`) avoids early-truncating the slice on nested `]` inside
  // an array entry — important for the dedup window since we read the slice content for
  // cross-tier collision detection AND per-tier idempotency.
  const closeMatch = /\]\s*,?\s*\)/.exec(content.slice(start))
  if (closeMatch === null) return null
  return { start, end: start + closeMatch.index }
}

/**
 * Where a middleware entry goes in its tier's array: at the end (`after`, the
 * default, as the upstream assembler does) or at the head (`before`). Order is
 * execution order, so a middleware that needs another one's work — a CSRF
 * guard reading the session — is appended after it.
 */
export type MiddlewarePosition = 'before' | 'after'

/**
 * Insert `text` after the last element of the array whose contents span
 * `block`, adding the comma the previous element may lack. A trailing line
 * comment is stepped over so the comma never lands inside it.
 */
function appendToArray(
  content: string,
  block: { start: number; end: number },
  text: string,
): string {
  const inner = content.slice(block.start, block.end)
  const trimmed = inner.trimEnd()
  const insertAt = block.start + trimmed.length
  if (trimmed.trim() === '' || trimmed.endsWith(',')) {
    return `${content.slice(0, insertAt)}${text}${content.slice(insertAt)}`
  }
  const lineStart = trimmed.lastIndexOf('\n') + 1
  const commentAt = trimmed.indexOf('//', lineStart)
  const code = (commentAt === -1 ? trimmed : trimmed.slice(0, commentAt)).trimEnd()
  if (code.trim() === '' || code.endsWith(',')) {
    return `${content.slice(0, insertAt)}${text}${content.slice(insertAt)}`
  }
  const commaAt = block.start + code.length
  return `${content.slice(0, commaAt)},${content.slice(commaAt, insertAt)}${text}${content.slice(insertAt)}`
}

/**
 * Detect line ending (CRLF on Windows checkouts, LF elsewhere) so codemods preserve the file's existing convention.
 * Majority-based: a stray CRLF in an otherwise-LF file must not flip the whole insertion to CRLF.
 */
function detectLineEnding(content: string): '\r\n' | '\n' {
  const crlfCount = (content.match(/\r\n/g) ?? []).length
  const bareLfCount = (content.match(/(?<!\r)\n/g) ?? []).length
  return crlfCount > bareLfCount ? '\r\n' : '\n'
}

/**
 * Refuse to follow a symlink that escapes the project root, and say whether
 * the file exists. Mirrors the guard `writeFile` enforces so `registerCommand`
 * and `registerMiddleware` cannot be tricked into writing outside `root` via a
 * symlinked `reamrc.ts` or `start/kernel.ts`. Checked on the link itself: a
 * link to a path that does not exist yet is refused too, since writing through
 * it would create that path wherever it points.
 */
function assertCanonicallyInside(root: string, filePath: string, displayName: string): boolean {
  return existingInside(
    root,
    filePath,
    (reason) =>
      new E_CODEMODS_UNSAFE_PATH([
        `[configure] Symlink escape detected: ${displayName} — ${reason}`,
      ]),
  )
}

/**
 * The mode a created env file gets: it holds generated secrets (a JWT key, an
 * app key), which other local accounts must not read. An existing file keeps
 * its own mode. NAMED DEVIATION (better than upstream): `@adonisjs/env`'s
 * editor writes with the umask default (and never creates the file).
 */
const SECRET_FILE_MODE = 0o600

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * A module path goes between the quotes of an `import('...')`; anything that
 * could close them, escape or end the line is refused rather than escaped.
 */
const SAFE_MODULE_PATH = /^[^'"`\\\r\n\u2028\u2029]+$/

const BANNER_RULE = '|----------------------------------------------------------'

/** The rules of `definition`, refused before anything is written when unsafe. */
function assertEnvValidations(definition: EnvValidationNode): void {
  const comment = definition.leadingComment
  if (comment !== undefined && (/[\r\n\u2028\u2029]/.test(comment) || comment.includes('*/'))) {
    throw new E_CODEMODS_INVALID_ENV_VALIDATION([
      '[configure] defineEnvValidations: the leading comment must be one line without `*/`',
    ])
  }
  for (const [name, rule] of Object.entries(definition.variables)) {
    if (!ENV_NAME.test(name)) {
      throw new E_CODEMODS_INVALID_ENV_VARIABLE([
        `[configure] defineEnvValidations: '${name}' is not an environment variable name`,
      ])
    }
    if (typeof rule !== 'string' || !isSingleExpression(rule)) {
      throw new E_CODEMODS_INVALID_ENV_VALIDATION([
        `[configure] defineEnvValidations: the rule for ${name} is not one complete expression: ${String(rule)}`,
      ])
    }
  }
}

/** The `{` and `}` of the schema object passed to `Env.create`. */
function locateEnvSchema(content: string): { open: number; close: number } {
  const paren = findCall(content, 'Env.create')
  const parenClose = paren === -1 ? -1 : matchClose(content, paren)
  if (paren === -1 || parenClose === -1) {
    throw new E_CODEMODS_UNRECOGNIZED_SOURCE([
      '[configure] Could not find an Env.create(...) call in start/env.ts — add the validations by hand.',
    ])
  }
  const open = segments(content, paren + 1, parenClose)[1]?.codeStart ?? -1
  const close = content[open] === '{' ? matchClose(content, open) : -1
  if (close === -1) {
    throw new E_CODEMODS_UNRECOGNIZED_SOURCE([
      '[configure] The second argument of Env.create in start/env.ts is not an object literal — add the validations by hand.',
    ])
  }
  return { open, close }
}

/** The `{` and `}` of the object `reamrc.ts` exports (through `defineConfig` or bare). */
function locateRcObject(content: string): { open: number; close: number } | null {
  const paren = findCall(content, 'defineConfig')
  let open = -1
  if (paren !== -1) {
    const parenClose = matchClose(content, paren)
    if (parenClose !== -1) open = segments(content, paren + 1, parenClose)[0]?.codeStart ?? -1
  } else {
    open = findExportDefaultObject(content)
  }
  const close = open !== -1 && content[open] === '{' ? matchClose(content, open) : -1
  return close === -1 ? null : { open, close }
}

/** The module an rc array element lazily imports. */
function importedModule(element: string): string | undefined {
  return /import\s*\(\s*(['"])([^'"]*)\1\s*\)/.exec(element)?.[2]
}

export function createCodemods(options?: { force?: boolean; cwd?: string }): Codemods {
  const force = options?.force ?? false
  const root = path.resolve(options?.cwd ?? process.cwd())

  /**
   * The one place a file reaches the disk.
   *
   * Shared by `writeFile` and `makeUsingStub` rather than copied, because what
   * it does is not writing — it is refusing to write outside the project, to
   * follow a symlink out of it, or over something that already exists.
   */
  async function writeGuarded(
    filePath: string,
    content: string,
    shouldOverwrite: boolean,
  ): Promise<WriteStatus> {
    if (path.isAbsolute(filePath)) {
      throw new E_CODEMODS_UNSAFE_PATH([`[configure] Absolute paths not allowed: ${filePath}`])
    }
    const resolved = path.resolve(root, filePath)
    if (!resolved.startsWith(root + path.sep) && resolved !== root) {
      throw new E_CODEMODS_UNSAFE_PATH([
        `[configure] Refusing to write outside project root: ${filePath}`,
      ])
    }

    const exists = assertCanonicallyInside(root, resolved, filePath)
    if (exists && !shouldOverwrite) return 'skipped'

    const dir = path.dirname(resolved)
    fs.mkdirSync(dir, { recursive: true })

    const canonRoot = fs.realpathSync(root)
    const canonDir = fs.realpathSync(dir)
    if (!canonDir.startsWith(canonRoot + path.sep) && canonDir !== canonRoot) {
      throw new E_CODEMODS_UNSAFE_PATH([
        `[configure] Symlink escape detected: ${filePath} — directory resolves outside project root`,
      ])
    }

    // `wx` for a new file: a link planted between the check and the write
    // makes the open fail instead of being followed.
    fs.writeFileSync(resolved, content, exists ? undefined : { flag: 'wx' })
    return exists ? 'force_created' : 'created'
  }

  return {
    /**
     * Insert a provider import into `reamrc.ts` by string manipulation.
     *
     * KNOWN LIMITATION: this is a regex-based codemod, not a TS AST
     * transform. It works for the canonical `providers: [ ... ]` shape
     * emitted by `ream new` and tolerates comments/whitespace around
     * the array literal. It does NOT handle unusual shapes such as
     * providers declared via a spread, a ternary, a `const providers =
     * [...]` extracted above the config object, or a `providers:`
     * identifier that appears inside a string literal or block comment
     * elsewhere in the file. For those cases, edit `reamrc.ts` by hand.
     * A full AST-based rewrite is tracked separately.
     */
    async addProvider(importPath: string): Promise<void> {
      const rcPath = path.join(root, 'reamrc.ts')
      if (!fs.existsSync(rcPath)) {
        throw new E_CODEMODS_FILE_NOT_FOUND([
          `[configure] reamrc.ts not found — cannot register provider ${importPath}. Run 'ream new' first.`,
        ])
      }
      // Same symlink-containment guard registerCommand/registerMiddleware/
      // writeFile apply — a symlinked reamrc.ts must not redirect the
      // write outside the project root.
      assertCanonicallyInside(root, rcPath, 'reamrc.ts')

      let content = fs.readFileSync(rcPath, 'utf8')
      // Dedup check — any mention of the exact import path is treated
      // as an existing registration. This is a coarse heuristic but
      // safe because `importPath` is typically a package path like
      // `@c9up/atlas/providers`, which should not appear in comments
      // or unrelated strings in a typical `reamrc.ts`.
      if (content.includes(`'${importPath}'`) || content.includes(`"${importPath}"`)) return

      const entry = `    () => import('${importPath}'),`
      // Marker tolerates extra whitespace and optional trailing comments
      // between `providers:` and `[`. Still brittle to string-literal
      // false-positives (see doc above).
      const marker = /providers\s*:\s*(?:\/\*[\s\S]*?\*\/\s*)?\[/
      const match = marker.exec(content)
      if (!match) {
        throw new E_CODEMODS_UNRECOGNIZED_SOURCE([
          `[configure] Could not find 'providers: [' in reamrc.ts — provider ${importPath} not added. Check your reamrc.ts format.`,
        ])
      }
      const insertAt = match.index + match[0].length
      const eol = detectLineEnding(content)
      content = `${content.slice(0, insertAt)}${eol}${entry}${content.slice(insertAt)}`
      fs.writeFileSync(rcPath, content)
    },

    /**
     * Record a non-module file the application owns.
     *
     * A package calls this from `configure()` so its files reach the build:
     * `addMetaFile('resources/lang/**\/*.json', false)`. The second argument
     * is DELIBERATELY explicit at every call site — whether an edit costs a
     * development restart is the decision the entry exists to record.
     *
     * Same regex codemod as `addProvider`, and the same limits: a `metaFiles`
     * assembled by a spread or extracted into a `const` above the config is not
     * rewritten. The block is created when absent, which `addProvider` cannot
     * do — `providers` is always there, `metaFiles` usually is not.
     */
    async addMetaFile(pattern: string, reloadServer = false): Promise<void> {
      const rcPath = path.join(root, 'reamrc.ts')
      if (!fs.existsSync(rcPath)) {
        throw new E_CODEMODS_FILE_NOT_FOUND([
          `[configure] reamrc.ts not found — cannot register meta file ${pattern}. Run 'ream new' first.`,
        ])
      }
      assertCanonicallyInside(root, rcPath, 'reamrc.ts')

      let content = fs.readFileSync(rcPath, 'utf8')
      // Dedup on the PATTERN alone: the same glob registered twice with
      // different flags is a contradiction, and the first one wins rather than
      // both being written.
      if (content.includes(`'${pattern}'`) || content.includes(`"${pattern}"`)) return

      const eol = detectLineEnding(content)
      const entry = `    { pattern: '${pattern}', reloadServer: ${reloadServer} },`

      const existing = /metaFiles\s*:\s*(?:\/\*[\s\S]*?\*\/\s*)?\[/.exec(content)
      if (existing !== null) {
        const insertAt = existing.index + existing[0].length
        content = `${content.slice(0, insertAt)}${eol}${entry}${content.slice(insertAt)}`
        fs.writeFileSync(rcPath, content)
        return
      }

      // No block yet — open one beside `providers`, which every rc file has.
      const providers = /providers\s*:\s*(?:\/\*[\s\S]*?\*\/\s*)?\[/.exec(content)
      if (providers === null) {
        throw new E_CODEMODS_UNRECOGNIZED_SOURCE([
          `[configure] Could not find 'providers: [' in reamrc.ts — meta file ${pattern} not added. Check your reamrc.ts format.`,
        ])
      }
      const blockAt = providers.index
      const block = `metaFiles: [${eol}${entry}${eol}  ],${eol}  `
      content = `${content.slice(0, blockAt)}${block}${content.slice(blockAt)}`
      fs.writeFileSync(rcPath, content)
    },

    /**
     * Add variables to `.env` and, when the project has one, `.env.example`
     * (AdonisJS `defineEnvVariables`). `.env` is created when missing; the
     * example file is only ever edited, never created.
     *
     * DEVIATION (named): upstream replaces a key's existing line every time.
     * Here that takes `overwrite` (or the `--force` the codemods were built
     * with): a configure hook re-run after an upgrade must not reset the
     * values the user put in their own `.env`.
     */
    async addEnvVars(vars: Record<string, string>, options: EnvVarsOptions = {}): Promise<void> {
      // Validated before anything is written: a line break in a value (or a
      // key) would inject a variable line of the caller's choosing.
      for (const [key, value] of Object.entries(vars)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          throw new E_CODEMODS_INVALID_ENV_VARIABLE([
            `[configure] "${key}" is not a valid environment variable name`,
          ])
        }
        if (/[\r\n]/.test(value)) {
          throw new E_CODEMODS_INVALID_ENV_VARIABLE([
            `[configure] The value of ${key} contains a line break`,
          ])
        }
      }
      const overwrite = options.overwrite ?? force
      const omitted = new Set(options.omitFromExample ?? [])

      const files = [
        { name: '.env', create: true, example: false },
        { name: '.env.example', create: false, example: true },
      ]
      for (const file of files) {
        const filePath = path.join(root, file.name)
        // A symlinked env file must not redirect the write outside the root.
        const exists = assertCanonicallyInside(root, filePath, file.name)
        if (!exists && !file.create) continue
        const original = exists ? fs.readFileSync(filePath, 'utf8') : ''
        const lines = original === '' ? [] : original.replace(/\r?\n$/, '').split(/\r?\n/)
        let changed = false

        for (const [key, value] of Object.entries(vars)) {
          const line = file.example && omitted.has(key) ? `${key}=` : `${key}=${value}`
          const index = lines.findIndex((existing) => existing.startsWith(`${key}=`))
          if (index === -1) {
            lines.push(line)
            changed = true
          } else if (overwrite && lines[index] !== line) {
            lines[index] = line
            changed = true
          }
        }

        // The file's own line ending is kept: a CRLF `.env` stays CRLF.
        const eol = original.includes('\r\n') ? '\r\n' : '\n'
        if (!changed) continue
        // Created owner-only, and with `wx`: a link planted meanwhile fails the
        // open rather than receiving the secrets.
        fs.writeFileSync(
          filePath,
          `${lines.join(eol)}${eol}`,
          exists ? undefined : { flag: 'wx', mode: SECRET_FILE_MODE },
        )
      }
    },

    async writeFile(filePath: string, content: string, opts?: { force?: boolean }): Promise<void> {
      await writeGuarded(filePath, content, opts?.force ?? force)
    },

    /**
     * Render a stub and write it where the stub says.
     *
     * The application's own copy wins: a stub published to `stubs/<stubPath>`
     * is used instead of the package's, which is what lets someone change the
     * config a package generates without forking it. Adonis calls the same
     * thing "searches in publishTarget first"; `ream-cli` already does it for
     * the `make:` generators, and this is the same rule on the configure side.
     *
     * A package therefore names its stub after itself — `config/visa.stub`,
     * not `config.stub` — or two packages would publish to the same path.
     */
    async makeUsingStub(
      stubsRoot: string,
      stubPath: string,
      state: StubState = {},
      opts?: { force?: boolean },
    ): Promise<GeneratedStub> {
      if (stubPath.includes('..') || path.isAbsolute(stubPath)) {
        throw new E_REAM_STUB_UNSAFE_PATH([`[configure] Unsafe stub path: ${stubPath}`])
      }

      const published = path.resolve(root, 'stubs', stubPath)
      const shipped = path.resolve(stubsRoot, stubPath)
      const source = fs.existsSync(published) ? published : shipped
      if (!fs.existsSync(source)) {
        throw new E_REAM_STUB_NOT_FOUND([
          `[configure] Stub not found: ${stubPath} (looked in ${stubsRoot})`,
        ])
      }

      const raw = fs.readFileSync(source, 'utf8')
      const { to, body } = splitFrontMatter(raw)
      if (to === undefined) {
        // Without it there is nowhere to put the file, and guessing from the
        // stub's own name would put a package's config wherever it was named.
        throw new E_REAM_STUB_NO_DESTINATION([
          `[configure] Stub ${stubPath} declares no destination — add a \`to:\` front matter line.`,
        ])
      }

      // The destination goes through the engine too: `to: config/{{ name }}.ts`
      // is the reason a single stub can serve several outputs.
      const destination = renderTemplate(to, state)
      const contents = renderTemplate(body, state)
      const status = await writeGuarded(destination, contents, opts?.force ?? force)
      return { path: destination, contents, status }
    },

    /**
     * Insert a command import into `reamrc.ts` `commands: [ ... ]` array.
     *
     * Mirrors `addProvider`'s shape: regex-based codemod (NOT a TS AST
     * transform), idempotent string-match dedup against the exact import
     * path quoted, `[configure]` error prefix on failure.
     *
     * Bootstraps the `commands:` field when absent — inserts immediately
     * after the existing `providers: [...]` block when present, otherwise
     * before the closing `})` of `defineConfig({...})`. The field is
     * optional in `ReamrcConfig` (Ignitor.ts:55), so adding it is
     * non-breaking.
     *
     * Indent convention: inserted entries use 4-space indent, matching the
     * canonical depth-2 nesting inside `defineConfig({ providers: [ ... ] })`.
     * (registerMiddleware uses 2-space indent because its target is the
     * depth-1 `<tier>.use([ ... ])` call in `start/kernel.ts`.)
     *
     * Marker anchoring: top-level fields of `defineConfig({...})` are
     * anchored to start-of-line + ≤4 leading spaces to reject false matches
     * inside nested objects (e.g. a `tests: { commands: [...] }` field
     * higher in `reamrc.ts`).
     */
    async registerCommand(importPath: string): Promise<void> {
      const rcPath = path.join(root, 'reamrc.ts')
      if (!fs.existsSync(rcPath)) {
        throw new E_CODEMODS_FILE_NOT_FOUND([
          `[configure] reamrc.ts not found — cannot register command ${importPath}. Run 'ream new' first.`,
        ])
      }
      assertCanonicallyInside(root, rcPath, 'reamrc.ts')

      let content = fs.readFileSync(rcPath, 'utf8')
      if (content.includes(`'${importPath}'`) || content.includes(`"${importPath}"`)) return

      const eol = detectLineEnding(content)
      const entry = `    () => import('${importPath}'),`

      // Anchor `commands:` to start-of-line + ≤4 leading spaces (top-level field of
      // `defineConfig({...})`). Rejects nested matches like `tests: { commands: [...] }`.
      const arrayMarker = /^[ \t]{0,4}commands\s*:\s*(?:\/\*[\s\S]*?\*\/\s*)?\[/m
      const arrayMatch = arrayMarker.exec(content)
      if (arrayMatch !== null) {
        const insertAt = arrayMatch.index + arrayMatch[0].length
        content = `${content.slice(0, insertAt)}${eol}${entry}${content.slice(insertAt)}`
        fs.writeFileSync(rcPath, content)
        return
      }

      const block = `  commands: [${eol}${entry}${eol}  ],${eol}`

      // Same start-of-line anchor as the commands marker — rejects nested `providers:`.
      // Note: the non-greedy `\[[\s\S]*?\]` still finds the FIRST `]` after `providers:`,
      // so a top-level `providers: [...]` containing nested `]` (e.g. tuple-typed entries)
      // can still mis-match. Rare in practice; if hit, the user's reamrc.ts is in a shape
      // the regex codemod cannot safely manipulate — they should add `commands: []`
      // manually and re-run, or fall through to the defineConfig-close fallback below.
      const providersEndMarker = /^[ \t]{0,4}providers\s*:\s*\[[\s\S]*?\],?[ \t]*\r?\n/m
      const providersEnd = providersEndMarker.exec(content)
      if (providersEnd !== null) {
        const insertAt = providersEnd.index + providersEnd[0].length
        content = `${content.slice(0, insertAt)}${block}${content.slice(insertAt)}`
        fs.writeFileSync(rcPath, content)
        return
      }

      // Use the LAST `})` in the file (conventionally the `defineConfig({...})` close in a
      // canonical `export default defineConfig({...})` reamrc). `lastIndexOf` avoids the
      // /m-anchored `exec` returning the FIRST line ending in `})` — which would mis-target
      // a helper above defineConfig like `const helper = makeProviders({ eager: true })`.
      const defineCloseIdx = content.lastIndexOf('})')
      if (defineCloseIdx !== -1) {
        content = `${content.slice(0, defineCloseIdx)}${block}${content.slice(defineCloseIdx)}`
        fs.writeFileSync(rcPath, content)
        return
      }

      throw new E_CODEMODS_UNRECOGNIZED_SOURCE([
        `[configure] Could not find 'defineConfig({ ... })' in reamrc.ts — command ${importPath} not added. Check your reamrc.ts format.`,
      ])
    },

    /**
     * Insert a middleware import into `start/kernel.ts` `<tier>.use([ ... ])`
     * array. `tier` defaults to `'router'` (matched routes only) — the
     * conservative choice that does not run on 404s. Set `tier: 'server'`
     * for middleware that must run on every request including 404s
     * (security headers, request-id, structured logging).
     *
     * Mirrors `addProvider`'s shape: regex-based codemod, idempotent
     * per-tier string-match dedup, `[configure]` error prefix.
     *
     * KNOWN LIMITATION: does NOT bootstrap a missing `<tier>.use([])`
     * block. Unlike `commands`, the `server.use` / `router.use` calls
     * are user-authored idiom in `start/kernel.ts`, not a config-shape
     * contract — synthesising them would require also synthesising the
     * `import server from '@c9up/ream/services/server'` boilerplate, and
     * is footgun-prone if the user has renamed identifiers. When the
     * targeted block is absent, this method errors and asks the user
     * to add the block manually.
     *
     * Cross-tier collision is rejected: registering the same import path
     * in BOTH `server` and `router` tiers is almost certainly a mistake;
     * the second call throws `[configure] middleware <importPath> is
     * already registered in <other-tier> tier`.
     *
     * Indent convention: inserted entries use 2-space indent, matching
     * the canonical depth-1 nesting inside `<tier>.use([ ... ])` at the
     * top of `start/kernel.ts`. (registerCommand uses 4-space indent
     * because its target is the depth-2 `defineConfig({ commands: [ ... ] })`
     * block in `reamrc.ts`.)
     */
    async registerMiddleware(
      importPath: string,
      options?: { tier?: MiddlewareTier; position?: MiddlewarePosition },
    ): Promise<void> {
      const position = options?.position ?? 'after'
      if (position !== 'before' && position !== 'after') {
        throw new E_CODEMODS_INVALID_OPTION([
          `[configure] Invalid middleware position: '${String(position)}'. Expected 'before' or 'after'.`,
        ])
      }
      const requestedTier = options?.tier ?? 'router'
      if (!isMiddlewareTier(requestedTier)) {
        throw new E_CODEMODS_INVALID_OPTION([
          `[configure] Invalid middleware tier: '${String(requestedTier)}'. Expected 'server' or 'router'.`,
        ])
      }

      const tier: MiddlewareTier = requestedTier
      const otherTier: MiddlewareTier = tier === 'server' ? 'router' : 'server'

      const kernelPath = path.join(root, 'start', 'kernel.ts')
      if (!fs.existsSync(kernelPath)) {
        throw new E_CODEMODS_FILE_NOT_FOUND([
          `[configure] start/kernel.ts not found — cannot register middleware ${importPath}. Run 'ream new' first or create the file from the installation guide.`,
        ])
      }
      assertCanonicallyInside(root, kernelPath, 'start/kernel.ts')

      let content = fs.readFileSync(kernelPath, 'utf8')

      const otherBlock = findTierBlock(content, otherTier)
      if (otherBlock !== null) {
        const otherSlice = content.slice(otherBlock.start, otherBlock.end)
        if (otherSlice.includes(`'${importPath}'`) || otherSlice.includes(`"${importPath}"`)) {
          throw new E_CODEMODS_MIDDLEWARE_CONFLICT([importPath, otherTier, tier])
        }
      }

      const targetBlock = findTierBlock(content, tier)
      if (targetBlock === null) {
        throw new E_CODEMODS_UNRECOGNIZED_SOURCE([
          `[configure] Could not find '${tier}.use([' in start/kernel.ts — middleware ${importPath} not added. Add the block manually or check your start/kernel.ts format.`,
        ])
      }

      const targetSlice = content.slice(targetBlock.start, targetBlock.end)
      if (targetSlice.includes(`'${importPath}'`) || targetSlice.includes(`"${importPath}"`)) {
        return
      }

      const eol = detectLineEnding(content)
      const entry = `  () => import('${importPath}'),`
      content =
        position === 'before'
          ? `${content.slice(0, targetBlock.start)}${eol}${entry}${content.slice(targetBlock.start)}`
          : appendToArray(content, targetBlock, `${eol}${entry}`)
      fs.writeFileSync(kernelPath, content)
    },

    /**
     * Add validation rules to the schema `start/env.ts` passes to
     * `Env.create`, so the variables a package writes to `.env` are checked
     * at boot like the app's own.
     *
     * A rule already in the file is left alone, unless `overwrite` is set:
     * the user may have tightened it. Returns the variables kept that way
     * with a rule different from the one asked for, so the caller can say
     * so. The banner comment is written only when the first new rule comes
     * before any variable the file already had.
     */
    async defineEnvValidations(definition: EnvValidationNode): Promise<string[]> {
      const envPath = path.join(root, 'start', 'env.ts')
      if (!fs.existsSync(envPath)) {
        throw new E_CODEMODS_FILE_NOT_FOUND([
          `[configure] start/env.ts not found — cannot add the validations for ${Object.keys(definition.variables).join(', ')}.`,
        ])
      }
      assertCanonicallyInside(root, envPath, 'start/env.ts')
      assertEnvValidations(definition)

      const original = fs.readFileSync(envPath, 'utf8')
      const eol = detectLineEnding(original)
      let content = original
      const schema = locateEnvSchema(content)
      const existing = new Map(
        properties(content, schema.open, schema.close).map((property) => [property.key, property]),
      )

      const kept: string[] = []
      const replacements: Array<{ start: number; end: number; text: string }> = []
      const additions: Array<[string, string]> = []
      let shouldAddComment = true
      let decorate = false
      for (const [name, rule] of Object.entries(definition.variables)) {
        const property = existing.get(name)
        if (property === undefined) {
          if (additions.length === 0) decorate = shouldAddComment
          shouldAddComment = false
          additions.push([name, rule])
          continue
        }
        shouldAddComment = false
        const current = content.slice(property.valueStart, property.valueEnd)
        if (definition.overwrite) {
          replacements.push({ start: property.valueStart, end: property.valueEnd, text: rule })
        } else if (current.replace(/\s+/g, '') !== rule.replace(/\s+/g, '')) {
          kept.push(name)
        }
      }

      for (const { start, end, text } of replacements.sort((a, b) => b.start - a.start)) {
        content = `${content.slice(0, start)}${text}${content.slice(end)}`
      }

      if (additions.length > 0) {
        const { open, close } = locateEnvSchema(content)
        const comment = definition.leadingComment
        content = appendToLiteral(
          content,
          open,
          close,
          eol,
          (indent) => [
            ...(decorate && comment !== undefined
              ? [
                  `${indent}/*`,
                  `${indent}${BANNER_RULE}`,
                  `${indent}| ${comment}`,
                  `${indent}${BANNER_RULE}`,
                  `${indent}*/`,
                ]
              : []),
            ...additions.map(([name, rule]) => `${indent}${name}: ${rule},`),
          ],
          decorate,
        )
      }

      if (content !== original) fs.writeFileSync(envPath, content)
      return kept
    },

    /**
     * Register a preload file in `reamrc.ts`, appended to `preloads` (the
     * array is created when absent). Listing only some environments writes
     * a `{ file, environment }` entry; none, or all of them, a plain lazy
     * import. A module already in `preloads` is left as it is.
     */
    async addPreloadFile(modulePath: string, environments?: PreloadEnvironment[]): Promise<void> {
      if (!SAFE_MODULE_PATH.test(modulePath)) {
        throw new E_CODEMODS_UNSAFE_PATH([
          `[configure] Unsafe preload module path: ${JSON.stringify(modulePath)}`,
        ])
      }
      for (const environment of environments ?? []) {
        if (!PRELOAD_ENVIRONMENTS.includes(environment)) {
          throw new E_CODEMODS_INVALID_OPTION([
            `[configure] Unknown environment '${String(environment)}' for preload ${modulePath}. Expected one of ${PRELOAD_ENVIRONMENTS.join(', ')}.`,
          ])
        }
      }

      const rcPath = path.join(root, 'reamrc.ts')
      if (!fs.existsSync(rcPath)) {
        throw new E_CODEMODS_FILE_NOT_FOUND([
          `[configure] reamrc.ts not found — cannot register preload ${modulePath}. Run 'ream new' first.`,
        ])
      }
      assertCanonicallyInside(root, rcPath, 'reamrc.ts')

      const content = fs.readFileSync(rcPath, 'utf8')
      const eol = detectLineEnding(content)
      const config = locateRcObject(content)
      if (config === null) {
        throw new E_CODEMODS_UNRECOGNIZED_SOURCE([
          `[configure] Could not find 'defineConfig({ ... })' in reamrc.ts — preload ${modulePath} not added.`,
        ])
      }

      // Scoped only when it actually leaves an environment out.
      const scope = PRELOAD_ENVIRONMENTS.some(
        (environment) => environments !== undefined && !environments.includes(environment),
      )
        ? environments
        : undefined
      const entry = (indent: string): string[] =>
        scope
          ? [
              `${indent}{`,
              `${indent}  file: () => import('${modulePath}'),`,
              `${indent}  environment: [${scope.map((e) => `'${e}'`).join(', ')}],`,
              `${indent}},`,
            ]
          : [`${indent}() => import('${modulePath}'),`]

      const preloads = properties(content, config.open, config.close).find(
        (property) => property.key === 'preloads',
      )
      if (preloads === undefined) {
        fs.writeFileSync(
          rcPath,
          appendToLiteral(content, config.open, config.close, eol, (indent) => [
            `${indent}preloads: [`,
            ...entry(`${indent}  `),
            `${indent}],`,
          ]),
        )
        return
      }

      const arrayClose =
        content[preloads.valueStart] === '[' ? matchClose(content, preloads.valueStart) : -1
      if (arrayClose === -1) {
        throw new E_CODEMODS_UNRECOGNIZED_SOURCE([
          `[configure] reamrc.ts declares preloads as something other than an array literal — add ${modulePath} by hand.`,
        ])
      }
      const registered = segments(content, preloads.valueStart + 1, arrayClose).some(
        (element) => importedModule(content.slice(element.codeStart, element.end)) === modulePath,
      )
      if (registered) return
      fs.writeFileSync(
        rcPath,
        appendToLiteral(content, preloads.valueStart, arrayClose, eol, entry),
      )
    },
  }
}
