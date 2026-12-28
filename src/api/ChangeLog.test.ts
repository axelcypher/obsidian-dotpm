import { beforeEach, describe, expect, it } from 'vitest'
import type { ChangePage } from '@dotpm/api'
import { makeProject, makeTask, type Project } from '@dotpm/core'
import { ChangeLog } from './ChangeLog'

const PATH = 'Projects/Plan/Plan.md'

describe('ChangeLog', () => {
  let log: ChangeLog
  let project: Project
  let start: number

  beforeEach(() => {
    log = new ChangeLog(5)
    project = makeProject('Plan', PATH)
    project.id = 'p'
    project.updatedAt = '2026-03-01T10:00:00.000Z'
    project.tasks = ['a', 'b', 'c'].map((id) => makeTask({ id, title: id, updatedAt: '2026-03-01T10:00:00.000Z' }))
    log.observe(project, false)
    start = log.since(null).cursor
  })

  const told = (page: ChangePage): string[] => page.changes.map(({ kind, op, id }) => `${op} ${kind} ${id}`)

  function touch(id: string, at: string): void {
    for (const task of project.tasks) if (task.id === id) task.updatedAt = at
  }

  it('tells a client that starts polling nothing about what it lists itself', () => {
    expect(log.since(null)).toEqual({ cursor: start, changes: [], reset: false })
    expect(log.since(start)).toEqual({ cursor: start, changes: [], reset: false })
  })

  it('tells what changed after the cursor, once and in order', () => {
    touch('b', '2026-03-01T11:00:00.000Z')
    log.observe(project, true)
    const first = log.since(start)
    project.tasks = project.tasks.filter((task) => task.id !== 'c')
    log.observe(project, true)

    expect(told(first)).toEqual(['upsert task b'])
    expect(told(log.since(first.cursor))).toEqual(['delete task c'])
    expect(told(log.since(start))).toEqual(['upsert task b', 'delete task c'])
  })

  it('tells about tasks that only changed their place, parent or archive state', () => {
    const [a, b, c] = project.tasks
    project.tasks = [b, a]
    a.subtasks = [c]
    b.archived = true
    log.observe(project, true)

    expect(told(log.since(start)).sort()).toEqual(['upsert task a', 'upsert task b', 'upsert task c'])
  })

  it('tells about a subtask that only changed its parent', () => {
    const [a, b, c] = project.tasks
    project.tasks = [a, b]
    a.subtasks = [c]
    log.observe(project, true)
    const { cursor } = log.since(start)

    a.subtasks = []
    b.subtasks = [c]
    log.observe(project, true)

    expect(told(log.since(cursor))).toEqual(['upsert task c'])
  })

  it('tells about a project that went away with its tasks, and about one that is new', () => {
    log.forget(PATH)
    log.forget(PATH)
    expect(told(log.since(start))).toEqual(['delete task a', 'delete task b', 'delete task c', 'delete project p'])

    const { cursor } = log.since(start)
    log.observe(project, true)
    expect(told(log.since(cursor))).toEqual(['upsert project p'])
  })

  it('asks a client that fell too far behind to list again', () => {
    for (let n = 1; n <= 7; n++) log.record('meeting', 'upsert', `m${n}`, 'p')

    expect(log.since(start + 1)).toEqual({ cursor: start + 7, changes: [], reset: true })
    expect(told(log.since(start + 2))).toEqual([3, 4, 5, 6, 7].map((n) => `upsert meeting m${n}`))
    expect(log.since(start + 7)).toEqual({ cursor: start + 7, changes: [], reset: false })
  })

  it('asks a client with a cursor from before a restart to list again', () => {
    const cursorBeforeRestart = 10
    const afterRestart = new ChangeLog()
    afterRestart.observe(project, false)
    touch('a', '2026-03-01T12:00:00.000Z')
    afterRestart.observe(project, true)

    expect(afterRestart.since(cursorBeforeRestart).reset).toBe(true)
    expect(afterRestart.since(afterRestart.cursor + 1).reset).toBe(true)
  })
})
