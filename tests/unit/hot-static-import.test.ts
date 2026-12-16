import { describe, expect, it } from 'vitest'
import { importsStatically } from '../../src/dev/staticImport.js'

/**
 * Telling a static import of a boundary from a dynamic one.
 *
 * Getting it wrong one way swaps a module whose importer keeps the old code;
 * the other way costs a restart. The scan leans to the restart.
 */
describe('dev > importsStatically', () => {
  const spec = '#controllers/users_controller'

  it.each([
    [`import UsersController from '${spec}'`],
    [`import { a, b } from "${spec}"`],
    [`import * as users from '${spec}'`],
    [`import Default, { named } from '${spec}';`],
    [`import {\n  a,\n  b,\n} from '${spec}'`],
    [`import '${spec}'`],
    [`export { default } from '${spec}'`],
    [`export * from '${spec}'`],
    [`const x = 1; import y from '${spec}'`],
    [`import typeorm from '${spec}'`],
  ])('reads %j as static', (source) => {
    expect(importsStatically(source, spec)).toBe(true)
  })

  it.each([
    [`const UsersController = () => import('${spec}')`],
    [`router.get('/', [() => import("${spec}"), 'index'])`],
    [`await import ('${spec}')`],
    [`import type UsersController from '${spec}'`],
    [`import type { Shape } from '${spec}'`],
    [`export type { Shape } from '${spec}'`],
    [`// import UsersController from '${spec}'`],
    [`import Other from '${spec}_v2'`],
    [`import Other from '#controllers/other'\nconst lazy = () => import('${spec}')`],
  ])('reads %j as not static', (source) => {
    expect(importsStatically(source, spec)).toBe(false)
  })

  it('takes the specifier literally, not as a pattern', () => {
    expect(importsStatically(`import a from '../app/aXjs'`, '../app/a.js')).toBe(false)
    expect(importsStatically(`import a from '../app/a.js'`, '../app/a.js')).toBe(true)
  })
})
