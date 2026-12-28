import type { App, TFile } from 'obsidian'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeApp, type FakeVault } from '#test/fakeVault'
import { DEFAULT_SETTINGS, findParentId, flattenTasks, makeTask, type PMSettings, type Project } from '@dotpm/core'
import { ProjectStore } from './ProjectStore'

const SETTINGS: PMSettings = { ...DEFAULT_SETTINGS, autoSchedule: false }
const TASKS = 'Projects/Plan/_tasks'

describe('a write cut off half-way', () => {
  let app: App
  let vault: FakeVault
  let store: ProjectStore
  let project: Project

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = makeFakeApp()
    app = fake.app as unknown as App
    vault = fake.vault
    store = new ProjectStore(app, () => SETTINGS)
    project = await store.createProject('Plan', 'Projects')
    await add('alpha', null, 'Text of alpha')
    await add('beta')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function add(id: string, parentId: string | null = null, description = ''): Promise<void> {
    await store.insertTask(project, makeTask({ id, title: id, description }), parentId)
  }

  const note = (name: string): string => vault.contentAt(`${TASKS}/${name}.md`) ?? ''
  const statusOf = (name: string): string | undefined => /^status: "(.*)"$/m.exec(note(name))?.[1]

  /** Fails every rewrite of the named notes, as a full disk or a locked file does, until released. */
  function failWrites(...names: string[]): () => void {
    const write = vault.process.bind(vault)
    const spy = vi.spyOn(vault, 'process').mockImplementation(async (file: TFile, fn) => {
      if (names.includes(file.name)) throw new Error('disk full')
      return write(file, fn)
    })
    return () => spy.mockRestore()
  }

  /** The project as the next start of Obsidian reads it. */
  async function afterRestart(): Promise<Project> {
    const loaded = await new ProjectStore(app, () => SETTINGS).loadProjectByPath('Projects/Plan/Plan.md')
    if (!loaded) throw new Error('the project does not load')
    return loaded
  }

  it('writes a change that failed again with the next save', async () => {
    const release = failWrites('alpha.md')
    await expect(store.updateTask(project, 'alpha', { status: 'done' })).rejects.toThrow('disk full')
    expect(statusOf('alpha')).toBe('todo')
    release()

    await store.updateTask(project, 'beta', { status: 'in-progress' })

    expect(statusOf('alpha')).toBe('done')
    expect(statusOf('beta')).toBe('in-progress')
    expect(vault.contentAt(project.filePath)).toContain('- [x] [[alpha|alpha]]')
  })

  it('writes a text that failed with the property changed next', async () => {
    const release = failWrites('alpha.md')
    await expect(store.updateTask(project, 'alpha', { description: 'New text' })).rejects.toThrow('disk full')
    release()

    await store.updateTask(project, 'alpha', { status: 'done' })

    expect(note('alpha')).toContain('New text')
    expect(statusOf('alpha')).toBe('done')
  })

  it('writes a change that failed after its project was renamed', async () => {
    const release = failWrites('alpha.md')
    await expect(store.updateTask(project, 'alpha', { status: 'done' })).rejects.toThrow('disk full')
    release()

    await store.updateProject(project, { title: 'Journey' })

    expect(vault.contentAt('Projects/Journey/_tasks/alpha.md')).toContain('status: "done"')
  })

  it('writes a task whose project note failed into the project note with the next save', async () => {
    const release = failWrites('Plan.md')
    await expect(add('gamma')).rejects.toThrow('disk full')
    expect(note('gamma')).not.toBe('')
    release()

    await store.updateTask(project, 'beta', { status: 'done' })

    expect(vault.contentAt(project.filePath)).toContain('[[gamma|gamma]]')
  })

  it('runs the saves queued behind a failed one', async () => {
    vi.spyOn(vault, 'process').mockRejectedValueOnce(new Error('disk full'))

    const [first, second] = await Promise.allSettled([
      store.updateTask(project, 'alpha', { status: 'done' }),
      store.updateTask(project, 'beta', { status: 'done' })
    ])

    expect([first.status, second.status]).toEqual(['rejected', 'fulfilled'])
    expect([statusOf('alpha'), statusOf('beta')]).toEqual(['done', 'done'])
  })

  it('keeps the old note until a retitled one is written', async () => {
    vi.spyOn(vault, 'create').mockRejectedValueOnce(new Error('disk full'))
    vault.resetCounts()
    await expect(store.updateTask(project, 'alpha', { title: 'omega' })).rejects.toThrow('disk full')
    expect(vault.trashCount.size).toBe(0)
    expect(note('alpha')).toContain('Text of alpha')

    await store.updateTask(project, 'beta', { status: 'done' })

    expect(note('omega')).toContain('Text of alpha')
    expect(note('alpha')).toBe('')
  })

  it('has the text in the retitled note when the old one cannot be trashed', async () => {
    vi.spyOn(app.fileManager, 'trashFile').mockRejectedValueOnce(new Error('file is locked'))

    await expect(store.updateTask(project, 'alpha', { title: 'omega' })).rejects.toThrow('file is locked')

    expect(note('omega')).toContain('Text of alpha')
    expect(flattenTasks((await afterRestart()).tasks).map(({ task }) => task.id)).toHaveLength(2)
  })

  it('leaves a task in place when its note cannot be trashed, and deletes it on the next try', async () => {
    await add('child', 'alpha')
    vi.spyOn(app.fileManager, 'trashFile').mockImplementationOnce(async (file) => vault.trashFile(file))
    vi.spyOn(app.fileManager, 'trashFile').mockRejectedValueOnce(new Error('file is locked'))
    await expect(store.deleteTask(project, 'alpha')).rejects.toThrow('file is locked')
    expect(project.tasks.map((task) => task.id)).toEqual(['alpha', 'beta'])
    expect(note('alpha')).toContain('Text of alpha')

    await store.deleteTask(project, 'alpha')

    expect(note('alpha')).toBe('')
    expect((await afterRestart()).tasks.map((task) => task.id)).toEqual(['beta'])
  })

  it('keeps a task in its project when its note cannot be moved to another one', async () => {
    const target = await store.createProject('Target', 'Projects')
    vi.spyOn(app.fileManager, 'renameFile').mockRejectedValueOnce(new Error('file is locked'))

    await expect(store.moveTaskToProject(project, target, 'alpha')).rejects.toThrow('file is locked')

    expect(note('alpha')).toContain('Text of alpha')
    expect((await afterRestart()).tasks.map((task) => task.id)).toEqual(['alpha', 'beta'])
    expect(target.tasks).toEqual([])
  })

  it('loads the rest of a project when a sync left a note empty or cut off, and leaves that note alone', async () => {
    const cutOff = note('beta').slice(0, 40)
    await vault.create(`${TASKS}/empty.md`, '')
    await vault.create(`${TASKS}/cut-off.md`, cutOff)

    const loaded = await afterRestart()
    expect(loaded.tasks.map((task) => task.id)).toEqual(['alpha', 'beta'])
    await new ProjectStore(app, () => SETTINGS).updateTask(loaded, 'beta', { status: 'done' })

    expect(vault.contentAt(`${TASKS}/empty.md`)).toBe('')
    expect(note('cut-off')).toBe(cutOff)
  })

  it('lists a task once although its old parent still names it after it went to the top level', async () => {
    await add('child', 'alpha')
    const old = note('alpha')
    await store.moveTask(project, 'child', null)
    const parent = vault.getMarkdownFiles().find((file) => file.basename === 'alpha')
    if (!parent) throw new Error('no note of the old parent')
    await vault.modify(parent, old)

    const loaded = await afterRestart()

    expect(flattenTasks(loaded.tasks).map(({ task, parentId }) => [task.id, parentId])).toEqual([
      ['alpha', null],
      ['beta', null],
      ['child', null]
    ])
  })

  it('lists a task whose move was cut off under its new parent only', async () => {
    await add('child', 'alpha')
    const release = failWrites('alpha.md', 'Plan.md')
    await expect(store.moveTask(project, 'child', 'beta')).rejects.toThrow('disk full')
    release()

    const loaded = await afterRestart()

    // The task's own note already names the new parent.
    expect(findParentId(loaded, 'child')).toBe('beta')
    expect(flattenTasks(loaded.tasks).filter(({ task }) => task.id === 'child')).toHaveLength(1)
  })
})
