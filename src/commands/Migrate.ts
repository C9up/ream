/** `migrate` — apply every pending migration, in every registered store. */

import { flags } from '../console/decorators.js'
import type { RegisteredMigrationSource } from '../migrations/types.js'
import { MigrateBase } from './MigrateBase.js'

export default class Migrate extends MigrateBase {
  static override commandName = 'migrate'
  static override description = 'Run pending migrations for every registered migration source'

  // A forward migration can drop or rewrite data as surely as a rollback, so it
  // takes the same production gate (Lucid `migration:run`).
  @flags.boolean({ description: 'Explicitly force to run migrations in production' })
  declare force?: boolean

  protected override async plan(
    sources: readonly RegisteredMigrationSource[],
  ): Promise<readonly RegisteredMigrationSource[] | undefined> {
    return (await this.productionConsent(this.force)) ? sources : undefined
  }

  protected async migrateSource(source: RegisteredMigrationSource): Promise<void> {
    const executed = await source.runner.migrate()
    if (executed.length === 0) {
      this.report(source, 'nothing to migrate.')
      return
    }
    for (const name of executed) this.report(source, `migrated: ${name}`)
  }
}
