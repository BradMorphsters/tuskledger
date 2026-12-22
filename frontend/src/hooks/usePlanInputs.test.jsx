import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

vi.mock('../api/client', () => ({ getPlanInputs: vi.fn(), savePlanInputs: vi.fn() }))
const toast = vi.fn()
vi.mock('../components/Toast', () => ({ useToast: () => ({ toast }) }))
import { getPlanInputs, savePlanInputs } from '../api/client'
import { SAVE_DELAY, unsavedKey, usePlanInputs } from './usePlanInputs'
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
const refuse = status => Object.assign(new Error('no'), { status })
const mount = async () => {
  const hook = renderHook(() => usePlanInputs('tax_rates', options))
  await act(async () => {})
  return hook
}
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(SAVE_DELAY) })

beforeEach(() => {
  vi.useFakeTimers()
  toast.mockReset()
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

  it('says so once when the server refuses a value, and again only after a save worked', async () => {
    const { result } = await mount()
    const save = async n => { act(() => result.current[1]({ n })); await settle() }
    savePlanInputs.mockRejectedValue(refuse(422))
    await save(400)
    await save(401)
    expect(toast).toHaveBeenCalledTimes(1)
    expect(toast.mock.calls[0][0].message).toContain('tax rates')
    savePlanInputs.mockResolvedValue({})
    await save(3)
    savePlanInputs.mockRejectedValue(refuse(422))
    await save(402)
    expect(toast).toHaveBeenCalledTimes(2)
  })

  it('stays quiet when the server is away or read-only', async () => {
    const { result } = await mount()
    for (const e of [new Error('offline'), refuse(403)]) {
      savePlanInputs.mockRejectedValue(e)
      act(() => result.current[1](v => ({ n: v.n + 1 })))
      await settle()
    }
    expect(toast).not.toHaveBeenCalled()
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
