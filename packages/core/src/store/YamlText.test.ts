import { describe, expect, it } from 'vitest'
import { appendYaml, parseFrontmatter } from './YamlParser'

function readBack(values: Record<string, unknown>): Record<string, unknown> {
  const lines = ['---']
  appendYaml(lines, values, 0)
  const parsed = parseFrontmatter([...lines, '---', '', 'Body'].join('\n'))
  if (parsed.kind !== 'frontmatter') throw new Error(`written YAML is ${parsed.kind}`)
  return parsed.frontmatter
}

const TEXTS = [
  'yes',
  'null',
  '~',
  '2026-03-29',
  '0123',
  '1e3',
  '- a',
  '# a',
  'a: b # c',
  '{a}',
  '[[Notes/A|b]]',
  '*a',
  '&a',
  '!a',
  '%a',
  '@a',
  '`a`',
  "it's",
  'say "hi"',
  'C:\\temp\\new',
  '$1 $&',
  '---',
  'one\n---\ntwo',
  'one\r\ntwo\n',
  'a\tb',
  ' a ',
  'Größe ✅',
  ''
]

describe('text YAML could take for something else', () => {
  it('comes back as it was, on its own, in lists and in lists of objects', () => {
    const values = {
      ...Object.fromEntries(TEXTS.map((text, n) => [`text${n}`, text])),
      list: TEXTS,
      entries: TEXTS.map((note, n) => ({ id: n, note })),
      nested: { deeper: { list: TEXTS } }
    }

    expect(readBack(values)).toEqual(values)
  })
})
