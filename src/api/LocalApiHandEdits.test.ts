import type { App, Plugin } from 'obsidian'
import { TFile } from 'obsidian'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeApp, type FakeVault } from '#test/fakeVault'
import { DEFAULT_SETTINGS, makeTask, type PMSettings } from '@dotpm/core'
import type { TaskResource } from '@dotpm/api'
import type PMPlugin from '#main'
import { ProjectStore } from '#store/ProjectStore'
import { VaultIndex } from '#store/VaultIndex'
import { ProjectFiles } from '../components/ProjectFiles'
import { LocalApi } from './LocalApi'

const SETTINGS: PMSettings = { ...DEFAULT_SETTINGS, autoSchedule: false }
const NOTE = 'Projects/Plan/_tasks/alpha.md'

describe('a task note edited by hand while a client works with the task', () => {
  const plugin = { registerEvent: () => undefined, register: () => undefined } as unknown as Plugin
  let app: App
  let vault: FakeVault
  let api: LocalApi
  let read: TaskResource
  let cursor: number

  beforeEach(async () => {
    vi.useFakeTimers()
    const fake = makeFakeApp({ liveMetadataCache: true })
    app = fake.app as unknown as App
    vault = fake.vault
    const index = new VaultIndex(app, () => SETTINGS)
    const store = new ProjectStore(app, () => SETTINGS, index)
    store.registerVaultSync(plugin)
    const projectFiles = new ProjectFiles(app, () => SETTINGS)
    api = new LocalApi({
      app,
      index,
      store,
      projectFiles,
      settings: SETTINGS,
      refreshViews: () => {}
    } as unknown as PMPlugin)
    api.attach()
    const project = await store.createProject('Plan', 'Projects')
    await store.insertTask(project, makeTask({ id: 'alpha', title: 'Alpha', due: '2027-03-01' }))
    index.build()
    index.register(plugin)
    // Past the time in which a change counts as the plugin's own.
    await vi.advanceTimersByTimeAsync(60_000)
    read = await api.getTask('alpha')
    cursor = (await api.changes(null)).cursor

    const note = app.vault.getAbstractFileByPath(NOTE)
    if (!(note instanceof TFile)) throw new Error('no note')
    await app.vault.process(note, (content) => content.replace('2027-03-01', '2027-04-15'))
    await vi.advanceTimersByTimeAsync(60_000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('serves the edited value and keeps it through a write that leaves it out', async () => {
    expect((await api.getTask('alpha')).due).toBe('2027-04-15')

    await api.updateTask('alpha', { priority: 'high' })

    expect(await api.getTask('alpha')).toMatchObject({ due: '2027-04-15', priority: 'high' })
    expect(vault.contentAt(NOTE)).toContain('2027-04-15')
  })

  it.fails('BUG DP-28: a client polling for changes is not told', async () => {
    expect((await api.changes(cursor)).changes.map((change) => change.id)).toContain('alpha')
  })

  it.fails('BUG DP-28: a write based on the version before the edit is not refused and takes it back', async () => {
    await expect(api.updateTask('alpha', { due: '2027-03-08' }, read.updatedAt)).rejects.toMatchObject({
      code: 'conflict'
    })
  })
})
