import type { App } from 'obsidian'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, flattenTasks, makeTask, type PMSettings, type Project } from '@dotpm/core'
import { ApiRequestError } from '@dotpm/api'
import { makeFakeApp, type FakeVault } from '#test/fakeVault'
import type PMPlugin from '#main'
import { ProjectStore } from '#store/ProjectStore'
import { VaultIndex } from '#store/VaultIndex'
import { ProjectDataSync } from '../components/ProjectDataSync'
import { ProjectFiles } from '../components/ProjectFiles'
import { LocalApi } from './LocalApi'

const SETTINGS: PMSettings = { ...DEFAULT_SETTINGS, autoSchedule: false }

describe('what the local API lets a client write', () => {
  let app: App
  let vault: FakeVault
  let index: VaultIndex
  let store: ProjectStore
  let api: LocalApi
  let project: Project
  let meetingPath: string

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = makeFakeApp({ liveMetadataCache: true })
    app = fake.app as unknown as App
    vault = fake.vault
    index = new VaultIndex(app, () => SETTINGS)
    store = new ProjectStore(app, () => SETTINGS, index)
    api = apiOver(store)
    project = await store.createProject('Roadmap', 'Projects')
    await store.insertTask(project, makeTask({ id: 'a', title: 'Alpha', description: 'Text of alpha' }))
    await store.insertTask(project, makeTask({ id: 'a1', title: 'Alpha child' }), 'a')
    await store.insertTask(project, makeTask({ id: 'b', title: 'Beta' }))
    index.build()
    await api.createMeeting(project.id, { title: 'Kickoff', date: '2026-03-02', content: 'First minutes' })
    meetingPath = (await api.createMeeting(project.id, { title: 'Review', date: '2026-03-02', content: 'Old text' }))
      .path
    await api.addParticipant(project.id, { name: 'Alice' })
    await api.logTime(project.id, { hours: 2, date: '2026-03-02', person: 'Alice' })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function apiOver(source: ProjectStore): LocalApi {
    const plugin = { app, index, store: source, settings: SETTINGS, refreshViews: () => {} } as unknown as PMPlugin
    plugin.projectFiles = new ProjectFiles(app, () => SETTINGS)
    plugin.projectDataSync = new ProjectDataSync(plugin)
    return new LocalApi(plugin)
  }

  /** Every note with its text, and the live tree a view would show. */
  function everything(): unknown {
    const notes = vault.getMarkdownFiles().map((file) => [file.path, vault.contentAt(file.path)])
    return { notes, tree: flattenTasks(project.tasks).map(({ task, parentId }) => [task.id, task.title, parentId]) }
  }

  /** The code a call is refused with. */
  async function refusal(call: Promise<unknown>): Promise<string> {
    try {
      await call
    } catch (e) {
      if (e instanceof ApiRequestError) return e.code
      throw e
    }
    return 'accepted'
  }

  /** The API as the next start of Obsidian serves it. */
  function afterRestart(): LocalApi {
    index.build()
    return apiOver(new ProjectStore(app, () => SETTINGS, index))
  }

  it.each<[string, string, () => Promise<unknown>]>([
    ['a status the project does not have', 'invalid', () => api.updateTask('a', { title: 'X', status: 'nope' })],
    ['a day that does not exist', 'invalid', () => api.updateTask('a', { title: 'X', due: '2026-02-30' })],
    ['a write based on an old version', 'conflict', () => api.updateTask('a', { title: 'X' }, 'stale')],
    [
      'a title whose note another task holds',
      'conflict',
      () => api.updateTask('a', { title: 'Beta', due: '2026-03-02' })
    ],
    ['a task under an unknown parent', 'not_found', () => api.createTask(project.id, { title: 'X', parentId: 'nope' })],
    ['a task in an unknown project', 'not_found', () => api.createTask('nope', { title: 'X' })],
    ['a project whose name is taken', 'invalid', () => api.createProject({ title: 'Roadmap' })],
    ['a move under its own subtask', 'invalid', () => api.moveTask('a', { parentId: 'a1' })],
    ['a move under an unknown parent', 'not_found', () => api.moveTask('a', { parentId: 'nope' })],
    ['a move to an unknown project', 'not_found', () => api.moveTask('a', { projectId: 'nope' })],
    ['the deletion of an unknown task', 'not_found', () => api.deleteTask('nope')],
    [
      'a meeting title another meeting of the day has',
      'invalid',
      () => api.updateMeeting(project.id, { path: meetingPath, title: 'Kickoff' })
    ],
    ['a meeting path outside its folder', 'not_found', () => api.deleteMeeting(project.id, { path: project.filePath })],
    [
      'a meeting path that climbs out of its folder',
      'not_found',
      () => api.updateMeeting(project.id, { path: 'Projects/Roadmap/Meetings/../Roadmap.md', content: 'X' })
    ],
    [
      'a participant row that moved',
      'conflict',
      () => api.removeParticipant(project.id, { index: 0, expectedName: 'Bob' })
    ],
    [
      'a timesheet row that moved',
      'conflict',
      () => api.removeTimeEntry(project.id, { index: 0, expectedDate: '2026-03-02', expectedHours: 3 })
    ],
    ['more hours than a day has', 'invalid', () => api.logTime(project.id, { hours: 25 })],
    [
      'a property name that would break the note',
      'invalid',
      () => api.updateProjectData(project.id, { values: { 'a: b': 1 } })
    ]
  ])('refuses %s and changes nothing', async (_what, code, call) => {
    const before = everything()
    expect(await refusal(call())).toBe(code)
    expect(everything()).toEqual(before)
  })

  it('refuses a move under a parent the other project does not have and changes nothing', async () => {
    const garden = await store.createProject('Garden', 'Projects')
    index.build()

    const before = everything()
    expect(await refusal(api.moveTask('a', { projectId: garden.id, parentId: 'nope' }))).toBe('not_found')
    expect(everything()).toEqual(before)
  })

  it.fails('BUG DP-15: a refused move has already put the task under its new parent', async () => {
    const before = everything()
    expect(await refusal(api.moveTask('a', { parentId: 'b', before: 'nope' }))).toBe('not_found')
    expect(everything()).toEqual(before)
  })

  it.fails('BUG DP-15: a refused meeting rename has already replaced the minutes', async () => {
    const before = everything()
    const update = { path: meetingPath, title: 'Kickoff', content: 'New text' }
    expect(await refusal(api.updateMeeting(project.id, update))).toBe('invalid')
    expect(everything()).toEqual(before)
  })

  it('keeps notes inside the project folder whatever path a title holds', async () => {
    const task = await api.createTask(project.id, { title: '../../../escape' })
    const meeting = await api.createMeeting(project.id, { title: '..\\..\\escape', date: '2026-03-03' })
    const child = await api.createProject({ title: '../escape', parentId: project.id })

    expect(task).toMatchObject({ title: '../../../escape', path: 'Projects/Roadmap/_tasks/..-..-..-escape.md' })
    expect(meeting.path).toBe('Projects/Roadmap/Meetings/2026-03-03 ..-..-escape.md')
    expect(child.path).toBe('Projects/Roadmap/..-escape/..-escape.md')
  })

  it('deletes a task with its subtasks once', async () => {
    await api.deleteTask('a')

    expect((await api.listTasks(project.id, true)).map((task) => task.id)).toEqual(['b'])
    await expect(api.deleteTask('a')).rejects.toMatchObject({ code: 'not_found' })
    await expect(api.getTask('a1')).rejects.toMatchObject({ code: 'not_found' })
    expect((await afterRestart().listTasks(project.id, true)).map((task) => task.id)).toEqual(['b'])
  })

  it('serves what it wrote after a restart, quotes, dollar signs and line breaks included', async () => {
    const write = {
      title: 'Offer "South" for $1 & $&: 100 % #1',
      description: "Line one\n\n- a `code`\n- C:\\temp\\$1\n\n---\n\nIt's the end",
      assignees: ['[[People/Alice|Alice]]', 'Bob "B" Smith'],
      tags: ['größe', 'a/b'],
      start: '2028-02-28',
      due: '2028-02-29',
      recurrence: { interval: 'monthly', every: 1, endDate: '2028-12-31' },
      timeEstimate: 1.5
    }
    const created = await api.createTask(project.id, { ...write, parentId: 'b' })

    expect(await afterRestart().getTask(created.id)).toMatchObject({ ...write, parentId: 'b' })
  })

  it.fails('BUG DP-1: a description with a Subtasks heading is cut off there, though the answer shows it whole', async () => {
    const description = 'Intro\n\n## Subtasks\n- [ ] Boxes\n\n## Costs\n300'
    const created = await api.createTask(project.id, { title: 'Moving house', description })
    expect(created.description).toBe(description)

    expect((await afterRestart().getTask(created.id)).description).toBe(description)
  })

  it.fails('BUG DP-13: a custom field name with a colon makes the task note unreadable', async () => {
    const created = await api.createTask(project.id, { title: 'Roof', customFields: { 'Costs: net': 5 } })

    const tasks = await afterRestart().listTasks(project.id)

    expect(tasks.map((task) => task.id)).toContain(created.id)
  })

  it.fails('BUG DP-13: a custom field list starting with null keeps the whole project from being saved', async () => {
    // Refusing the value would do as well; what must not happen is that later writes fail with it.
    await api
      .updateTask('a', { description: 'New text', customFields: { areas: [null, 'north'] } })
      .catch((e: unknown) => e)

    expect((await api.updateTask('b', { status: 'done' })).status).toBe('done')
  })
})
