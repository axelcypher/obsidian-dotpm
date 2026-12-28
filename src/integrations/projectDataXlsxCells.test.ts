import { afterEach, describe, expect, it, vi } from 'vitest'
import { utils, write, type CellObject } from 'xlsx'
import { readProjectDataWorkbook, type ProjectDataSheetLabels } from './projectDataXlsx'

const labels: ProjectDataSheetLabels = { sheet: 'Project data', mailMerge: 'Mail merge', key: 'Key', value: 'Value' }

const GROUP: Record<string, CellObject> = { A1: { t: 's', v: 'Project' } }

/** Reads a sheet with these cells, saved the way Excel saves one. */
function readCells(cells: Record<string, CellObject>): Record<string, unknown> {
  const range = utils.decode_range('A1:A1')
  range.s.c = Math.min(...Object.keys(cells).map((at) => utils.decode_cell(at).c))
  range.e = { c: 3, r: Math.max(...Object.keys(cells).map((at) => utils.decode_cell(at).r)) }
  const book = utils.book_new()
  utils.book_append_sheet(book, { ...cells, '!ref': utils.encode_range(range) }, labels.sheet)
  return readProjectDataWorkbook(
    new Uint8Array(write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer),
    labels
  )
}

/** A day as Excel keeps it: the days since 1899-12-30, shown as a date. */
const day = (iso: string): CellObject => ({
  t: 'n',
  v: (Date.parse(iso) - Date.UTC(1899, 11, 30)) / 86_400_000,
  z: 'dd.mm.yyyy'
})

const key = (name: string): CellObject => ({ t: 's', v: name })

describe('cells typed into the project data sheet', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('reads text, numbers, ticks and results of formulas, and nothing for an empty cell', () => {
    const values = readCells({
      ...GROUP,
      C2: key('zip'),
      D2: { t: 's', v: ' 01234 ' },
      C3: key('ratio'),
      D3: { t: 'n', v: 0.4, z: '0%' },
      C4: key('listed'),
      D4: { t: 'b', v: false },
      C5: key('area'),
      D5: { t: 'n', v: 14, f: '7*2' },
      C6: key('note'),
      C7: { t: 'n', v: 12 },
      D7: { t: 's', v: 'a key typed as a number' }
    })

    expect(values).toEqual({
      zip: '01234',
      ratio: 0.4,
      listed: false,
      area: 14,
      note: null,
      12: 'a key typed as a number'
    })
  })

  it.each(['Europe/Berlin', 'UTC', 'America/New_York', 'Pacific/Auckland'])(
    'keeps the day of a date typed in Excel in %s',
    (zone) => {
      vi.stubEnv('TZ', zone)
      const days = ['1999-12-31', '2026-01-15', '2026-03-29', '2026-10-25', '2028-02-29']
      const cells = Object.fromEntries(
        days.flatMap((iso, n) => [
          [`C${n + 2}`, key(iso)],
          [`D${n + 2}`, day(iso)]
        ])
      )

      expect(Object.values(readCells({ ...GROUP, ...cells }))).toEqual(days)
    }
  )

  it.fails('BUG DP-20: a sheet without group headings is read one column too far to the right', () => {
    const values = readCells({ B1: key('Client'), C1: key('client'), D1: { t: 's', v: 'alice' } })

    expect(values).toEqual({ client: 'alice' })
  })
})
