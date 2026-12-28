// @vitest-environment happy-dom
import type { App, Scope } from 'obsidian'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type PMPlugin from '#main'
import { makeFakeApp, type FakeVault } from '#test/fakeVault'
import { DEFAULT_SETTINGS, findTaskById, makeTask, t, type PMSettings, type Project, type Task } from '@dotpm/core'
import { ProjectStore } from '#store'
import { TaskEditor } from './TaskEditor'

const obsidian = vi.hoisted(() => ({
  notices: [] as string[],
  menu: new Map<string, () => unknown>(),
  /** The answer to the next question the editor asks. */
  confirm: true
}))
const form = vi.hoisted(() => ({ setParentId: (_id: string | null): void => undefined }))

vi.mock('obsidian', async (original) => {
  const { domPlatform } = await import('@dotpm/ui/dom-platform')
  const item = {
    title: '',
    setTitle(title: string) {
      this.title = title
      return this
    },
    setIcon() {
      return this
    },
    setWarning() {
      return this
    },
    onClick(handler: () => unknown) {
      obsidian.menu.set(this.title, handler)
      return this
    }
  }
  const menu = {
    addItem(build: (entry: typeof item) => unknown) {
      build(Object.create(item) as typeof item)
      return this
    },
    addSeparator() {
      return this
    },
    showAtPosition() {}
  }
  return {
    ...(await original<typeof import('obsidian')>()),
    ButtonComponent: vi.fn<(parent: HTMLElement) => unknown>(function (parent) {
      return domPlatform.createButton(parent)
    }),
    ExtraButtonComponent: vi.fn<(parent: HTMLElement) => unknown>(function (parent) {
      return domPlatform.createExtraButton(parent)
    }),
    Component: vi.fn<() => unknown>(function () {
      return { load: () => undefined, unload: () => undefined }
    }),
    Notice: vi.fn<(message: string) => void>(function (message) {
      obsidian.notices.push(message)
    }),
    Menu: vi.fn<() => unknown>(function () {
      return menu
    }),
    Keymap: { isModifier: () => false, isModEvent: () => false },
    MarkdownRenderer: { render: async () => undefined },
    setTooltip: () => undefined
  }
})
vi.mock('#ui/ModalFactory', () => ({
  confirmDialog: async () => obsidian.confirm,
  openTaskByPath: async () => undefined
}))
vi.mock('./TaskFormFields', () => ({
  renderTaskFormFields: (_parent: HTMLElement, ctx: typeof form) => {
    form.setParentId = ctx.setParentId
  }
}))
vi.mock('./NoteLinkSuggest', () => ({
  NoteLinkSuggest: vi.fn<() => unknown>(function () {
    return { attach: () => undefined, destroy: () => undefined }
  })
}))

const TASKS = 'Projects/Plan/_tasks'

