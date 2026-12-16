/**
 * The framework's own commands — `schedule:*` and the `migrate*` trio — and the
 * loader that ships them.
 *
 * They used to be subcommands of the `ream` binary, driving an application
 * through JavaScript embedded in a Rust string literal. These tests cover what
 * that arrangement could not: the outcomes, their exit codes, and the message
 * an operator gets when the provider is not registered.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Application } from '../../src/Application.js'
import { getCommand, getMetaData } from '../../src/commands/index.js'
import Migrate from '../../src/commands/Migrate.js'
import MigrateRollback from '../../src/commands/MigrateRollback.js'
import MigrateStatus from '../../src/commands/MigrateStatus.js'
import ScheduleList from '../../src/commands/ScheduleList.js'
import ScheduleRun from '../../src/commands/ScheduleRun.js'
import { Kernel } from '../../src/console/Kernel.js'
import { Prompt } from '../../src/console/prompts.js'
import { MigrationRegistry } from '../../src/migrations/MigrationRegistry.js'
import type {
  MigrationRunnerContract,
  RegisteredMigrationSource,
} from '../../src/migrations/types.js'
import { defined } from '../__helpers__/defined.js'

interface FakeTask {
  name: string
  cronExpr: string
  timezone: string
  nextRun: number | null
}

function schedulerWith(
  tasks: FakeTask[],
  runTaskNow: (...args: string[]) => unknown = async () => ({
    outcome: 'completed',
    durationMs: 4,
  }),
): Application {
  const application = new Application()
  application.container.singleton('scheduler', () => ({
    listTasks: () => tasks,
    getStats: () => ({
      lastRunMs: 1_700_000_000_000,
      nextRunMs: null,
      runCount: 3,
      successCount: 2,
      errorCount: 1,
      skippedCount: 0,
      avgDurationMs: 12.4,
    }),
    runTaskNow,
  }))
  return application
}

/** Run `command` through a kernel that hands it `application`. */
async function run(
  application: Application | undefined,
  argv: string[],
): Promise<{ output: string; exitCode: number | undefined }> {
  // `startApp` promises an Application. The parameter is `Application |
  // undefined` because one case checks what happens with none — so say that
  // here rather than handing the kernel a promise that may resolve to nothing.
  const kernel = new Kernel({
    startApp: async () => {
      if (application === undefined) throw new Error('no application wired')
      return application
    },
  })
  // `raw` keeps every line in memory instead of printing it.
  kernel.ui.switchMode('raw')
  kernel.register(ScheduleList).register(ScheduleRun)
  const command = await kernel.exec(defined(argv[0]), argv.slice(1))
  return { output: kernel.ui.getLogs().join('\n'), exitCode: command.exitCode }
}

describe('ream > schedule commands', () => {
  it('ships every framework command through the package loader', async () => {
    const metadata = await getMetaData()
    expect(metadata.map((entry) => entry.commandName)).toEqual([
      'migrate',
      'migrate:rollback',
      'migrate:status',
      'schedule:list',
      'schedule:run',
    ])
    // `migrate` has no colon, so it has no namespace — not an empty one.
    expect(metadata[0]?.namespace).toBeNull()
    expect(metadata[1]?.namespace).toBe('migrate')
    // Every one of them needs the application: they read the container.
    expect(metadata.every((entry) => entry.options.startApp === true)).toBe(true)

    const list = metadata.find((entry) => entry.commandName === 'schedule:list')
    expect(list).toBeDefined()
    if (list === undefined) return
    expect(await getCommand(list)).toBe(ScheduleList)
    expect(await getCommand({ ...list, commandName: 'nope' })).toBeNull()
  })

  it('lists the registered tasks with their next run and stats', async () => {
    const application = schedulerWith([
      {
        name: 'reports:daily',
        cronExpr: '0 3 * * *',
        timezone: 'Europe/Paris',
        nextRun: 1_700_000_600_000,
      },
    ])
    const { output } = await run(application, ['schedule:list'])

    expect(output).toContain('NAME')
    expect(output).toContain('TIMEZONE')
    expect(output).toContain('Europe/Paris')
    expect(output).toContain('reports:daily')
    expect(output).toContain('0 3 * * *')
    expect(output).toContain(new Date(1_700_000_600_000).toISOString())
    // runCount / errorCount / rounded average.
    expect(output).toMatch(/\s3\s+1\s+12$/m)
  })

  it('says so when nothing is registered', async () => {
    const { output } = await run(schedulerWith([]), ['schedule:list'])
    expect(output).toContain('No scheduled tasks registered.')
  })

  it('reports a missing ScheduleProvider instead of a container error', async () => {
    const { output, exitCode } = await run(new Application(), ['schedule:list'])
    expect(output).toContain('ScheduleProvider')
    expect(exitCode).toBe(2)
  })

  it('runs one task now and reports how long it took', async () => {
    const runTaskNow = vi.fn(async () => ({ outcome: 'completed', durationMs: 41.6 }))
    const application = schedulerWith([], runTaskNow)
    const { output, exitCode } = await run(application, ['schedule:run', 'reports:daily'])

    expect(runTaskNow).toHaveBeenCalledWith('reports:daily')
    expect(output).toContain('reports:daily completed in 42 ms')
    expect(exitCode).toBe(0)
  })

  it('gives each failure its own exit code', async () => {
    const unknown = await run(
      schedulerWith([], async () => ({ outcome: 'unknown', durationMs: 0 })),
      ['schedule:run', 'typo'],
    )
    expect(unknown.exitCode).toBe(2)
    expect(unknown.output).toContain('schedule:list')

    const busy = await run(
      schedulerWith([], async () => ({ outcome: 'already-running', durationMs: 0 })),
      ['schedule:run', 'reports:daily'],
    )
    expect(busy.exitCode).toBe(3)

    const failed = await run(
      schedulerWith([], async () => ({
        outcome: 'failed',
        durationMs: 8,
        error: { name: 'Error', message: 'upstream refused' },
      })),
      ['schedule:run', 'reports:daily'],
    )
    expect(failed.exitCode).toBe(1)
    expect(failed.output).toContain('upstream refused')
  })

  it('refuses a blank task name without asking the scheduler to run it', async () => {
    const runTaskNow = vi.fn()
    const { exitCode, output } = await run(schedulerWith([], runTaskNow), ['schedule:run', '   '])

    expect(exitCode).toBe(1)
    expect(output).toContain('Task name cannot be empty')
    expect(runTaskNow).not.toHaveBeenCalled()
  })
})

