import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, t, tn } from '@dotpm/core'
import type PMPlugin from '#main'
import { Notifier } from './Notifier'

const shown = vi.hoisted((): string[] => [])

vi.mock('obsidian', async (original) => ({
  ...(await original<typeof import('obsidian')>()),
  Notice: vi.fn<(message: string) => void>(function (message) {
    shown.push(message)
  })
}))

interface DueTask {
  id: string
  title: string
  due: string
  status: string
  archived: boolean
}

const task = (due: string, patch: Partial<DueTask> = {}): DueTask => ({
  id: due,
  title: due,
  due,
  status: 'todo',
  archived: false,
  ...patch
})

const overdue = (title: string, days: number): string => tn('notify.overdue', days, { task: title, project: 'Plan' })
const dueIn = (title: string, days: number): string => tn('notify.dueIn', days, { task: title, project: 'Plan' })
const dueToday = (title: string): string => t('notify.dueToday', { task: title, project: 'Plan' })

describe('Notifier', () => {
  const settings = { ...DEFAULT_SETTINGS, notificationsEnabled: true, notificationLeadDays: 2 }
  let tasks: DueTask[]
  let notifier: Notifier

  beforeEach(() => {
    // The clocks go forward in Europe in the night to the 29th.
    vi.useFakeTimers({ now: new Date(2026, 2, 28, 23, 30) })
    settings.notificationsEnabled = true
    tasks = []
    notifier = new Notifier({
      settings,
      index: {
        projectRefs: () => [{ path: 'Plan.md', title: 'Plan' }],
        completeStatuses: () => new Set(['done']),
        taskRefs: () => tasks
      }
    } as unknown as PMPlugin)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** What one sweep announces. */
  function sweep(): string[] {
    shown.length = 0
    notifier.check()
    return [...shown]
  }

  it('announces what is overdue, due today and due within the lead time, across the clock change', () => {
    tasks = ['2026-03-01', '2026-03-27', '2026-03-28', '2026-03-29', '2026-03-30', '2026-03-31', ''].map((due) =>
      task(due)
    )

    expect(sweep()).toEqual([
      overdue('2026-03-01', 27),
      overdue('2026-03-27', 1),
      dueToday('2026-03-28'),
      dueIn('2026-03-29', 1),
      dueIn('2026-03-30', 2)
    ])
  })

  it('says nothing about finished or archived tasks, or while it is switched off', () => {
    tasks = [task('2026-03-28', { status: 'done' }), task('2026-03-27', { archived: true })]
    expect(sweep()).toEqual([])

    tasks = [task('2026-03-28')]
    settings.notificationsEnabled = false
    expect(sweep()).toEqual([])
  })

  it('announces a task once per stage, and again when its due date moves', () => {
    tasks = [task('2026-03-29', { id: 'roof', title: 'Roof' })]
    expect(sweep()).toEqual([dueIn('Roof', 1)])
    expect(sweep()).toEqual([])

    vi.setSystemTime(new Date(2026, 2, 30, 0, 30))
    expect(sweep()).toEqual([overdue('Roof', 1)])
    expect(sweep()).toEqual([])

    tasks = [task('2026-04-01', { id: 'roof', title: 'Roof' })]
    expect(sweep()).toEqual([dueIn('Roof', 2)])
  })
})
