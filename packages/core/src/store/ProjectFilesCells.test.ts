import { describe, expect, it } from 'vitest'
import { parseFrontmatter } from './YamlParser'
import {
  appendParticipant,
  appendTimesheetEntry,
  parseParticipants,
  parseTimesheet,
  participantsTemplate,
  removeParticipant,
  timesheetTemplate,
  updateParticipant,
  withNoteBody,
  type Participant
} from './ProjectFiles'

const person = (name: string, patch: Partial<Participant> = {}): Participant => ({
  name,
  role: '',
  company: '',
  email: '',
  phone: '',
  ...patch
})

describe('table cells', () => {
  it('keeps pipes, backslashes and dollar signs in their cell through adding, changing and removing rows', () => {
    const people = [
      person('Alice | Bob', { company: 'A \\| B', phone: '+49 (0) 1' }),
      person('Carol "C" $1 $&', { role: 'C:\\temp\\', company: 'Carol & Co', phone: '112' }),
      person('Dörte', { company: '#1 & Söhne <GmbH>' })
    ]
    let note = `Intro | with a pipe\n\n${participantsTemplate()}\nText below\n`
    for (const entry of people) note = appendParticipant(note, entry)
    expect(parseParticipants(note)).toEqual(people)

    const changed = updateParticipant(note, 1, { role: 'a | b $1', company: undefined, phone: undefined }) ?? ''
    expect(parseParticipants(changed)[1]).toEqual({ ...people[1], role: 'a | b $1' })
    const removed = removeParticipant(changed, 1) ?? ''
    expect(parseParticipants(removed).map((entry) => entry.name)).toEqual(['Alice | Bob', 'Dörte'])
    expect(removed.startsWith('Intro | with a pipe\n\n')).toBe(true)
    expect(removed.endsWith('\n\nText below\n')).toBe(true)
  })

  it('puts text with line breaks into one row', () => {
    const entry = { date: '2026-12-31', hours: 1.25, person: 'Alice', activity: 'one\r\ntwo\n| three |' }

    const note = appendTimesheetEntry(timesheetTemplate(), entry, 'de-DE')

    expect(parseTimesheet(note)).toEqual([{ ...entry, activity: 'one two | three |' }])
  })

  it('keeps an underscore or asterisk inside a word', () => {
    const alice = person('Alice', { email: 'alice_muster@example.test', company: 'Plan_A3', role: '3*4' })

    expect(parseParticipants(appendParticipant(participantsTemplate(), alice))).toEqual([alice])
  })

  it.each([
    ['**Alice** and _Bob_', 'Alice and Bob'],
    ['***Alice***', 'Alice'],
    ['**_Alice_**', 'Alice'],
    ['_plan_a_', 'plan_a'],
    ['a__b__c', 'a__b__c'],
    ['2 * 3 * 4', '2 * 3 * 4'],
    ['3*4*5', '3*4*5'],
    ['`note`', 'note'],
    ['[**Alice**](https://example.test)', 'Alice']
  ])('reads %j as %j', (cell, text) => {
    const note = `| Name |\n| --- |\n| ${cell} |\n`

    expect(parseParticipants(note).map((entry) => entry.name)).toEqual([text])
  })

  it.each([
    ['Stundensatz | Stunden', '80 | 2'],
    ['Stundensatz | **Stunden** (netto)', '80 | 2'],
    ['Honorar | h', '80 | 2'],
    ['Stundenzahl | Honorar', '2 | 80']
  ])('finds the hours under %j', (header, cells) => {
    expect(parseTimesheet(`| ${header} |\n| --- | --- |\n| ${cells} |\n`).map((entry) => entry.hours)).toEqual([2])
  })

  it('does not take a column such as Honorar before the hours for the hours', () => {
    const note = '| Datum | Honorar | Stunden | Person |\n| --- | --- | --- | --- |\n| 2026-12-01 | 80 | 2 | Alice |\n'

    expect(parseTimesheet(note).map((entry) => entry.hours)).toEqual([2])
    const booked = appendTimesheetEntry(note, { date: '2026-12-02', hours: 3, person: 'Bob', activity: '' }, 'de-DE')
    expect(booked).toContain('| 2026-12-02 |  | 3 | Bob |')
  })
})

describe('minutes written into a meeting note', () => {
  it.each([
    '---\nplace: Office\n---\n',
    '--- \nplace: Office\n---  \nOld',
    '---\r\nplace: Office\r\n---\r\n\r\nOld minutes\r\n'
  ])('keep the properties of %j', (note) => {
    expect(parseFrontmatter(withNoteBody(note, 'New minutes'))).toMatchObject({
      kind: 'frontmatter',
      frontmatter: { place: 'Office' },
      body: 'New minutes'
    })
  })

  it('keep the properties of a note that ends right after them', () => {
    expect(parseFrontmatter(withNoteBody('---\nplace: Office\n---', 'New minutes'))).toMatchObject({
      kind: 'frontmatter',
      frontmatter: { place: 'Office' },
      body: 'New minutes'
    })
  })
})
