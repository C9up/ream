import 'reflect-metadata'
import { describe, expect, it, vi } from 'vitest'
import type { ContextLogger } from '../../src/http/HttpContext.js'
import type { AppContext, LockBackend, ScheduleEvent, SchedulerConfig } from '../../src/index.js'
import { Container, MemoryLockBackend, ScheduleProvider, Scheduler } from '../../src/index.js'

/** An app whose config store answers only for `scheduler`. */
function buildApp(scheduler?: SchedulerConfig, container = new Container()): AppContext {
  return {
    container,
    config: {
      get: (key: string) => (key === 'scheduler' ? scheduler : undefined),
      set: () => {},
    },
  } as unknown as AppContext
}

describe('ScheduleProvider > config/scheduler.ts', () => {
  it('builds the lock the config names', () => {
    const built = vi.fn(() => new MemoryLockBackend())

    new ScheduleProvider(buildApp({ lock: built }))

    // The config file cannot build it itself — it is read before the
    // connection a Redis lock needs exists — so the provider calls the
    // factory, once.
    expect(built).toHaveBeenCalledTimes(1)
  })

  it('takes a backend given directly', () => {
    const backend: LockBackend = {
      acquire: async () => true,
      release: async () => {},
    }

    expect(() => new ScheduleProvider(buildApp({ lock: backend }))).not.toThrow()
  })

  it('runs unlocked when nothing is configured', () => {
    const provider = new ScheduleProvider(buildApp())

    expect(provider.scheduler).toBeInstanceOf(Scheduler)
  })

  it('leaves an injected scheduler alone, config or not', () => {
    const built = vi.fn(() => new MemoryLockBackend())
    const injected = new Scheduler()

    const provider = new ScheduleProvider(buildApp({ lock: built }), { scheduler: injected })

    expect(provider.scheduler).toBe(injected)
    expect(built).not.toHaveBeenCalled()
  })
})

describe('ScheduleProvider > a failing task', () => {
  function recordingLogger() {
    const error = vi.fn<ContextLogger['error']>()
    const logger: ContextLogger = {
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: () => {},
      error,
      fatal: () => {},
    }
    return { logger, error }
  }

  it("writes the failure to the application's logger by default", async () => {
    const { logger, error } = recordingLogger()
    const container = new Container()
    container.singleton('logger', () => logger)
    const provider = new ScheduleProvider(buildApp({}, container))
    provider.scheduler.register('Reports.nightly', '0 3 * * *', () => {
      throw new Error('task exploded')
    })

    const result = await provider.scheduler.runTaskNow('Reports.nightly')

    expect(result.outcome).toBe('failed')
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1))
    expect(error).toHaveBeenCalledWith('Scheduled task "Reports.nightly" failed', {
      taskName: 'Reports.nightly',
      err: expect.objectContaining({ name: 'Error', message: 'task exploded' }),
    })
  })

  it('writes it to stderr when no logger is bound, with no config at all', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const provider = new ScheduleProvider(buildApp())
      const thrown = new Error('task exploded')
      provider.scheduler.register('Reports.nightly', '0 3 * * *', () => {
        throw thrown
      })

      await provider.scheduler.runTaskNow('Reports.nightly')

      await vi.waitFor(() =>
        expect(stderr).toHaveBeenCalledWith('Scheduled task "Reports.nightly" failed:', thrown),
      )
    } finally {
      stderr.mockRestore()
    }
  })

  it('hands it to the reporter and the event sink the config names instead', async () => {
    const { logger, error } = recordingLogger()
    const container = new Container()
    container.singleton('logger', () => logger)
    const reporter = vi.fn()
    const events: ScheduleEvent[] = []
    const provider = new ScheduleProvider(
      buildApp(
        { errorReporter: reporter, eventSink: { emit: (event) => void events.push(event) } },
        container,
      ),
    )
    const thrown = new Error('task exploded')
    provider.scheduler.register('Reports.nightly', '0 3 * * *', () => {
      throw thrown
    })

    await provider.scheduler.runTaskNow('Reports.nightly')

    expect(reporter).toHaveBeenCalledWith(thrown, { taskName: 'Reports.nightly' })
    expect(events.map((event) => event.type)).toEqual([
      'schedule.task.started',
      'schedule.task.failed',
    ])
    expect(error).not.toHaveBeenCalled()
  })
})
