import type { App, Plugin } from 'obsidian'
import { TFile } from 'obsidian'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeApp, type FakeVault } from '#test/fakeVault'
import { DEFAULT_SETTINGS, makeTask, parseFrontmatter, type PMSettings, type Project } from '@dotpm/core'
import { ProjectStore, TaskFileNameConflictError } from './ProjectStore'

const SETTINGS: PMSettings = { ...DEFAULT_SETTINGS, autoSchedule: false }
const PLAN = 'Projects/Plan/Plan.md'
const TASKS = 'Projects/Plan/_tasks'

const fakePlugin = { registerEvent: () => {}, register: () => {} } as unknown as Plugin

describe('changes made outside the plugin', () => {
  let app: App
  let vault: FakeVault
  let store: ProjectStore
  let project: Project

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fake = makeFakeApp({ liveMetadataCache: true })
    app = fake.app as unknown as App
    vault = fake.vault
    store = new ProjectStore(app, () => SETTINGS)
    store.registerVaultSync(fakePlugin)
    project = await store.createProject('Plan', 'Projects')
    await store.insertTask(project, makeTask({ id: 'alpha', title: 'alpha' }))
    await store.insertTask(project, makeTask({ id: 'beta', title: 'beta' }))
    await vi.advanceTimersByTimeAsync(60_000)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function fileAt(path: string): TFile {
    const file = app.vault.getAbstractFileByPath(path)
    if (!(file instanceof TFile)) throw new Error(`no file at ${path}`)
    return file
  }

  const contentAt = (path: string): string => vault.contentAt(path) ?? ''
  const paths = (): string[] =>
    vault
      .getMarkdownFiles()
      .map((file) => file.path)
      .sort()

  /** An edit from a Markdown tab, another program or another device. */
  async function edit(path: string, change: (content: string) => string): Promise<void> {
    await app.vault.modify(fileAt(path), change(contentAt(path)))
  }

  const typeInto = (path: string, text: string): Promise<void> =>
    edit(path, (content) => content.replace(/\n(Project|Parent): \[\[/, `\n${text}\n\n$1: [[`))

  /** The project as the next start of Obsidian reads it, with a store that knows nothing yet. */
  async function afterRestart(): Promise<{ store: ProjectStore; project: Project }> {
    const next = new ProjectStore(app, () => SETTINGS)
    const loaded = await next.loadProjectByPath(PLAN)
    if (!loaded) throw new Error('the project does not load')
    return { store: next, project: loaded }
  }

  it('keeps text typed into a task note when the plugin rewrites it later', async () => {
    await typeInto(`${TASKS}/alpha.md`, 'Typed by hand')
    await vi.advanceTimersByTimeAsync(1000)

    await store.updateTask(project, 'alpha', { title: 'omega' })

    expect(contentAt(`${TASKS}/omega.md`)).toContain('Typed by hand')
  })

  it('keeps text typed into a project note when the plugin rewrites it later', async () => {
    await store.updateProject(project, { description: 'First version' })
    await vi.advanceTimersByTimeAsync(60_000)
    await edit(PLAN, (content) => content.replace('First version', 'Typed by hand'))
    await vi.advanceTimersByTimeAsync(1000)

    await store.updateTask(project, 'alpha', { status: 'done' })

    expect(contentAt(PLAN)).toContain('Typed by hand')
  })

  it.each([
    ['properties', { priority: 'high' }],
    ['text', { description: 'New text' }]
  ] as const)('keeps an edit made right after the plugin wrote the %s of the same note', async (_what, patch) => {
    await store.updateTask(project, 'alpha', patch)
    await vi.advanceTimersByTimeAsync(2000)
    await typeInto(`${TASKS}/alpha.md`, 'Typed by hand')
    await edit(`${TASKS}/alpha.md`, (content) => content.replace('status: "todo"', 'status: "done"'))
    await vi.advanceTimersByTimeAsync(1000)

    await store.updateTask(project, 'alpha', { title: 'omega' })

    expect(contentAt(`${TASKS}/omega.md`)).toContain('Typed by hand')
    expect(contentAt(`${TASKS}/omega.md`)).toContain('status: "done"')
  })

  it('keeps an edit made right after a note was created', async () => {
    await store.insertTask(project, makeTask({ id: 'gamma', title: 'gamma' }))
    await typeInto(`${TASKS}/gamma.md`, 'Typed by hand')
    await vi.advanceTimersByTimeAsync(1000)

    await store.updateTask(project, 'gamma', { title: 'omega' })

    expect(contentAt(`${TASKS}/omega.md`)).toContain('Typed by hand')
  })

  it('does not read the project again for what it wrote itself', async () => {
    const parent = await store.createProject('Parent', 'Projects')
    await vi.advanceTimersByTimeAsync(60_000)
    const changed: string[] = []
    store.onProjectChanged((path) => changed.push(path))

    await store.updateTask(project, 'alpha', { priority: 'high' })
    await store.updateTask(project, 'alpha', { description: 'New text' })
    await store.updateTask(project, 'alpha', { title: 'omega' })
    await store.insertTask(project, makeTask({ id: 'gamma', title: 'gamma' }), 'beta')
    const saves = changed.length
    await store.repointProjectParent(PLAN, parent.filePath)
    await vi.advanceTimersByTimeAsync(60_000)

    expect(changed.length).toBe(saves)
  })

  it('keeps an edit Obsidian had not parsed yet when the project was read again', async () => {
    const cache = app.metadataCache
    const parse = cache.getFileCache.bind(cache)
    const note = fileAt(`${TASKS}/alpha.md`)
    const before = parse(note)
    const busy = vi.spyOn(cache, 'getFileCache').mockImplementation((file) => (file === note ? before : parse(file)))
    await edit(note.path, (content) => content.replace('priority: "medium"', 'priority: "high"'))
    await vi.advanceTimersByTimeAsync(1000)
    busy.mockRestore()
    ;(cache as unknown as { emit(name: string, file: TFile): void }).emit('changed', note)
    await vi.advanceTimersByTimeAsync(60_000)

    await store.updateTask(project, 'alpha', { due: '2027-03-01' })

    expect(contentAt(note.path)).toContain('priority: "high"')
  })

  it('writes what is changed or added while the project is read again', async () => {
    const read = app.vault.cachedRead.bind(app.vault)
    const parse = app.metadataCache.getFileCache.bind(app.metadataCache)
    vi.spyOn(app.metadataCache, 'getFileCache').mockImplementation((file) =>
      file.basename === 'gamma' ? null : parse(file)
    )
    vi.spyOn(app.vault, 'cachedRead').mockImplementation(async (file) => {
      await new Promise((resolve) => window.setTimeout(resolve, 50))
      return read(file)
    })
    await vault.create(`${TASKS}/gamma.md`, '---\npm-task: true\nid: gamma\ntitle: gamma\n---\n')
    await vi.advanceTimersByTimeAsync(320)

    const writes = Promise.all([
      store.updateTask(project, 'alpha', { due: '2027-03-01' }),
      store.insertTask(project, makeTask({ id: 'delta', title: 'delta' }))
    ])
    await vi.advanceTimersByTimeAsync(60_000)
    await writes

    expect(paths()).toContain(`${TASKS}/delta.md`)
    expect(contentAt(`${TASKS}/alpha.md`)).toContain('2027-03-01')
  })

  describe('while the project is read again', () => {
    /** Starts reading after an edit from elsewhere, slowly enough for a change made here to come in. */
    async function readingAfter(change: () => Promise<unknown>): Promise<void> {
      const read = app.vault.cachedRead.bind(app.vault)
      vi.spyOn(app.metadataCache, 'getFileCache').mockReturnValue(null)
      vi.spyOn(app.vault, 'cachedRead').mockImplementation(async (file) => {
        const content = await read(file)
        await new Promise((resolve) => window.setTimeout(resolve, 50))
        return content
      })
      await change()
      await vi.advanceTimersByTimeAsync(320)
    }

    it('keeps both when a task is changed here and in its note', async () => {
      await readingAfter(async () => {
        await typeInto(`${TASKS}/alpha.md`, 'Typed by hand')
        await edit(`${TASKS}/alpha.md`, (content) => content.replace('priority: "medium"', 'priority: "high"'))
      })

      const saving = store.updateTask(project, 'alpha', { due: '2027-03-01', title: 'omega' })
      await vi.advanceTimersByTimeAsync(60_000)
      await saving

      const note = contentAt(`${TASKS}/omega.md`)
      expect(note).toContain('priority: "high"')
      expect(note).toContain('2027-03-01')
      expect(note).toContain('Typed by hand')
    })

    it('does not bring back a task deleted or archived meanwhile', async () => {
      await readingAfter(() => typeInto(`${TASKS}/alpha.md`, 'Typed by hand'))

      const changes = Promise.all([store.deleteTask(project, 'beta'), store.archiveTask(project, 'alpha')])
      await vi.advanceTimersByTimeAsync(60_000)
      await changes
      await store.updateTask(project, 'alpha', { status: 'done' })

      expect(project.tasks.map((task) => task.id)).toEqual(['alpha'])
      expect(paths()).toEqual([PLAN, `${TASKS}/Archive/alpha.md`])
      expect(contentAt(`${TASKS}/Archive/alpha.md`)).toContain('Typed by hand')
    })

    it('keeps a change that could not be written, and the edit in another note', async () => {
      vi.spyOn(app.fileManager, 'processFrontMatter').mockRejectedValueOnce(new Error('disk full'))
      await expect(store.updateTask(project, 'alpha', { due: '2027-03-01' })).rejects.toThrow('disk full')
      await edit(`${TASKS}/beta.md`, (content) => content.replace('priority: "medium"', 'priority: "high"'))
      await vi.advanceTimersByTimeAsync(60_000)

      await store.updateTask(project, 'beta', { status: 'done' })

      expect(contentAt(`${TASKS}/alpha.md`)).toContain('2027-03-01')
      expect(contentAt(`${TASKS}/beta.md`)).toContain('priority: "high"')
      expect(contentAt(`${TASKS}/beta.md`)).toContain('status: "done"')
    })
  })

  it.fails('BUG DP-31: a project taken out of the archive on another device is archived again here', async () => {
    await store.updateProject(project, { archived: true })
    await vi.advanceTimersByTimeAsync(60_000)
    await edit(PLAN, (content) => content.replace('archived: true\n', ''))
    await vi.advanceTimersByTimeAsync(60_000)

    await store.updateTask(project, 'alpha', { due: '2027-03-01' })

    expect(contentAt(PLAN)).not.toContain('archived: true')
  })

  it('drops a task whose note was deleted and does not write it again', async () => {
    await app.fileManager.trashFile(fileAt(`${TASKS}/alpha.md`))
    await vi.advanceTimersByTimeAsync(1000)
    expect(project.tasks.map((task) => task.id)).toEqual(['beta'])

    await store.updateTask(project, 'beta', { title: 'gamma' })

    expect(paths()).toEqual([PLAN, `${TASKS}/gamma.md`])
    expect(contentAt(PLAN)).not.toContain('alpha')
  })

  it('lets go of a project whose note was deleted', async () => {
    const changed = vi.fn<(path: string) => void>()
    store.onProjectChanged(changed)

    await app.fileManager.trashFile(fileAt(PLAN))
    await vi.advanceTimersByTimeAsync(1000)

    expect(await store.loadProjectByPath(PLAN)).toBeNull()
    expect(changed).toHaveBeenCalledWith(PLAN)
  })

  it('rewrites a note with Windows line endings without doubling the lines it generates', async () => {
    await store.insertTask(project, makeTask({ id: 'child', title: 'child' }), 'alpha')
    await store.updateTask(project, 'alpha', { description: 'First line\n\nSecond line' })
    for (const path of paths()) await edit(path, (content) => content.replace(/\n/g, '\r\n'))
    const { store: next, project: loaded } = await afterRestart()

    await next.updateTask(loaded, 'alpha', { title: 'omega' })

    const body = contentAt(`${TASKS}/omega.md`).split('\n---\n')[1]
    expect(body.trim().split('\n')).toEqual([
      'First line',
      '',
      'Second line',
      '',
      'Project: [[Plan|Plan]]',
      '',
      '## Subtasks',
      '- [ ] [[child|child]]'
    ])
    expect(contentAt(PLAN).match(/## Tasks/g)).toHaveLength(1)
  })

  it('keeps properties of every shape it does not know through a rewrite, a retitle and the archive', async () => {
    const foreign = [
      'started: "2026-03-29"',
      'quote: "He said \\"no\\" & left: #1"',
      'backup: C:\\temp\\$1',
      'nested:',
      '  list: [1, two, null]',
      '  empty:',
      'steps: |',
      '  one',
      '  two'
    ].join('\n')
    const known = parseFrontmatter(`---\n${foreign}\n---\n`)
    await edit(`${TASKS}/alpha.md`, (content) => content.replace('---\n', () => `---\n${foreign}\n`))
    await vi.advanceTimersByTimeAsync(1000)

    await store.updateTask(project, 'alpha', { description: 'New text' })
    await store.updateTask(project, 'alpha', { title: 'omega' })
    await store.archiveTask(project, 'alpha')

    const kept = parseFrontmatter(contentAt(`${TASKS}/Archive/omega.md`))
    expect(kept.kind === 'frontmatter' && kept.frontmatter).toMatchObject(
      known.kind === 'frontmatter' ? known.frontmatter : {}
    )
  })

  it('follows a loaded project whose folder is renamed', async () => {
    const folder = app.vault.getAbstractFileByPath('Projects/Plan')
    if (!folder) throw new Error('no project folder')
    await app.vault.rename(folder, 'Done/Plan')
    await vi.advanceTimersByTimeAsync(1000)

    await store.updateTask(project, 'alpha', { status: 'done' })

    expect(paths()).toEqual(['Done/Plan/Plan.md', 'Done/Plan/_tasks/alpha.md', 'Done/Plan/_tasks/beta.md'])
    expect(contentAt('Done/Plan/_tasks/alpha.md')).toContain('status: "done"')
  })

  it('follows a renamed folder with what is being saved and what lies deeper in it', async () => {
    const shed = await store.createProject('Shed', 'Projects/Plan', { parentPath: PLAN })
    const folder = app.vault.getAbstractFileByPath('Projects/Plan')
    if (!folder) throw new Error('no project folder')

    const saving = store.updateTask(project, 'alpha', { status: 'done' })
    await app.vault.rename(folder, 'Done/House')
    await saving
    await vi.advanceTimersByTimeAsync(1000)
    await store.insertTask(shed, makeTask({ id: 'roof', title: 'roof' }))
    await store.updateTask(project, 'beta', { status: 'done' })

    expect(paths()).toEqual([
      'Done/House/Plan.md',
      'Done/House/Shed/Shed.md',
      'Done/House/Shed/_tasks/roof.md',
      'Done/House/_tasks/alpha.md',
      'Done/House/_tasks/beta.md'
    ])
    expect(contentAt('Done/House/_tasks/alpha.md')).toContain('status: "done"')
    expect(contentAt('Done/House/Shed/Shed.md')).toContain('parent: "[[Done/House/Plan]]"')
  })

  it('keeps the sub-projects at every depth when the project note is renamed by hand', async () => {
    const shed = await store.createProject('Shed', 'Projects/Plan', { parentPath: PLAN })
    await store.createProject('Shelf', 'Projects/Plan/Shed', { parentPath: shed.filePath })
    await vi.advanceTimersByTimeAsync(60_000)

    await app.fileManager.renameFile(fileAt(PLAN), 'Projects/Plan/House.md')
    await vi.advanceTimersByTimeAsync(1000)

    const next = new ProjectStore(app, () => SETTINGS)
    const parentOf = async (path: string) => (await next.loadProjectByPath(path))?.parentPath
    expect(await parentOf('Projects/House/Shed/Shed.md')).toBe('Projects/House/House.md')
    expect(await parentOf('Projects/House/Shed/Shelf/Shelf.md')).toBe('Projects/House/Shed/Shed.md')
  })

  it('saves a project with a note renamed by hand although a namesake holds the name of its title', async () => {
    await store.insertTask(project, makeTask({ id: 'second', title: 'alpha' }))
    await vi.advanceTimersByTimeAsync(60_000)
    await app.fileManager.renameFile(fileAt(`${TASKS}/alpha 1.md`), `${TASKS}/Alpha west.md`)
    await vi.advanceTimersByTimeAsync(1000)

    await store.updateTask(project, 'second', { status: 'done' })
    await store.updateTask(project, 'beta', { status: 'done' })

    const { project: loaded } = await afterRestart()
    expect(loaded.tasks.filter((task) => task.status === 'done').map((task) => task.id)).toEqual(['beta', 'second'])
  })

  it('keeps the tasks of a project whose note takes a name another folder has', async () => {
    await app.vault.createFolder('Projects/Garden')

    await app.fileManager.renameFile(fileAt(PLAN), 'Projects/Plan/Garden.md')
    await vi.advanceTimersByTimeAsync(1000)
    await store.updateTask(project, 'alpha', { status: 'done' })

    expect(paths()).toEqual(['Projects/Plan/Garden.md', `${TASKS}/alpha.md`, `${TASKS}/beta.md`])
    expect(contentAt(`${TASKS}/alpha.md`)).toContain('status: "done"')
    const loaded = await new ProjectStore(app, () => SETTINGS).loadProjectByPath('Projects/Plan/Garden.md')
    expect(loaded?.tasks.map((task) => task.id)).toEqual(['alpha', 'beta'])
  })

  it('never writes one task over the note of another', async () => {
    await store.insertTask(project, makeTask({ id: 'second', title: 'alpha', description: 'Text of the second' }))
    await store.updateTask(project, 'alpha', { description: 'Text of the first' })
    await vi.advanceTimersByTimeAsync(60_000)
    // Its title asks for the name the first one's note holds.
    await app.fileManager.renameFile(fileAt(`${TASKS}/alpha 1.md`), `${TASKS}/East.md`)
    await vi.advanceTimersByTimeAsync(1000)
    await store.updateTask(project, 'second', { description: 'Text of the second, longer' }).catch(() => undefined)
    expect(contentAt(`${TASKS}/alpha.md`)).toContain('Text of the first')

    // Now both ask for it at once: each gets a note of its own, or neither is written.
    await app.fileManager.renameFile(fileAt(`${TASKS}/alpha.md`), `${TASKS}/West.md`)
    await vi.advanceTimersByTimeAsync(1000)
    const outcome: unknown = await store.updateTasks(project, ['alpha', 'second'], { status: 'done' }).then(
      () => 'written',
      (error: unknown) => (error instanceof TaskFileNameConflictError ? 'refused' : error)
    )
    expect(['written', 'refused']).toContain(outcome)
    const holding = (text: string): string[] => paths().filter((path) => contentAt(path).includes(text))
    const [first, second] = [holding('Text of the first'), holding('Text of the second')]
    expect([first.length, second.length]).toEqual([1, 1])
    expect(first).not.toEqual(second)
  })

  it('loads a project in which two tasks name each other as parent', async () => {
    await edit(`${TASKS}/alpha.md`, (content) => content.replace('parentId:', 'parentId: "[[beta|beta]]"'))
    await edit(`${TASKS}/beta.md`, (content) => content.replace('parentId:', 'parentId: "[[alpha|alpha]]"'))

    const loaded = await new ProjectStore(app, () => SETTINGS).loadProjectByPath(PLAN)

    expect([...(loaded?.taskIndex.keys() ?? [])].sort()).toEqual(['alpha', 'beta'])
  })

  it('takes a title typed as a bare number for text', async () => {
    await edit(`${TASKS}/alpha.md`, (content) => content.replace('title: "alpha"', 'title: 2026'))
    const { store: next, project: loaded } = await afterRestart()

    await next.updateTask(loaded, 'alpha', { status: 'done' })

    expect((await afterRestart()).project.tasks[0]).toMatchObject({ id: 'alpha', title: '2026', status: 'done' })
  })
})
