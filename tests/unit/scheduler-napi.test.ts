/**
 * NAPI integration tests — exercise the real `ream-scheduler-napi`
 * binary. Skipped entirely when `scheduler.*.node` is not present or
 * the binary fails to load. The ticker itself, which needs up to a minute
 * of wall clock, is proven in `tests/slow/scheduler-ticker.test.ts`.
 *
 * @implements Story 28.2 Task 7.3
 */

import { Exception } from '@c9up/flare'
import { describe, expect, it } from 'vitest'
import { Scheduler } from '../../src/index.js'

/** Attempt to construct a real `Scheduler`; return null if the binary is unavailable. */
function tryBuildRealScheduler(): Scheduler | null {
  try {
    return new Scheduler()
  } catch (e) {
    if (
      e instanceof Exception &&
      (e.code === 'E_REAM_NAPI_NOT_FOUND' ||
        e.code === 'E_REAM_NAPI_UNSUPPORTED_PLATFORM' ||
        e.code === 'E_REAM_NAPI_LOAD_FAILED')
    ) {
      return null
    }
    throw e
  }
}

const realScheduler = tryBuildRealScheduler()
const describeIfAvailable = realScheduler ? describe : describe.skip

describeIfAvailable('Scheduler (NAPI integration)', () => {
  it('register then nextRun returns a future ms-epoch timestamp', () => {
    const s = tryBuildRealScheduler() as Scheduler
    s.register('napi-test-next', '*/1 * * * *', () => {})
    const next = s.nextRun('napi-test-next')
    expect(next).not.toBeNull()
    expect(next).toBeGreaterThan(Date.now())
    s.unregister('napi-test-next')
  })

  it('registering the same name twice surfaces E_SCHEDULER_DUPLICATE_TASK', () => {
    const s = tryBuildRealScheduler() as Scheduler
    s.register('napi-test-dup', '*/1 * * * *', () => {})
    expect(() => s.register('napi-test-dup', '*/1 * * * *', () => {})).toThrow(
      expect.objectContaining({ code: 'E_SCHEDULER_DUPLICATE_TASK' }),
    )
    s.unregister('napi-test-dup')
  })

  it('malformed cron expression surfaces E_SCHEDULER_INVALID_CRON from Rust', () => {
    const s = tryBuildRealScheduler() as Scheduler
    expect(() => s.register('napi-test-bad', 'not a real cron', () => {})).toThrow(
      expect.objectContaining({ code: 'E_SCHEDULER_INVALID_CRON' }),
    )
  })

  it('reads the cron fields in the time zone a task names', () => {
    const s = tryBuildRealScheduler() as Scheduler
    // Tokyo keeps UTC+9 all year: 09:00 there is 00:00 UTC on any date.
    s.register('napi-test-tokyo', '0 9 * * *', () => {}, { timezone: 'Asia/Tokyo' })
    s.register('napi-test-utc', '0 9 * * *', () => {})
    const tokyo = s.nextRun('napi-test-tokyo')
    const utc = s.nextRun('napi-test-utc')
    expect(tokyo === null ? null : new Date(tokyo).toISOString().slice(11)).toBe('00:00:00.000Z')
    expect(utc === null ? null : new Date(utc).toISOString().slice(11)).toBe('09:00:00.000Z')
    s.unregister('napi-test-tokyo')
    s.unregister('napi-test-utc')
  })

  it('an unknown time zone surfaces E_SCHEDULER_INVALID_TIMEZONE from Rust', () => {
    const s = tryBuildRealScheduler() as Scheduler
    expect(() =>
      s.register('napi-test-zone', '0 9 * * *', () => {}, { timezone: 'Mars/Olympus_Mons' }),
    ).toThrow(expect.objectContaining({ code: 'E_SCHEDULER_INVALID_TIMEZONE' }))
    expect(s.nextRun('napi-test-zone')).toBeNull()
  })

  it('unregister clears nextRun for a previously-registered task', () => {
    const s = tryBuildRealScheduler() as Scheduler
    s.register('napi-test-rm', '*/1 * * * *', () => {})
    expect(s.nextRun('napi-test-rm')).not.toBeNull()
    s.unregister('napi-test-rm')
    expect(s.nextRun('napi-test-rm')).toBeNull()
  })

  it('listTasks returns name + cronExpr + nextRun for every registered task', () => {
    const s = tryBuildRealScheduler() as Scheduler
    s.register('napi-test-list-a', '0 * * * *', () => {})
    s.register('napi-test-list-b', '*/5 * * * *', () => {})

    const names = s
      .listTasks()
      .map((t) => t.name)
      .filter((n) => n.startsWith('napi-test-list-'))
      .sort()
    expect(names).toEqual(['napi-test-list-a', 'napi-test-list-b'])
    for (const t of s.listTasks()) {
      if (!t.name.startsWith('napi-test-list-')) continue
      expect(t.cronExpr.length).toBeGreaterThan(0)
      expect(t.nextRun).not.toBeNull()
    }
    s.unregister('napi-test-list-a')
    s.unregister('napi-test-list-b')
  })
})
