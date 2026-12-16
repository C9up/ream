/** `migrate:rollback` — undo the last batch, in every registered store. */

import { flags } from '../console/decorators.js'
import type { RegisteredMigrationSource } from '../migrations/types.js'
import { MigrateBase } from './MigrateBase.js'

export default class MigrateRollback extends MigrateBase {
  static override commandName = 'migrate:rollback'
  static override description = 'Roll back the last batch for every registered migration source'

  @flags.boolean({ description: 'Explicitly force to run migrations in production' })
  declare force?: boolean

  @flags.number({
    description: 'Roll back everything applied after this batch. Use 0 to roll back all',
  })
  declare batch?: number

  protected override async plan(
    sources: readonly RegisteredMigrationSource[],
  ): Promise<readonly RegisteredMigrationSource[] | undefined> {
    if (this.batch !== undefined) {
      if (!Number.isInteger(this.batch) || this.batch < 0) {
        this.logger.error(`--batch must be a non-negative integer, got ${String(this.batch)}.`)
        this.exitCode = 1
        return undefined
      }
      // NAMED DEVIATION - Lucid has one store, so a batch number is never
      // ambiguous there. Here each store numbers its own batches: batch 3 of
      // one says nothing about another, so `--batch` needs `--only`.
      if (sources.length > 1) {
        this.logger.error('--batch numbers belong to one store: pick it with --only.')
        this.logger.error(`  Registered: ${sources.map((source) => source.name).join(', ')}`)
        this.exitCode = 1
        return undefined
      }
    }
    if (!(await this.productionConsent(this.force))) return undefined
    // The reverse of `migrate`: a store registered later may build on one
    // registered earlier, so it is undone first.
    return [...sources].reverse()
  }

  protected async migrateSource(source: RegisteredMigrationSource): Promise<void> {
    // Reaching here in production means the operator consented (flag or
    // prompt), which is what a runner's production guard waits for: without
    // it atlas's runner refuses with "Pass { force: true }", which the
    // command had no way to pass.
    const force = this.force === true || this.app.inProduction
    const rolled = await source.runner.rollback(
      this.batch === undefined ? { force } : { force, batch: this.batch },
    )
    if (rolled.length === 0) {
      this.report(source, 'nothing to rollback.')
      return
    }
    for (const name of rolled) this.report(source, `rolled back: ${name}`)
  }
}
