import type { App } from 'obsidian'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeApp, type FakeVault } from '#test/fakeVault'
import { DEFAULT_SETTINGS, flattenTasks, makeTask, type PMSettings, type Project, type Task } from '@dotpm/core'
import { ProjectStore } from './ProjectStore'
import { VaultIndex } from './VaultIndex'

const PLAN = 'Projects/Plan/Plan.md'
const TASKS = 'Projects/Plan/_tasks'

/**
 * Every change is made by a store that has just started: it knows the properties of the
 * notes from Obsidian's cache and has not read any text yet. What counts is what the
 * start after that finds.
 */
describe('changes right after a start', () => {
  let app: App
  let vault: FakeVault
  let index: VaultIndex
  let settings: PMSettings
  let store: ProjectStore
  let project: Project

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = makeFakeApp({ liveMetadataCache: true })
    app = fake.app as unknown as App
    vault = fake.vault
    settings = { ...DEFAULT_SETTINGS, autoSchedule: false }
    index = new VaultIndex(app, () => settings)
    store = new ProjectStore(app, () => settings, index)
    project = await store.createProject('Plan', 'Projects', { description: 'What the plan is about' })
    await add({ id: 'roof', title: 'Roof', description: 'Text of roof' })
    await add({ id: 'tiles', title: 'Tiles', description: 'Text of tiles' }, 'roof')
    await add({ id: 'gutter', title: 'Gutter', description: 'Text of gutter' }, 'roof')
    await add({ id: 'nails', title: 'Nails', description: 'Text of nails' }, 'tiles')
    await add({ id: 'paint', title: 'Paint', description: 'Text of paint' })
    project = await restart()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function add(patch: Partial<Task>, parentId: string | null = null): Promise<void> {
    await store.insertTask(project, makeTask(patch), parentId)
  }

  /** The project as the next start of Obsidian reads it, held by a store that knows nothing yet. */
  async function restart(path = PLAN): Promise<Project> {
    index.build()
    store = new ProjectStore(app, () => settings, index)
    const loaded = await store.loadProjectByPath(path)
    if (!loaded) throw new Error(`${path} does not load`)
    return loaded
  }

  const contentAt = (path: string): string => vault.contentAt(path) ?? ''

  /** Title and text of every task in its order, subtasks behind their parent. */
  async function texts(of: Project): Promise<string[]> {
    const lines: string[] = []
    for (const { task, depth } of flattenTasks(of.tasks)) {
      await store.loadTaskBody(task)
      lines.push(`${'  '.repeat(depth)}${task.title}: ${task.description}`)
    }
    return lines
  }

  it('keeps the text of every note it rewrites', async () => {
    await add({ id: 'moss', title: 'Moss' }, 'roof')
    await store.moveTask(project, 'gutter', 'paint')
    await store.updateProject(project, { color: '#336699' })

    project = await restart()
    await store.loadProjectBody(project)
    expect(project).toMatchObject({ color: '#336699', description: 'What the plan is about' })
    expect(await texts(project)).toEqual([
      'Roof: Text of roof',
      '  Tiles: Text of tiles',
      '    Nails: Text of nails',
      '  Moss: ',
      'Paint: Text of paint',
      '  Gutter: Text of gutter'
    ])
  })

  it('copies a project with every text', async () => {
    const copy = await store.duplicateProject(project, 'Second plan')

    const loaded = await restart(copy.filePath)
    await store.loadProjectBody(loaded)
    expect(loaded.description).toBe('What the plan is about')
    expect(await texts(loaded)).toEqual([
      'Roof: Text of roof',
      '  Tiles: Text of tiles',
      '    Nails: Text of nails',
      '  Gutter: Text of gutter',
      'Paint: Text of paint'
    ])
  })

  it('puts the copy of a subtask right behind it, every copied title marked as one', async () => {
    await store.duplicateTask(project, 'tiles', true)

    project = await restart()
    expect(flattenTasks(project.tasks).map(({ task, depth }) => '  '.repeat(depth) + task.title)).toEqual([
      'Roof',
      '  Tiles',
      '    Nails',
      '  Tiles (copy)',
      '    Nails (copy)',
      '  Gutter',
      'Paint'
    ])
    expect(contentAt(`${TASKS}/tiles.md`)).toContain('Text of tiles')
    expect(contentAt(`${TASKS}/nails.md`)).toContain('Text of nails')
  })

  it('names the new project in every note handed over, without trashing one', async () => {
    const garden = await store.createProject('Garden', 'Projects')
    vault.resetCounts()

    await store.moveTaskToProject(project, garden, 'roof')

    expect(vault.trashCount.size).toBe(0)
    for (const name of ['roof', 'tiles', 'nails', 'gutter']) {
      const content = contentAt(`Projects/Garden/_tasks/${name}.md`)
      expect(content).toContain('projectId: "[[Garden|Garden]]"')
      expect(content).toContain(`Text of ${name}`)
    }
    expect((await restart()).tasks.map((task) => task.title)).toEqual(['Paint'])
  })

  it('leaves the completion date of a task alone that was done already', async () => {
    await store.updateTask(project, 'paint', { status: 'done', completed: '2026-01-05' })

    await store.updateTasks(project, ['roof', 'paint'], { status: 'done' })

    project = await restart()
    expect(project.tasks.map((task) => task.status)).toEqual(['done', 'done'])
    expect(project.tasks[1].completed).toBe('2026-01-05')
    expect(project.tasks[0].completed).not.toBe('2026-01-05')
  })

  it('writes the dates it shifts into the notes of the tasks waiting', async () => {
    settings = { ...settings, autoSchedule: true }
    await store.updateTask(project, 'roof', { start: '2027-03-01', due: '2027-03-05' })
    await store.updateTask(project, 'paint', { start: '2027-03-06', due: '2027-03-08', dependencies: ['roof'] })

    await store.updateTask(project, 'roof', { due: '2027-03-10' })
    await store.scheduleAfterChange(project, 'roof')

    const shifted = project.tasks[1]
    expect(shifted.start > '2027-03-10').toBe(true)
    expect((await restart()).tasks[1]).toMatchObject({ start: shifted.start, due: shifted.due })
  })
})
