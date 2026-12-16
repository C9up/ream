/**
 * Whether a module imports a specifier statically.
 *
 * The resolve hook is told who imports what, but not how: Node hands it the
 * same context for `import x from './a.js'` and for `await import('./a.js')`.
 * The difference decides whether a boundary can be swapped. A dynamic import
 * asks for the module again and gets the new version; a static one bound to
 * the old module at link time and keeps it for the life of the process.
 *
 * So the importer's source is read, and only the question that matters is
 * asked: does a static `import`/`export ... from` statement name this exact
 * specifier? Anything else — a dynamic import, a computed one, nothing found —
 * is left as dynamic, which is how every edge was treated before.
 *
 * The scan is textual, deliberately simple, and errs on the safe side: a
 * statement-like line in a string or comment reads as static and costs a
 * restart, never stale code. `import type` and `export type` are skipped —
 * they are erased and never reach the resolver.
 */

/** Escape a specifier for use inside a regular expression. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function importsStatically(source: string, specifier: string): boolean {
  const statement = new RegExp(
    // At the start of a statement: a line, or after `;` or `}`.
    '(?:^|[;}])\\s*' +
      '(?:import|export)\\s+' +
      // Not a type-only statement, which is erased before it runs.
      '(?!type[\\s{*])' +
      // The clause up to `from`, when there is one (a side-effect import has
      // none). Quotes and `;` end it, so it never runs into another statement.
      '(?:[^;\'"`]*?\\bfrom\\s*)?' +
      `(['"])${escapeRegExp(specifier)}\\1`,
    'm',
  )
  return statement.test(source)
}
