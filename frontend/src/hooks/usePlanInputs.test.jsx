import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, renderHook } from '@testing-library/react'

vi.mock('../api/client', () => ({ getPlanInputs: vi.fn(), savePlanInputs: vi.fn() }))
import { getPlanInputs, savePlanInputs } from '../api/client'
import { SAVE_DELAY, refusedFields, unsavedKey, usePlanInputs } from './usePlanInputs'
import PlanInputsNotice from '../components/PlanInputsNotice'
import {
  DEFAULTS, STORAGE_KEY, formFromServer, formToServer, isDefaultForm, loadForm,
} from '../components/retirement/shared'

const KEY = 'test.rates'
const options = {
  initial: () => JSON.parse(localStorage.getItem(KEY)) || { n: 1 },
  persist: v => localStorage.setItem(KEY, JSON.stringify(v)),
  isDefault: v => v.n === 1,
}
const stored = () => JSON.parse(localStorage.getItem(KEY))
const refuse = (status, ...locs) =>
  Object.assign(new Error('no'), { status, detail: locs.map(loc => ({ loc, msg: 'no' })) })
const notice = state => render(<PlanInputsNotice state={state} />).container.textContent
const mount = async () => {
  const hook = renderHook(() => usePlanInputs('tax_rates', options))
  await act(async () => {})
  return hook
}
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(SAVE_DELAY) })

beforeEach(() => {
  vi.useFakeTimers()
  getPlanInputs.mockReset().mockResolvedValue({ tax_rates: null })
  savePlanInputs.mockReset().mockResolvedValue({})
})
afterEach(() => vi.useRealTimers())

