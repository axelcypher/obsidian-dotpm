import type { App } from 'obsidian'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeFakeApp } from '#test/fakeVault'
import { DEFAULT_SETTINGS, makeTask, today, type PMSettings } from '@dotpm/core'
import { ProjectStore, VaultIndex } from '#store'
import type PMPlugin from '#main'
import { AutoArchiver } from './AutoArchiver'

describe('the daily archiving', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.fails('BUG DP-5: stops at a task whose namesake is archived already, every project after it included', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = makeFakeApp({ liveMetadataCache: true }).app as unknown as App
    const settings: PMSettings = { ...structuredClone(DEFAULT_SETTINGS), autoArchiveDays: 7, autoSchedule: false }
    const index = new VaultIndex(app, () => settings)
    const store = new ProjectStore(app, () => settings, index)
    const completed = today().subtract({ days: 30 }).toString()
    const weekly = await store.createProject('Alpha', 'Projects')
    await store.insertTask(weekly, makeTask({ id: 'last', title: 'Weekly report', status: 'done', completed }))
    await store.archiveTask(weekly, 'last')
    await store.insertTask(weekly, makeTask({ id: 'this', title: 'Weekly report', status: 'done', completed }))
    const other = await store.createProject('Beta', 'Projects')
    await store.insertTask(other, makeTask({ id: 'old', title: 'Old', status: 'done', completed }))
    index.build()

    const plugin = { app, index, store, settings, showNotice: () => {}, saveSettings: async () => {} }
    // An error may well be reported; what counts is what the pass has done all the same.
    await new AutoArchiver(plugin as unknown as PMPlugin).check().catch((e: unknown) => e)

    expect(other.tasks.map((task) => task.archived)).toEqual([true])
  })
})