describe('TaskEditor', () => {
  let app: App
  let vault: FakeVault
  let store: ProjectStore
  let project: Project
  let settings: PMSettings
  let openTask: ReturnType<typeof vi.fn<(state: { filePath: string }) => Promise<void>>>
  let openAsMarkdown: ReturnType<typeof vi.fn<(path: string) => Promise<void>>>

  beforeEach(async () => {
    obsidian.notices.length = 0
    obsidian.menu.clear()
    obsidian.confirm = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = makeFakeApp({ liveMetadataCache: true })
    app = fake.app as unknown as App
    vault = fake.vault
    settings = { ...DEFAULT_SETTINGS, autoSchedule: false }
    openAsMarkdown = vi.fn<(path: string) => Promise<void>>(async () => undefined)
    openTask = vi.fn<(state: { filePath: string }) => Promise<void>>(async () => undefined)
    store = new ProjectStore(app, () => settings)
    project = await store.createProject('Plan', 'Projects')
    await store.insertTask(project, makeTask({ id: 'trip', title: 'Trip', description: 'Pack the bags' }))
    await store.insertTask(project, makeTask({ id: 'flight', title: 'Flight', type: 'subtask' }), 'trip')
    await store.insertTask(project, makeTask({ id: 'hotel', title: 'Hotel', type: 'subtask' }), 'trip')
    await store.insertTask(project, makeTask({ id: 'taxes', title: 'Taxes' }))
    vault.resetCounts()
  })

  afterEach(() => {
    activeDocument.body.empty()
    vi.restoreAllMocks()
  })

  const task = (id: string): Task => {
    const found = findTaskById(project, id)
    if (!found) throw new Error(`no task ${id}`)
    return found
  }

  const notes = (): string[] =>
    vault
      .getMarkdownFiles()
      .filter((file) => file.path.startsWith(`${TASKS}/`))
      .map((file) => file.basename)
      .sort()

  const contentAt = (name: string): string => vault.contentAt(`${TASKS}/${name}.md`) ?? ''

  /** The editor on a task, as a modal or a tab shows it. */
  function open(id: string): { el: HTMLElement; editor: TaskEditor; close: () => Promise<void> } {
    const plugin = {
      settings,
      store,
      router: { openTask },
      openAsMarkdown
    } as unknown as PMPlugin
    const el = activeDocument.body.createDiv()
    let closed = false
    const close = (): void => {
      if (closed) return
      closed = true
      editor.handleClose()
    }
    const scope = { register: () => ({}), unregister: () => undefined } as unknown as Scope
    const editor = new TaskEditor(app, plugin, project, task(id), null, () => undefined, {
      surface: 'modal',
      close,
      scope
    })
    editor.mount(el)
    return {
      el,
      editor,
      close: async () => {
        close()
        await settled()
      }
    }
  }

  /** Closing saves without waiting for it. */
  const settled = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) await new Promise((resolve) => window.setTimeout(resolve, 0))
  }

  function type(el: HTMLElement, selector: string, value: string): void {
    const field = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)
    if (!field) throw new Error(`no field ${selector}`)
    field.value = value
    field.dispatchEvent(new Event('input'))
  }

  function button(el: HTMLElement, text: string): HTMLButtonElement {
    const found = [...el.querySelectorAll('button')].find((entry) => entry.textContent?.startsWith(text))
    if (!found) throw new Error(`no button ${text}`)
    return found
  }

  const subtaskRow = (el: HTMLElement, title: string): HTMLElement => {
    const row = [...el.querySelectorAll<HTMLElement>('.pm-modal-subtask-row')].find((entry) =>
      entry.textContent?.includes(title)
    )
    if (!row) throw new Error(`no subtask ${title}`)
    return row
  }

  function tick(el: HTMLElement, title: string): void {
    const box = subtaskRow(el, title).querySelector<HTMLInputElement>('input[type="checkbox"]')
    if (!box) throw new Error(`no box for ${title}`)
    box.checked = true
    box.dispatchEvent(new Event('change'))
  }

  const remove = (el: HTMLElement, title: string): void =>
    subtaskRow(el, title).querySelector<HTMLElement>('.pm-icon-btn')?.click()

  it('leaves the note alone when a task was only looked at', async () => {
    const before = contentAt('trip')

    await open('trip').close()

    expect(contentAt('trip')).toBe(before)
    expect([...vault.modifyCount.keys()]).toEqual([])
  })

  it('saves what was typed when the editor closes', async () => {
    const editor = open('trip')
    type(editor.el, '.pm-modal-description', 'Pack the bags and the camera')

    await editor.close()

    expect(contentAt('trip')).toContain('Pack the bags and the camera')
  })

  it('drops what was typed when the editor closes and saving on close is switched off', async () => {
    settings.saveTaskOnClose = false
    const editor = open('trip')
    type(editor.el, '.pm-modal-description', 'Never mind')

    await editor.close()

    expect(contentAt('trip')).toContain('Pack the bags')
    expect(contentAt('trip')).not.toContain('Never mind')
  })

  it('drops what was typed on cancel', async () => {
    const editor = open('trip')
    type(editor.el, '.pm-modal-description', 'Never mind')
    button(editor.el, t('common.cancel')).click()
    await settled()

    expect(contentAt('trip')).toContain('Pack the bags')
    expect(contentAt('trip')).not.toContain('Never mind')
  })

  it('keeps a value another client changed while the editor was open', async () => {
    const editor = open('trip')
    type(editor.el, '.pm-modal-description', 'Pack the camera')
    await store.updateTask(project, 'trip', { priority: 'high', due: '2027-03-01' })

    await editor.close()

    expect(task('trip')).toMatchObject({ priority: 'high', due: '2027-03-01', description: 'Pack the camera' })
  })

  it('writes a note for a subtask typed into the list and trashes the one removed from it', async () => {
    const editor = open('trip')
    const input = editor.el.querySelector<HTMLInputElement>('.pm-subtask-add-input')
    if (!input) throw new Error('no field for a new subtask')
    input.value = 'Rental car'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    remove(editor.el, 'Hotel')

    await editor.close()

    expect(notes()).toEqual(['flight', 'rental-car', 'taxes', 'trip'])
  })

  it('writes a subtask ticked in the list into its note', async () => {
    const editor = open('trip')
    tick(editor.el, 'Flight')

    await editor.close()

    expect(contentAt('flight')).toContain('status: "done"')
    expect(contentAt('hotel')).toContain('status: "todo"')
  })

  it('writes the tick of a subtask that already stood at 100 % too', async () => {
    await store.updateTask(project, 'flight', { progress: 100 })
    const editor = open('trip')
    tick(editor.el, 'Flight')

    await editor.close()

    expect(contentAt('flight')).toContain('status: "done"')
  })

  it('keeps a subtask another client added while the editor was open', async () => {
    const editor = open('trip')
    await store.insertTask(project, makeTask({ id: 'visa', title: 'Visa', type: 'subtask' }), 'trip')
    tick(editor.el, 'Flight')

    await editor.close()

    expect(notes()).toContain('visa')
  })

  it('keeps a value another client gave a subtask while the editor was open', async () => {
    const editor = open('trip')
    await store.updateTask(project, 'hotel', { due: '2027-03-01' })
    tick(editor.el, 'Flight')

    await editor.close()

    expect(task('hotel').due).toBe('2027-03-01')
  })

  it('keeps the text and the new title another client gave a subtask that is ticked here', async () => {
    const editor = open('trip')
    await store.updateTask(project, 'flight', { title: 'Night flight', description: 'Seat 12A' })
    tick(editor.el, 'Flight')
    remove(editor.el, 'Hotel')

    await editor.close()

    expect(notes()).toEqual(['night-flight', 'taxes', 'trip'])
    expect(contentAt('night-flight')).toContain('Seat 12A')
    expect(contentAt('night-flight')).toContain('status: "done"')
  })

  it('keeps the old title and says so when another note holds the new one', async () => {
    const editor = open('trip')
    type(editor.el, '.pm-te-title', 'Taxes')

    await editor.close()

    expect(notes()).toEqual(['flight', 'hotel', 'taxes', 'trip'])
    expect(obsidian.notices).toEqual([t('taskEditor.notSavedConflict', { name: 'taxes' })])
  })

  it('moves the task under the parent chosen in the form', async () => {
    const editor = open('taxes')
    form.setParentId('trip')

    await editor.close()

    expect(task('trip').subtasks.map((entry) => entry.id)).toEqual(['flight', 'hotel', 'taxes'])
    expect(contentAt('taxes')).toContain('Parent: [[trip|Trip]]')
  })

  it('deletes a task only after a yes', async () => {
    const choose = async (): Promise<void> => {
      open('taxes').el.querySelector<HTMLElement>('.pm-te-header-btn')?.click()
      await obsidian.menu.get(t('common.delete'))?.()
      await settled()
    }

    obsidian.confirm = false
    await choose()
    expect(notes()).toContain('taxes')

    obsidian.confirm = true
    await choose()
    expect(notes()).not.toContain('taxes')
  })

  it('saves what was typed before archiving a task from the menu', async () => {
    const editor = open('taxes')
    type(editor.el, '.pm-modal-description', 'Receipts are in the blue folder')
    editor.el.querySelector<HTMLElement>('.pm-te-header-btn')?.click()
    await obsidian.menu.get(t('common.archive'))?.()
    await settled()

    expect(contentAt('Archive/taxes')).toContain('Receipts are in the blue folder')
  })

  it('does not archive a task whose edits cannot be saved, and keeps them in the editor', async () => {
    const editor = open('taxes')
    type(editor.el, '.pm-te-title', 'Trip')
    type(editor.el, '.pm-modal-description', 'Receipts are in the blue folder')
    editor.el.querySelector<HTMLElement>('.pm-te-header-btn')?.click()
    await obsidian.menu.get(t('common.archive'))?.()
    await settled()

    expect(notes()).toContain('taxes')
    expect(obsidian.notices).toEqual([t('taskEditor.notSavedConflict', { name: 'trip' })])
    expect(editor.el.querySelector<HTMLTextAreaElement>('.pm-modal-description')?.value).toContain('blue folder')
  })

  it('opens a task renamed in the window under its new name in the tab', async () => {
    const editor = open('trip')
    type(editor.el, '.pm-te-title', 'Journey')
    editor.el.querySelector<HTMLElement>('.pm-te-header-btn')?.click()
    await obsidian.menu.get(t('taskEditor.openInTab'))?.()
    await settled()

    expect(openTask).toHaveBeenCalledWith({ filePath: `${TASKS}/journey.md` })
  })

  it('opens the note of a task renamed in the window under its new name', async () => {
    const editor = open('trip')
    type(editor.el, '.pm-te-title', 'Journey')
    editor.el.querySelector<HTMLElement>('.pm-te-header-btn')?.click()
    await obsidian.menu.get(t('taskEditor.openAsNote'))?.()
    await settled()

    expect(openAsMarkdown).toHaveBeenCalledWith(`${TASKS}/journey.md`)
  })
})