describe('usePlanInputs', () => {
  it("takes the server's answers over the browser's", async () => {
    options.persist({ n: 5 })
    getPlanInputs.mockResolvedValue({ tax_rates: { n: 9 } })
    const { result } = await mount()
    expect(result.current[0]).toEqual({ n: 9 })
    expect(stored()).toEqual({ n: 9 })
    await settle()
    expect(savePlanInputs).not.toHaveBeenCalled()
  })

  it("sends this browser's answers up once when the server has none", async () => {
    options.persist({ n: 5 })
    const { result } = await mount()
    expect(savePlanInputs.mock.calls).toEqual([['tax_rates', { n: 5 }]])
    expect(result.current[0]).toEqual({ n: 5 })
    getPlanInputs.mockResolvedValue({ tax_rates: { n: 5 } })
    await mount()
    expect(savePlanInputs).toHaveBeenCalledTimes(1)
  })

  it('does not send untouched defaults, or anything into the demo', async () => {
    await mount()
    options.persist({ n: 5 })
    getPlanInputs.mockResolvedValue({ tax_rates: null, demo: true })
    await mount()
    expect(savePlanInputs).not.toHaveBeenCalled()
  })

  it('saves an edit in the browser at once and on the server after a pause', async () => {
    const { result } = await mount()
    act(() => result.current[1]({ n: 2 }))
    act(() => result.current[1](v => ({ n: v.n + 1 })))
    expect(result.current[0]).toEqual({ n: 3 })
    expect(stored()).toEqual({ n: 3 })
    expect(savePlanInputs).not.toHaveBeenCalled()
    await settle()
    expect(savePlanInputs.mock.calls).toEqual([['tax_rates', { n: 3 }]])
    expect(localStorage.getItem(unsavedKey('tax_rates'))).toBeNull()
  })

  it('saves a pending edit when the page is left', async () => {
    const { result, unmount } = await mount()
    act(() => result.current[1]({ n: 2 }))
    unmount()
    expect(savePlanInputs).toHaveBeenCalledWith('tax_rates', { n: 2 })
  })

  it('keeps an edit made before the server answered', async () => {
    let answer
    getPlanInputs.mockReturnValue(new Promise(r => { answer = r }))
    const { result } = await mount()
    act(() => result.current[1]({ n: 2 }))
    await act(async () => answer({ tax_rates: { n: 9 } }))
    expect(result.current[0]).toEqual({ n: 2 })
  })

  it('keeps an edit the server could not take, and sends it next time', async () => {
    savePlanInputs.mockRejectedValue(new Error('offline'))
    const first = await mount()
    act(() => first.result.current[1]({ n: 2 }))
    await settle()
    expect(first.result.current[0]).toEqual({ n: 2 })
    first.unmount()

    savePlanInputs.mockReset().mockResolvedValue({})
    getPlanInputs.mockResolvedValue({ tax_rates: { n: 9 } })
    const { result } = await mount()
    expect(result.current[0]).toEqual({ n: 2 })
    expect(savePlanInputs.mock.calls).toEqual([['tax_rates', { n: 2 }]])
    expect(localStorage.getItem(unsavedKey('tax_rates'))).toBeNull()
  })

  it("keeps working on a read-only device, without replacing the laptop's answers later", async () => {
    savePlanInputs.mockRejectedValue(refuse(403))
    getPlanInputs.mockResolvedValue({ tax_rates: { n: 9 } })
    const { result, unmount } = await mount()
    act(() => result.current[1]({ n: 2 }))
    await settle()
    expect(result.current[0]).toEqual({ n: 2 })
    unmount()
    expect((await mount()).result.current[0]).toEqual({ n: 9 })
  })

  it('names the refused box, keeps the value, and stops once a save works', async () => {
    const { result } = await mount()
    const save = async n => { act(() => result.current[1]({ n })); await settle() }
    savePlanInputs.mockRejectedValue(refuse(422, ['ltcg']))
    await save(400)
    expect(result.current[0]).toEqual({ n: 400 })
    expect(stored()).toEqual({ n: 400 })
    const text = notice(result.current[2])
    expect(text).toContain('Out of range: long-term rate.')
    expect(text).toContain('kept in this browser but not saved to the laptop')
    savePlanInputs.mockResolvedValue({})
    await save(3)
    expect(result.current[2]).toBeNull()
  })

  it('says nothing on a read-only device, and only that it will retry when the server is away', async () => {
    const { result } = await mount()
    const fail = async e => {
      savePlanInputs.mockRejectedValue(e)
      act(() => result.current[1](v => ({ n: v.n + 1 })))
      await settle()
      return notice(result.current[2])
    }
    expect(await fail(refuse(403))).toBe('')
    expect(await fail(new Error('offline'))).toContain('Will retry')
  })

  it('reads the boxes out of the server\'s answer', () => {
    const at = (...loc) => ({ loc })
    expect(refusedFields([
      at('current_age'), at('ss_annual', 'constrained-float'), at('ss_annual', 'literal'),
      at('overrides', 'liab-1', 'payment'), at('one_time_expenses', 0, 'age'), at('body', 'ltcg'), at(),
    ])).toEqual(['your age', 'SS annual', 'loan payment', 'one-time events', 'long-term rate'])
    expect(refusedFields('too large')).toEqual([])
    expect(notice({ kind: 'refused', fields: [] })).toContain('A value is out of range.')
  })

  it('runs on the browser copy when the server is unreachable', async () => {
    options.persist({ n: 5 })
    getPlanInputs.mockRejectedValue(new Error('offline'))
    expect((await mount()).result.current[0]).toEqual({ n: 5 })
  })
})

describe('retirement form', () => {
  it('sends its own fields only, and comes back complete', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ current_age: 41, pension_annual: 30000, old_field: 1 }))
    const form = loadForm()
    const sent = formToServer(form)
    expect(sent.old_field).toBeUndefined()
    expect(sent).toMatchObject({ current_age: 41, pension_salary_basis: 30000, pension_pct: 100, spouse_age: '' })
    expect(formFromServer({ current_age: 41, ss_annual: null })).toEqual({ ...DEFAULTS, current_age: 41 })
  })

  it('knows an untouched form', () => {
    expect(isDefaultForm(loadForm())).toBe(true)
    expect(isDefaultForm({ ...DEFAULTS, extra_key: 1 })).toBe(true)
    expect(isDefaultForm({ ...DEFAULTS, current_age: 41 })).toBe(false)
    expect(isDefaultForm({ ...DEFAULTS, step_events: [{ age: 50 }] })).toBe(false)
  })
})
