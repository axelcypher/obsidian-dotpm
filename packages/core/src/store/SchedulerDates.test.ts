import { describe, expect, it } from 'vitest'
import { DEFAULT_STATUSES, makeTask, type Task } from '../types'
import { computeSchedule } from './Scheduler'

const task = (id: string, start: string, due: string, dependencies: string[] = []): Task =>
  makeTask({ id, title: id, start, due, dependencies })

describe('computeSchedule on days that are easy to get wrong', () => {
  it.each([
    ['the clocks going forward', '2026-03-28', '2026-03-29', '2026-03-31'],
    ['the clocks going back', '2026-10-24', '2026-10-25', '2026-10-27'],
    ['a leap day', '2028-02-28', '2028-02-29', '2028-03-02'],
    ['the end of February', '2026-02-28', '2026-03-01', '2026-03-03'],
    ['the end of the year', '2026-12-31', '2027-01-01', '2027-01-03']
  ])('keeps a task three days long when it is pushed across %s', (_what, due, start, end) => {
    const { patches } = computeSchedule(
      [task('first', '', due), task('second', '2026-01-01', '2026-01-03', ['first'])],
      'first',
      DEFAULT_STATUSES
    )

    expect(patches).toEqual([{ taskId: 'second', start, due: end }])
  })

  it.fails('BUG DP-17: a date typed as 24.12.2026 stops the scheduling of the whole project', () => {
    const { patches } = computeSchedule(
      [
        task('typed', '', '24.12.2026'),
        task('waits for it', '2026-12-01', '2026-12-02', ['typed']),
        task('first', '', '2026-12-10'),
        task('second', '2026-12-01', '2026-12-02', ['first'])
      ],
      undefined,
      DEFAULT_STATUSES
    )

    expect(patches).toContainEqual({ taskId: 'second', start: '2026-12-11', due: '2026-12-12' })
  })
})