describe('ream > migrate commands', () => {
  /** An application whose `migrations` registry holds `sources`. */
  function registryWith(sources: RegisteredMigrationSource[]): Application {
    const application = new Application()
    const registry = new MigrationRegistry()
    for (const source of sources) registry.register(source)
    application.container.singleton('migrations', () => registry)
    return application
  }

  function source(
    name: string,
    runner: Partial<MigrationRunnerContract>,
  ): RegisteredMigrationSource {
    return {
      name,
      runner: {
        migrate: async () => [],
        rollback: async () => [],
        status: async () => [],
        ...runner,
      },
    }
  }

  async function runMigrate(
    application: Application,
    argv: string[],
    prompt = new Prompt(),
  ): Promise<{ output: string; exitCode: number | undefined }> {
    const kernel = new Kernel({ startApp: async () => application, prompt })
    kernel.ui.switchMode('raw')
    kernel.register(Migrate).register(MigrateRollback).register(MigrateStatus)
    const command = await kernel.exec(defined(argv[0]), argv.slice(1))
    return { output: kernel.ui.getLogs().join('\n'), exitCode: command.exitCode }
  }

  it('tells the boot not to migrate, in all three', () => {
    // Without it the boot applies everything before the command runs, so
    // `migrate` reports nothing to do after the work is done, and
    // `migrate:status` — asked only to look — changes what it reports on.
    for (const Command of [Migrate, MigrateRollback, MigrateStatus]) {
      expect(Command.options).toMatchObject({ startApp: true, drivesMigrations: true })
    }
  })

  it('drives every registered source, prefixed by its name', async () => {
    const order: string[] = []
    const application = registryWith([
      source('atlas', {
        migrate: async () => {
          order.push('atlas')
          return ['0_users']
        },
      }),
      source('eon', {
        migrate: async () => {
          order.push('eon')
          return []
        },
      }),
    ])

    const { output } = await runMigrate(application, ['migrate'])

    // Sequential: two stores on one server would otherwise contend on locks.
    expect(order).toEqual(['atlas', 'eon'])
    expect(output).toContain('[atlas] migrated: 0_users')
    expect(output).toContain('[eon] nothing to migrate.')
  })

  it('restricts the run to --only, and lists the names when it misses', async () => {
    const rolled: string[] = []
    const application = registryWith([
      source('atlas', {
        rollback: async () => {
          rolled.push('atlas')
          return ['0_users']
        },
      }),
      source('eon', {
        rollback: async () => {
          rolled.push('eon')
          return []
        },
      }),
    ])

    const picked = await runMigrate(application, ['migrate:rollback', '--only', 'eon'])
    expect(rolled).toEqual(['eon'])
    expect(picked.output).toContain('[eon] nothing to rollback.')

    const missed = await runMigrate(application, ['migrate:rollback', '--only', 'typo'])
    expect(missed.exitCode).toBe(1)
    expect(missed.output).toContain('Registered: atlas, eon')
  })

  describe('migrate:rollback', () => {
    it('undoes the stores in the reverse of their registration order', async () => {
      const order: string[] = []
      const rollback = (name: string) => async () => {
        order.push(name)
        return []
      }
      const application = registryWith([
        source('atlas', { rollback: rollback('atlas') }),
        source('eon', { rollback: rollback('eon') }),
      ])

      await runMigrate(application, ['migrate:rollback'])

      expect(order).toEqual(['eon', 'atlas'])
    })

    it('passes --batch through to the store named by --only', async () => {
      const rollback = vi.fn(async () => [])
      const application = registryWith([source('atlas', { rollback }), source('eon', {})])

      await runMigrate(application, ['migrate:rollback', '--only', 'atlas', '--batch', '0'])

      expect(rollback).toHaveBeenCalledWith({ force: false, batch: 0 })
    })

    it('refuses --batch across several stores, whose batches are unrelated', async () => {
      const rollback = vi.fn(async () => [])
      const application = registryWith([source('atlas', { rollback }), source('eon', { rollback })])

      const { output, exitCode } = await runMigrate(application, [
        'migrate:rollback',
        '--batch',
        '2',
      ])

      expect(rollback).not.toHaveBeenCalled()
      expect(exitCode).toBe(1)
      expect(output).toContain('pick it with --only')
    })

    it('refuses a --batch that is not a non-negative integer', async () => {
      const rollback = vi.fn(async () => [])
      const { exitCode } = await runMigrate(registryWith([source('atlas', { rollback })]), [
        'migrate:rollback',
        '--batch',
        '1.5',
      ])

      expect(rollback).not.toHaveBeenCalled()
      expect(exitCode).toBe(1)
    })
  })

  it('prints applied and pending migrations with their batch', async () => {
    const application = registryWith([
      source('atlas', {
        status: async () => [
          { name: '0_users', status: 'applied', batch: 1 },
          { name: '1_posts', status: 'pending' },
        ],
      }),
    ])

    const { output } = await runMigrate(application, ['migrate:status'])
    expect(output).toContain('[atlas] ✓ 0_users (batch 1)')
    expect(output).toContain('[atlas] ○ 1_posts')
  })

  describe('in production', () => {
    const CONSENT = 'You are in production environment. Want to continue running migrations?'

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    function migrating(): { application: Application; migrate: ReturnType<typeof vi.fn> } {
      vi.stubEnv('NODE_ENV', 'production')
      const migrate = vi.fn(async () => ['0001_drop_column'])
      return { application: registryWith([source('atlas', { migrate })]), migrate }
    }

    it('migrates nothing when the operator refuses, and exits 1', async () => {
      const { application, migrate } = migrating()
      const prompt = new Prompt()
      prompt.trap(CONSENT).reject()

      const { output, exitCode } = await runMigrate(application, ['migrate'], prompt)

      expect(migrate).not.toHaveBeenCalled()
      expect(exitCode).toBe(1)
      expect(output).toContain('Migrations skipped: production consent not given.')
    })

    it('migrates nothing when no prompt can be shown (a deploy script)', async () => {
      const { application, migrate } = migrating()
      // No trap and no TTY under vitest: the prompt rejects, which is a "no".
      const { exitCode } = await runMigrate(application, ['migrate'])

      expect(migrate).not.toHaveBeenCalled()
      expect(exitCode).toBe(1)
    })

    it('migrates once the operator consents', async () => {
      const { application, migrate } = migrating()
      const prompt = new Prompt()
      prompt.trap(CONSENT).accept()

      const { output } = await runMigrate(application, ['migrate'], prompt)

      expect(migrate).toHaveBeenCalledOnce()
      expect(output).toContain('[atlas] migrated: 0001_drop_column')
    })

    it('migrates without asking under --force', async () => {
      const { application, migrate } = migrating()
      const { exitCode } = await runMigrate(application, ['migrate', '--force'])

      expect(migrate).toHaveBeenCalledOnce()
      expect(exitCode).toBe(0)
    })

    it('rolls back under --force, and tells the runner the operator forced it', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const rollback = vi.fn(async () => ['0001_users'])
      const application = registryWith([source('atlas', { rollback })])

      const { output } = await runMigrate(application, ['migrate:rollback', '--force'])

      expect(rollback).toHaveBeenCalledWith({ force: true })
      expect(output).toContain('[atlas] rolled back: 0001_users')
    })

    it('hands the runner the consent the operator gave at the prompt', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const rollback = vi.fn(async () => [])
      const prompt = new Prompt()
      prompt.trap(CONSENT).accept()

      await runMigrate(registryWith([source('atlas', { rollback })]), ['migrate:rollback'], prompt)

      expect(rollback).toHaveBeenCalledWith({ force: true })
    })

    it('rolls back nothing when the operator refuses', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const rollback = vi.fn(async () => [])
      const prompt = new Prompt()
      prompt.trap(CONSENT).reject()

      const { exitCode } = await runMigrate(
        registryWith([source('atlas', { rollback })]),
        ['migrate:rollback'],
        prompt,
      )

      expect(rollback).not.toHaveBeenCalled()
      expect(exitCode).toBe(1)
    })

    it('lets migrate:status look without asking', async () => {
      vi.stubEnv('NODE_ENV', 'production')
      const status = vi.fn(async () => [])
      const { exitCode } = await runMigrate(registryWith([source('atlas', { status })]), [
        'migrate:status',
      ])

      expect(status).toHaveBeenCalledOnce()
      expect(exitCode).toBe(0)
    })
  })

  it('treats an empty registry as a state, not a failure', async () => {
    const { output, exitCode } = await runMigrate(registryWith([]), ['migrate'])
    expect(output).toContain('No migration source registered.')
    expect(exitCode).toBe(0)
  })
})
