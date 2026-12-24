import type { App, Plugin } from 'obsidian'
import { beforeEach, describe, expect, it } from 'vitest'
import { makeFakeApp, type FakeVault } from '#test/fakeVault'
import { DEFAULT_SETTINGS } from '@dotpm/core'
import { VaultIndex } from './VaultIndex'

const project = (id: string, title: string, extra = ''): string =>
  `---\npm-project: true\nid: ${id}\ntitle: ${title}\n${extra}---\n`

describe('projects whose folder is renamed in the file list', () => {
  let vault: FakeVault
  let index: VaultIndex

  beforeEach(async () => {
    const fake = makeFakeApp({ liveMetadataCache: true })
    vault = fake.vault
    index = new VaultIndex(fake.app as unknown as App, () => DEFAULT_SETTINGS)
    await vault.create('Projects/House/House.md', project('p1', 'House', 'archived: true\n'))
    await vault.create('Projects/House/Roof/Roof.md', project('p2', 'Roof', 'parent: "[[House]]"\n'))
    await vault.create('Projects/House/Roof/_tasks/tiles.md', '---\npm-task: true\nid: t1\nprojectId: p2\n---\n')
    index.build()
    index.register({ registerEvent: () => undefined } as unknown as Plugin)
    const folder = vault.getAbstractFileByPath('Projects/House')
    if (!folder) throw new Error('no folder')
    await vault.rename(folder, 'Projects/Villa')
  })

  it('keeps the tasks with the project they belong to', () => {
    expect(index.projectPathForTask('Projects/Villa/Roof/_tasks/tiles.md')).toBe('Projects/Villa/Roof/Roof.md')
    expect(index.taskRefs('Projects/Villa/Roof/Roof.md').map((ref) => ref.id)).toEqual(['t1'])
    expect(index.task('t1')?.path).toBe('Projects/Villa/Roof/_tasks/tiles.md')
  })

  it.fails('BUG DP-25: a sub-project stands beside its parent, no longer archived with it, until a restart', () => {
    expect(index.parentOf('Projects/Villa/Roof/Roof.md')?.id).toBe('p1')
    expect(index.isArchived('Projects/Villa/Roof/Roof.md')).toBe(true)
  })
})
