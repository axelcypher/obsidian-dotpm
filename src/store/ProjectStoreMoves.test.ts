import type { App } from 'obsidian'
import { TFile } from 'obsidian'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeApp, type FakeVault } from '#test/fakeVault'
import { DEFAULT_SETTINGS, findParentId, makeTask, type PMSettings, type Project, type Task } from '@dotpm/core'
import { ProjectStore, UnreadableNoteError } from './ProjectStore'
import { VaultIndex } from './VaultIndex'

const SETTINGS: PMSettings = { ...DEFAULT_SETTINGS, autoSchedule: false }
const PLAN = 'Projects/Plan/Plan.md'
const TASKS = 'Projects/Plan/_tasks'

describe('notes that move, go or come in from elsewhere', () => {
  let app: App
  let vault: FakeVault
  let index: VaultIndex
  let store: ProjectStore
  let project: Project

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = makeFakeApp({ liveMetadataCache: true })
    app = fake.app as unknown as App
    vault = fake.vault
    index = new VaultIndex(app, () => SETTINGS)
    store = new ProjectStore(app, () => SETTINGS, index)
    project = await store.createProject('Plan', 'Projects')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function add(to: Project, patch: Partial<Task>, parentId: string | null = null): Promise<Task> {
    const task = makeTask(patch)
    await store.insertTask(to, task, parentId)
    return task
  }

  const contentAt = (path: string): string => vault.contentAt(path) ?? ''
  const exists = (path: string): boolean => vault.getAbstractFileByPath(path) !== null
  const noteAt = (path: string): TFile => {
    const file = vault.getAbstractFileByPath(path)
    if (!(file instanceof TFile)) throw new Error(`no file at ${path}`)
    return file
  }
  const taskNotes = (folder: string): string[] =>
    vault
      .getMarkdownFiles()
      .map((file) => file.path)
      .filter((path) => path.startsWith(`${folder}/_tasks/`))
      .map((path) => path.slice(folder.length + '/_tasks/'.length))
      .sort()

  /** A project as the next start of Obsidian reads it, with a store that knows nothing yet. */
  async function afterRestart(path = PLAN): Promise<{ store: ProjectStore; project: Project }> {
    index.build()
    const next = new ProjectStore(app, () => SETTINGS, index)
    const loaded = await next.loadProjectByPath(path)
    if (!loaded) throw new Error(`${path} does not load`)
    return { store: next, project: loaded }
  }

  describe('names', () => {
    it.each([
      '../../escape',
      '/etc/passwd',
      'C:\\temp\\a',
      'Roof "South" & $1 $&',
      "it's: 100 % #1 [new] | ^x",
      'Größe prüfen? ✅',
      '...',
      'null'
    ])('keeps a task titled %s in its folder and reads the title back', async (title) => {
      await add(project, { id: 'odd', title, description: 'Text' })

      expect(taskNotes('Projects/Plan')).toHaveLength(1)
      const { store: next, project: loaded } = await afterRestart()
      expect(loaded.tasks.map((task) => [task.id, task.title])).toEqual([['odd', title]])
      await next.loadTaskBody(loaded.tasks[0])
      expect(loaded.tasks[0].description).toBe('Text')
    })

    it('numbers what it moves beside a namesake, attachments and subtasks included', async () => {
      const garden = await store.createProject('Garden', 'Projects')
      await add(garden, { id: 'there', title: 'Roof', description: 'Shed' })
      const roof = await add(project, { id: 'roof', title: 'Roof', description: 'House' })
      await add(project, { id: 'tiles', title: 'Tiles', dependencies: ['there'] }, 'roof')
      await store.saveTaskAttachment(project, roof, 'plan.png', new ArrayBuffer(1))

      await store.moveTaskToProject(project, garden, 'roof')

      expect(taskNotes('Projects/Plan')).toEqual([])
      expect(taskNotes('Projects/Garden')).toEqual(['roof 1.md', 'roof.md', 'tiles.md'])
      expect(contentAt('Projects/Garden/_tasks/roof.md')).toContain('Shed')
      expect(contentAt('Projects/Garden/_tasks/roof 1.md')).toContain('House')
      expect(exists('Projects/Garden/_tasks/roof 1/attachments/plan.png')).toBe(true)

      const { project: loaded } = await afterRestart(garden.filePath)
      expect(loaded.tasks.map((task) => task.id)).toEqual(['there', 'roof'])
      expect(loaded.tasks[1].subtasks[0]).toMatchObject({ id: 'tiles', dependencies: ['there'] })
    })

    it('numbers a task beside a note whose name differs only in capitals', async () => {
      await vault.create(`${TASKS}/Roof.md`, 'A note made by hand')

      await add(project, { id: 'roof', title: 'Roof', description: 'Text' })

      expect(taskNotes('Projects/Plan')).toEqual(['Roof.md', 'roof 1.md'])
      expect(contentAt(`${TASKS}/Roof.md`)).toBe('A note made by hand')
    })

    it('retitles a task although a folder of the new name is left from an earlier one', async () => {
      const roof = await add(project, { id: 'roof', title: 'Roof', description: 'Text' })
      await store.saveTaskAttachment(project, roof, 'plan.png', new ArrayBuffer(1))
      await vault.createBinary(`${TASKS}/attic/attachments/old.png`, new ArrayBuffer(1))

      await store.updateTask(project, 'roof', { title: 'Attic' })

      expect(taskNotes('Projects/Plan')).toEqual(['attic.md'])
      expect(contentAt(`${TASKS}/attic.md`)).toContain('Text')
      expect(exists(`${TASKS}/roof/attachments/plan.png`)).toBe(true)
      expect(exists(`${TASKS}/attic/attachments/old.png`)).toBe(true)
    })

    it('saves the new title of a project under the old name when another note has the new one', async () => {
      await add(project, { id: 'roof', title: 'Roof' })
      await vault.create('Projects/Plan/Garden.md', 'A note of its own')

      await store.updateProject(project, { title: 'Garden' })

      expect(contentAt('Projects/Plan/Garden.md')).toBe('A note of its own')
      const { project: loaded } = await afterRestart()
      expect(loaded.title).toBe('Garden')
      expect(loaded.tasks.map((task) => task.id)).toEqual(['roof'])
    })

    it('does not call a task archived whose note is gone', async () => {
      const roof = await add(project, { id: 'roof', title: 'Roof' })
      await vault.trashFile(noteAt(`${TASKS}/roof.md`))

      await store.archiveTask(project, 'roof')

      expect(roof.archived ?? false).toBe(false)
    })

    it('archives a task beside an archived one of the same title', async () => {
      await add(project, { id: 'first', title: 'Weekly report' })
      await store.archiveTask(project, 'first')
      await add(project, { id: 'second', title: 'Weekly report' })

      await store.archiveTask(project, 'second')

      expect((await afterRestart()).project.tasks.map((task) => task.archived)).toEqual([true, true])
    })

    it('keeps the links to a task that gets a number in the archive', async () => {
      await add(project, { id: 'first', title: 'Report', description: 'Text of the first' })
      await store.archiveTask(project, 'first')
      await add(project, { id: 'second', title: 'Report', description: 'Text of the second' })
      await add(project, { id: 'part', title: 'Part' }, 'second')
      await add(project, { id: 'waiting', title: 'Waiting', dependencies: ['second'] })

      await store.archiveTask(project, 'second')

      expect(contentAt(`${TASKS}/Archive/report.md`)).toContain('Text of the first')
      expect(contentAt(`${TASKS}/Archive/report 1.md`)).toContain('Text of the second')
      const { project: loaded } = await afterRestart()
      expect(loaded.tasks.find((task) => task.id === 'waiting')?.dependencies).toEqual(['second'])
      expect(findParentId(loaded, 'part')).toBe('second')

      await store.unarchiveTask(project, 'first')
      await store.unarchiveTask(project, 'second')
      expect(taskNotes('Projects/Plan')).toEqual(['part.md', 'report 1.md', 'report.md', 'waiting.md'])
    })

    it('keeps a task waiting on a renamed one waiting on it', async () => {
      await add(project, { id: 'one', title: 'One' })
      await add(project, { id: 'waiting', title: 'Waiting', dependencies: ['one'] })

      await store.updateTask(project, 'one', { title: 'Uno' })

      const { project: loaded } = await afterRestart()
      expect(loaded.tasks.find((task) => task.id === 'waiting')?.dependencies).toEqual(['one'])
    })

    it('keeps a task of another project waiting on a renamed one waiting on it', async () => {
      await add(project, { id: 'one', title: 'One' })
      const other = await store.createProject('Garden', 'Projects')
      await add(other, { id: 'waiting', title: 'Waiting', dependencies: ['one'], description: 'Text' })
      index.build()
      const link = 'Projects/Garden/_tasks/waiting.md'
      await vault.modify(
        noteAt(link),
        contentAt(link).replace(/dependencies: .*/, 'dependencies: ["[[one|One]]", "x"]')
      )
      index.build()

      await store.updateTask(project, 'one', { title: 'Uno' })

      const { project: loaded } = await afterRestart(other.filePath)
      expect(loaded.tasks[0].dependencies).toEqual(['one', 'x'])
      expect(contentAt(link)).toContain('Text')
    })

    it('keeps the place of a renamed subtask among its siblings', async () => {
      await add(project, { id: 'top', title: 'Top' })
      await add(project, { id: 'one', title: 'One' }, 'top')
      await add(project, { id: 'two', title: 'Two' }, 'top')

      await store.updateTask(project, 'one', { title: 'Uno' })

      const { project: loaded } = await afterRestart()
      expect(loaded.tasks[0].subtasks.map((task) => task.id)).toEqual(['one', 'two'])
    })

    it('keeps a sub-project under its parent when the parent is renamed', async () => {
      const child = await store.createProject('Garden', 'Projects/Plan', { parentPath: PLAN })

      await store.updateProject(project, { title: 'House' })

      const { project: loaded } = await afterRestart('Projects/House/Garden/Garden.md')
      expect(loaded).toMatchObject({ id: child.id, parentPath: 'Projects/House/House.md' })
    })
  })

  describe('deleting', () => {
    it('takes the subtasks and attachments along and leaves neighbours with similar names', async () => {
      const roof = await add(project, { id: 'roof', title: 'Roof' })
      const child = await add(project, { id: 'tiles', title: 'Tiles' }, 'roof')
      const namesake = await add(project, { id: 'namesake', title: 'Roof' })
      const longer = await add(project, { id: 'longer', title: 'Roof truss' })
      for (const task of [roof, child, namesake, longer]) {
        await store.saveTaskAttachment(project, task, 'plan.png', new ArrayBuffer(1))
      }

      await store.deleteTask(project, 'roof')

      expect(taskNotes('Projects/Plan')).toEqual(['roof 1.md', 'roof-truss.md'])
      const kept = ['roof', 'tiles', 'roof 1', 'roof-truss'].filter((name) =>
        exists(`${TASKS}/${name}/attachments/plan.png`)
      )
      expect(kept).toEqual(['roof 1', 'roof-truss'])
      expect((await afterRestart()).project.tasks.map((task) => task.id)).toEqual(['namesake', 'longer'])
    })

    it('deletes a parent and its subtask selected together', async () => {
      await add(project, { id: 'parent', title: 'Parent' })
      await add(project, { id: 'child', title: 'Child' }, 'parent')
      await add(project, { id: 'other', title: 'Other' })

      await store.deleteTasks(project, ['parent', 'child'])

      expect(taskNotes('Projects/Plan')).toEqual(['other.md'])
      expect((await afterRestart()).project.tasks.map((task) => task.id)).toEqual(['other'])
    })

    it('leaves the archived tasks when a task whose note is called Archive is deleted', async () => {
      await add(project, { id: 'old', title: 'Old', status: 'done' })
      await store.archiveTask(project, 'old')
      await vault.create(`${TASKS}/Archive.md`, '---\npm-task: true\nid: named\ntitle: Archive\n---\n')
      const { store: next, project: loaded } = await afterRestart()

      await next.deleteTask(loaded, 'named')

      expect(taskNotes('Projects/Plan')).toEqual(['Archive/old.md'])
    })

    it('leaves the archived tasks when a task whose note is called Archive is renamed', async () => {
      await add(project, { id: 'old', title: 'Old', status: 'done' })
      await store.archiveTask(project, 'old')
      await vault.create(`${TASKS}/Archive.md`, '---\npm-task: true\nid: named\ntitle: Archive\n---\n')
      const { store: next, project: loaded } = await afterRestart()

      await next.updateTask(loaded, 'named', { title: 'Papers' })

      expect(taskNotes('Projects/Plan')).toEqual(['Archive/old.md', 'papers.md'])
    })

    it('leaves a project whose name starts the same alone', async () => {
      const second = await store.createProject('Plan 2', 'Projects')
      await add(second, { id: 'kept', title: 'Kept' })
      index.build()

      await store.deleteProject(project)

      expect(vault.getMarkdownFiles().map((file) => file.path)).toEqual([
        'Projects/Plan 2/Plan 2.md',
        'Projects/Plan 2/_tasks/kept.md'
      ])
    })

    it('leaves a sub-project in its folder, one in the archive included', async () => {
      const shed = await store.createProject('Shed', 'Projects/Plan')
      await add(shed, { id: 'kept', title: 'Kept' })
      await store.updateProject(shed, { archived: true })
      index.build()

      await store.deleteProject(project)

      expect(vault.getMarkdownFiles().map((file) => file.path)).toEqual([
        'Projects/Plan/Shed/Shed.md',
        'Projects/Plan/Shed/_tasks/kept.md'
      ])
    })

    it('starts empty when a project is created again under the name of a deleted one', async () => {
      await add(project, { id: 'old', title: 'Old' })
      await store.deleteProject(project)

      await store.createProject('Plan', 'Projects')

      expect((await store.loadProjectByPath(PLAN))?.tasks).toEqual([])
    })
  })

  it('finds the tasks in the old task folder of a project named like its own folder', async () => {
    await vault.create('House/House.md', '---\npm-project: true\nid: house\ntitle: House\ntaskIds: ["roof"]\n---\n')
    await vault.create('House/House_tasks/roof.md', '---\npm-task: true\nid: roof\ntitle: Roof\n---\n')

    const { project: loaded } = await afterRestart('House/House.md')

    expect(loaded.tasks.map((task) => task.id)).toEqual(['roof'])
  })

  it('keeps the tasks of such a project through a save and a new title', async () => {
    await vault.create('House/House.md', '---\npm-project: true\nid: house\ntitle: House\ntaskIds: ["roof"]\n---\n')
    await vault.create('House/House_tasks/roof.md', '---\npm-task: true\nid: roof\ntitle: Roof\n---\n\nTiles')
    const { store: next, project: loaded } = await afterRestart('House/House.md')

    await next.insertTask(loaded, makeTask({ id: 'door', title: 'Door' }), null)
    expect(exists('House/House_tasks/door.md')).toBe(true)
    await next.updateProject(loaded, { title: 'Villa' })
    await next.updateTask(loaded, 'roof', { status: 'done' })

    expect(vault.getMarkdownFiles().map((file) => file.path)).not.toContain('House/House_tasks/roof.md')
    expect(contentAt('Villa/_tasks/roof.md')).toContain('Tiles')
    expect((await afterRestart('Villa/Villa.md')).project.tasks.map((task) => task.id).sort()).toEqual(['door', 'roof'])
  })

  describe('importing', () => {
    const importNote = (note: TFile, handling: 'move' | 'copy'): Promise<string> =>
      store.importNoteAsTask(project, note, { status: 'todo', priority: 'low', handling })

    it('numbers notes of the same name instead of writing over a task', async () => {
      await add(project, { id: 'idea', title: 'Idea', description: 'Text of the task' })
      const moved = await vault.create('Notes/Idea.md', 'First note')
      const copied = await vault.create('Other/Idea.md', 'Second note')

      await importNote(moved, 'move')
      await importNote(copied, 'copy')

      expect(taskNotes('Projects/Plan')).toEqual(['idea 1.md', 'idea 2.md', 'idea.md'])
      expect(contentAt(`${TASKS}/idea.md`)).toContain('Text of the task')
      expect(contentAt(`${TASKS}/idea 1.md`)).toContain('First note')
      expect(contentAt(`${TASKS}/idea 2.md`)).toContain('Second note')
      expect(contentAt('Other/Idea.md')).toBe('Second note')
    })

    it('leaves a note whose properties it cannot read where it is', async () => {
      const content = '---\n: : :\n---\nText'
      const note = await vault.create('Notes/Idea.md', content)

      expect(await importNote(note, 'move')).toBe('skipped')
      expect(contentAt('Notes/Idea.md')).toBe(content)
      expect(taskNotes('Projects/Plan')).toEqual([])
    })

    it('stops an import from TaskNotes at a note it cannot read and leaves that note alone', async () => {
      const content = '---\n: : :\n---\nText'
      const source = await vault.create('TaskNotes/Idea.md', content)
      const idea = makeTask({ id: 'idea', title: 'Idea' })

      await expect(
        store.importTaskForest(project, [idea], new Map([[idea.id, source]]), 'move')
      ).rejects.toBeInstanceOf(UnreadableNoteError)

      expect(contentAt('TaskNotes/Idea.md')).toBe(content)
      expect(taskNotes('Projects/Plan')).toEqual([])
    })

    it('does not lose the text of a note when writing the task fails', async () => {
      const note = await vault.create('Notes/Idea.md', 'Text of the note')
      vi.spyOn(vault, 'process').mockRejectedValue(new Error('disk full'))

      await expect(importNote(note, 'move')).rejects.toThrow('disk full')

      expect(contentAt(note.path)).toContain('Text of the note')
    })

    it('keeps the text of an imported note from a Subtasks heading on', async () => {
      const text = 'Intro\n\n## Subtasks\n- [ ] Boxes\n\n## Costs\n300'
      await importNote(await vault.create('Notes/Moving.md', text), 'move')

      expect(contentAt(`${TASKS}/moving.md`)).toContain('300')
    })
  })

  describe('text beside what the plugin generates', () => {
    async function append(path: string, text: string): Promise<void> {
      const file = vault.getAbstractFileByPath(path)
      if (!(file instanceof TFile)) throw new Error(`no file at ${path}`)
      await vault.modify(file, `${contentAt(path).trimEnd()}\n\n${text}\n`)
    }

    it('keeps text below the subtask list of a task when the next subtask comes', async () => {
      await add(project, { id: 'top', title: 'Top' })
      await add(project, { id: 'one', title: 'One' }, 'top')
      await append(`${TASKS}/top.md`, '## Notes\nKeep this')
      const { store: next, project: loaded } = await afterRestart()

      await next.insertTask(loaded, makeTask({ id: 'two', title: 'Two' }), 'top')

      expect(contentAt(`${TASKS}/top.md`)).toContain('Keep this')
    })

    it('keeps text below the task list of a project when a task changes', async () => {
      await add(project, { id: 'one', title: 'One' })
      await append(PLAN, '## Notes\nKeep this')
      const { store: next, project: loaded } = await afterRestart()

      await next.updateTask(loaded, 'one', { status: 'done' })

      expect(contentAt(PLAN)).toContain('Keep this')
    })

    it('keeps a project description whole that has a heading starting with Tasks', async () => {
      await store.updateProject(project, { description: 'Goal\n\n## Tasks and roles\nalice: roof' })
      const { store: next, project: loaded } = await afterRestart()

      await next.updateProject(loaded, { color: '#123456' })

      expect(contentAt(PLAN)).toContain('alice: roof')
    })
  })

  it('copies the description of a task that was not opened yet', async () => {
    await add(project, { id: 'roof', title: 'Roof', description: 'Order the tiles' })
    const { store: next, project: loaded } = await afterRestart()

    const copy = await next.duplicateTask(loaded, 'roof', false)

    expect(findParentId(loaded, copy?.id ?? '')).toBeNull()
    expect(contentAt(copy?.filePath ?? '')).toContain('Order the tiles')
  })
})
