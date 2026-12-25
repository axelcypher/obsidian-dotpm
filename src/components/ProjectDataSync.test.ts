import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { App, TFile } from 'obsidian'
import { Platform } from 'obsidian'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SETTINGS,
  parseFrontmatter,
  t,
  type PMSettings,
  type Project,
  type ProjectDataRow,
  type ProjectDataValue
} from '@dotpm/core'
import { makeFakeApp, type FakeVault } from '#test/fakeVault'
import type PMPlugin from '#main'
import { ProjectStore, VaultIndex } from '#store'
import { readProjectDataWorkbook, writeProjectDataWorkbook } from '../integrations/projectDataXlsx'
import { ProjectDataSync } from './ProjectDataSync'
import { ProjectFiles } from './ProjectFiles'

const LABELS = { sheet: t('sheet.name'), mailMerge: t('sheet.mailMerge'), key: t('sheet.key'), value: t('sheet.value') }
const FOLDER = DEFAULT_SETTINGS.projectFolderProperty
const BODY = 'Text below the properties\n\n- [ ] keep this\n'
const EARLIER = new Date('2026-03-01T10:00:00Z')
const LATER = new Date('2026-03-01T11:00:00Z')

describe('ProjectDataSync', () => {
  const nodeRequire = createRequire(import.meta.url)
  const win = window as unknown as { require?: (id: string) => unknown }
  let root: string
  let app: App
  let vault: FakeVault
  let settings: PMSettings
  let index: VaultIndex
  let store: ProjectStore
  let files: ProjectFiles
  let sync: ProjectDataSync
  let house: Project
  let vaultSheets: Map<string, { data: ArrayBuffer; mtime: number }>

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    root = mkdtempSync(join(tmpdir(), 'dotpm-sheets-'))
    Platform.isDesktopApp = true
    win.require = nodeRequire
    const fake = makeFakeApp({ liveMetadataCache: true })
    app = fake.app as unknown as App
    vault = fake.vault
    vaultSheets = new Map()
    Object.assign(vault, {
      adapter: {
        stat: async (path: string) => vaultSheets.get(path) ?? null,
        readBinary: async (path: string) => vaultSheets.get(path)?.data,
        writeBinary: async (path: string, data: ArrayBuffer) => {
          if (!vaultSheets.has(path)) await vault.createBinary(path, data)
          vaultSheets.set(path, { data, mtime: LATER.getTime() })
        }
      }
    })
    settings = structuredClone(DEFAULT_SETTINGS)
    settings.projectDataFields = [
      { key: 'client', label: 'Client', group: 'People' },
      { key: 'plot', label: 'Plot', group: 'Site' }
    ]
    index = new VaultIndex(app, () => settings)
    store = new ProjectStore(app, () => settings, index)
    files = new ProjectFiles(app, () => settings)
    sync = new ProjectDataSync({
      app,
      index,
      settings,
      projectFiles: files,
      saveSettings: async () => {},
      showNotice: () => {}
    } as unknown as PMPlugin)
    house = await store.createProject('House', 'Projects')
    index.build()
  })

  afterEach(() => {
    Platform.isDesktopApp = false
    delete win.require
    rmSync(root, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  /** Writes a project's data note as a person would, saved at `at`. */
  async function writeNote(project: Project, frontmatter: string, at = EARLIER): Promise<TFile> {
    const content = `---\n${frontmatter}\n---\n\n${BODY}`
    const path = files.path(project.filePath, 'data')
    const existing = files.file(project.filePath, 'data')
    if (existing) await vault.modify(existing, content)
    const file = existing ?? (await vault.create(path, content))
    file.stat = { ctime: 0, mtime: at.getTime(), size: content.length }
    return file
  }

  const folderLine = (folder: string): string => `${FOLDER}: ${JSON.stringify(folder)}`
  const sheetIn = (folder: string): string => join(folder, files.sheetName())

  function noteOf(project: Project): Record<string, unknown> {
    const parsed = parseFrontmatter(vault.contentAt(files.path(project.filePath, 'data')) ?? '')
    if (parsed.kind !== 'frontmatter') throw new Error('the data note has no properties')
    return parsed.frontmatter
  }

  /** What Excel does: saves the sheet with these values, at `at`. */
  function saveInExcel(path: string, values: Record<string, ProjectDataValue>, at = LATER): void {
    const rows: ProjectDataRow[] = Object.entries(values).map(([key, value]) => ({
      group: 'All',
      label: key,
      key,
      value
    }))
    writeFileSync(path, writeProjectDataWorkbook(rows, LABELS))
    utimesSync(path, at, at)
  }

  const readSheet = (path: string): Record<string, ProjectDataValue> =>
    readProjectDataWorkbook(readFileSync(path), LABELS)

  /** Makes the next write to a sheet outside the vault fail, as it does while Excel has it open. */
  function lockSheets(): () => void {
    const fs = nodeRequire('node:fs') as typeof import('node:fs')
    const spy = vi
      .spyOn(fs.promises, 'writeFile')
      .mockRejectedValue(Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' }))
    return () => spy.mockRestore()
  }

  it('writes the sheet once and then leaves both sides alone', async () => {
    await writeNote(house, `${folderLine(root)}\nclient: alice\nplot: 7\nextra: Größe "12" & $1`)

    await sync.syncAll()

    const sheet = sheetIn(root)
    expect(readSheet(sheet)).toEqual({ [FOLDER]: root, client: 'alice', plot: 7, extra: 'Größe "12" & $1' })
    expect(sync.status(house.filePath)).toEqual({ ok: true, message: '' })

    utimesSync(sheet, LATER, LATER)
    settings.projectDataSheets[house.filePath].mtime = LATER.getTime()
    vault.resetCounts()
    await sync.syncAll()

    expect(statSync(sheet).mtimeMs).toBe(LATER.getTime())
    expect(vault.modifyCount.size).toBe(0)
  })

  it('takes a value from the sheet and leaves the rest of the note as it is', async () => {
    const other = 'areas: [north, south]\nnested:\n  a: 1\naliases: [Home]'
    await writeNote(house, `${folderLine(root)}\nclient: alice\nplot: 7\n${other}`)
    await sync.sync(house.filePath)
    const before = noteOf(house)

    saveInExcel(sheetIn(root), { ...readSheet(sheetIn(root)), plot: 12 })
    await sync.sync(house.filePath)

    expect(noteOf(house)).toEqual({ ...before, plot: 12 })
    expect(vault.contentAt(files.path(house.filePath, 'data'))).toContain(BODY)

    await sync.sync(house.filePath)
    expect(statSync(sheetIn(root)).mtimeMs).toBe(LATER.getTime())
  })

  it('keeps a value whose row someone deleted from the sheet', async () => {
    await writeNote(house, `${folderLine(root)}\nclient: alice\nplot: 7`)
    await sync.sync(house.filePath)

    saveInExcel(sheetIn(root), { client: 'bob' })
    await sync.sync(house.filePath)

    expect(noteOf(house)).toEqual({ [FOLDER]: root, client: 'bob', plot: 7 })
  })

  it.each([
    ['the note', LATER, EARLIER, 8],
    ['the sheet', EARLIER, LATER, 9]
  ])('lets %s win when it is the newer of two changed sides', async (_what, noteAt, sheetAt, plot) => {
    await writeNote(house, `${folderLine(root)}\nplot: 7`)
    await sync.sync(house.filePath)

    await writeNote(house, `${folderLine(root)}\nplot: 8`, noteAt)
    saveInExcel(sheetIn(root), { [FOLDER]: root, client: null, plot: 9 }, sheetAt)
    await sync.sync(house.filePath)

    expect([noteOf(house).plot, readSheet(sheetIn(root)).plot]).toEqual([plot, plot])
  })

  it('reports a missing project folder instead of creating it, and recovers', async () => {
    const folder = join(root, 'offline drive')
    await writeNote(house, `${folderLine(folder)}\nclient: alice`)

    await sync.sync(house.filePath)
    expect(sync.status(house.filePath)).toEqual({ ok: false, message: t('sheet.folderMissing', { folder }) })
    expect(existsSync(folder)).toBe(false)

    mkdirSync(folder)
    await sync.sync(house.filePath)
    expect(sync.status(house.filePath)?.ok).toBe(true)
    expect(readSheet(sheetIn(folder)).client).toBe('alice')
  })

  it('writes a sheet that was open in Excel with a later pass', async () => {
    await writeNote(house, `${folderLine(root)}\nclient: alice`)
    await sync.sync(house.filePath)
    await writeNote(house, `${folderLine(root)}\nclient: bob`)

    const release = lockSheets()
    await sync.sync(house.filePath)
    expect(sync.status(house.filePath)).toEqual({ ok: false, message: t('sheet.locked') })
    expect(noteOf(house).client).toBe('bob')

    release()
    await sync.sync(house.filePath)
    expect(sync.status(house.filePath)).toEqual({ ok: true, message: '' })
    expect(readSheet(sheetIn(root)).client).toBe('bob')
  })

  it.each([
    ['empty', ''],
    ['no workbook', 'not a workbook'],
    ['cut off', 'PK\u0003\u0004']
  ])('takes nothing from a sheet that is %s', async (_what, content) => {
    await writeNote(house, `${folderLine(root)}\nclient: alice\nplot: 7`)
    await sync.sync(house.filePath)
    const before = noteOf(house)

    writeFileSync(sheetIn(root), content)
    utimesSync(sheetIn(root), LATER, LATER)
    await sync.sync(house.filePath)

    expect(noteOf(house)).toEqual(before)
  })

  it('does not take a sheet it cannot look at for a missing one', async () => {
    await writeNote(house, `${folderLine(root)}\nclient: alice`)
    await sync.sync(house.filePath)
    saveInExcel(sheetIn(root), { [FOLDER]: root, client: 'bob' })
    const fs = nodeRequire('node:fs') as typeof import('node:fs')
    const stat = fs.promises.stat.bind(fs.promises)
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    const spy = vi
      .spyOn(fs.promises, 'stat')
      .mockImplementation(async (path) => (path === sheetIn(root) ? Promise.reject(denied) : stat(path)))

    await sync.sync(house.filePath)
    expect(sync.status(house.filePath)?.ok).toBe(false)
    expect(readSheet(sheetIn(root)).client).toBe('bob')

    spy.mockRestore()
    await sync.sync(house.filePath)
    expect(noteOf(house).client).toBe('bob')
  })

  it('runs two passes over one project one after the other, so the second has nothing left to write', async () => {
    await writeNote(house, `${folderLine(root)}\nclient: alice`)
    const fs = nodeRequire('node:fs') as typeof import('node:fs')
    const writes = vi.spyOn(fs.promises, 'writeFile')

    await Promise.all([sync.sync(house.filePath), sync.sync(house.filePath)])

    expect(writes).toHaveBeenCalledTimes(1)
  })

  it('takes the project folder from the description only where the data note names none', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    const other = join(root, 'other')
    mkdirSync(other)
    const garden = await store.createProject('Garden', 'Projects', { description: `Projektordner: ${other}` })
    await store.updateProject(house, { description: `Projektordner: ${other}` })
    await writeNote(house, `${folderLine(root)}\nclient: alice`)
    index.build()

    const done = sync.setUpAllProjects()
    await vi.advanceTimersByTimeAsync(10_000)
    vi.useRealTimers()

    expect(await done).toEqual({ created: 1, folders: 1 })
    expect([noteOf(house)[FOLDER], noteOf(garden)[FOLDER]]).toEqual([root, other])
    expect(readSheet(sheetIn(root)).client).toBe('alice')
    expect(existsSync(sheetIn(other))).toBe(true)
  })

  it('trashes the copy in the vault only once the sheet lies in the project folder', async () => {
    const copy = 'Projects/House/Project data.xlsx'
    await writeNote(house, 'client: alice')
    await sync.sync(house.filePath)
    expect(vault.getAbstractFileByPath(copy)).not.toBeNull()

    await writeNote(house, `${folderLine(root)}\nclient: alice`)
    const release = lockSheets()
    await sync.sync(house.filePath)
    expect(vault.getAbstractFileByPath(copy)).not.toBeNull()

    release()
    await sync.sync(house.filePath)
    expect(readSheet(sheetIn(root)).client).toBe('alice')
    expect(vault.getAbstractFileByPath(copy)).toBeNull()
  })

  it('touches no sheet while the sync is off', async () => {
    settings.projectDataSheetSync = false
    await writeNote(house, `${folderLine(root)}\nclient: alice`)

    await sync.syncAll()
    await sync.sync(house.filePath)

    expect(existsSync(sheetIn(root))).toBe(false)
  })

  describe('two projects that name the same project folder', () => {
    let garden: Project

    beforeEach(async () => {
      garden = await store.createProject('Garden', 'Projects')
      index.build()
      await writeNote(house, `${folderLine(root)}\nclient: alice\nplot: 7`, LATER)
      await writeNote(garden, `${folderLine(root)}\nclient: bob\nplot: 12`)
    })

    const clients = (): unknown[] => [noteOf(house).client, noteOf(garden).client]

    it('leaves the sheet to the first one and tells the second', async () => {
      await sync.sync(house.filePath)
      await sync.syncAll()

      expect(clients()).toEqual(['alice', 'bob'])
      expect(readSheet(sheetIn(root)).client).toBe('alice')
      expect(sync.status(house.filePath)?.ok).toBe(true)
      expect(sync.status(garden.filePath)).toEqual({ ok: false, message: t('sheet.taken', { project: 'House' }) })
    })

    it('goes on with the first one when both had the sheet before', async () => {
      const state = { path: sheetIn(root), mtime: 1, hash: '' }
      settings.projectDataSheets = { [house.filePath]: { ...state }, [garden.filePath]: { ...state } }

      await sync.syncAll()

      expect(clients()).toEqual(['alice', 'bob'])
      expect(readSheet(sheetIn(root)).client).toBe('alice')
    })

    it('hands the sheet over once the first one has another folder', async () => {
      const other = join(root, 'other')
      mkdirSync(other)
      await sync.sync(house.filePath)
      await sync.syncAll()

      await writeNote(house, `${folderLine(other)}\nclient: alice\nplot: 7`, LATER)
      await writeNote(garden, `${folderLine(root)}\nclient: bob\nplot: 12`, new Date())
      await sync.syncAll()

      expect(clients()).toEqual(['alice', 'bob'])
      expect([readSheet(sheetIn(other)).client, readSheet(sheetIn(root)).client]).toEqual(['alice', 'bob'])
      expect(sync.status(garden.filePath)?.ok).toBe(true)
    })
  })

  it('fills a data note just created from the sheet already lying in the folder', async () => {
    saveInExcel(sheetIn(root), { [FOLDER]: root, client: 'alice', plot: 7 }, EARLIER)
    await writeNote(house, `${folderLine(root)}\nclient:\nplot:`, LATER)

    await sync.sync(house.filePath)

    expect(noteOf(house)).toMatchObject({ client: 'alice', plot: 7 })
    expect(readSheet(sheetIn(root))).toMatchObject({ client: 'alice', plot: 7 })
  })

  it('stays with its folder when the sheet in there still names another one', async () => {
    saveInExcel(sheetIn(root), { [FOLDER]: join(root, 'template'), client: 'alice', plot: 7 }, EARLIER)
    await writeNote(house, folderLine(root), LATER)

    await sync.sync(house.filePath)
    await sync.sync(house.filePath)

    expect(noteOf(house)).toMatchObject({ [FOLDER]: root, client: 'alice' })
    expect(readSheet(sheetIn(root))).toMatchObject({ [FOLDER]: root, client: 'alice' })
  })

  it('fills a data note made anew after the old one was trashed from the sheet', async () => {
    await writeNote(house, `${folderLine(root)}\nclient: alice\nplot: 7`)
    await sync.sync(house.filePath)
    const note = files.file(house.filePath, 'data')
    if (!note) throw new Error('no data note')
    await app.fileManager.trashFile(note)
    await writeNote(house, `${folderLine(root)}\nclient:\nplot:`, LATER)

    await sync.sync(house.filePath)

    expect(noteOf(house)).toMatchObject({ client: 'alice', plot: 7 })
    expect(readSheet(sheetIn(root))).toMatchObject({ client: 'alice', plot: 7 })
  })
})
