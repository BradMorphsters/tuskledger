import { describe, it, expect } from 'vitest'
import { balanceSigns, commonAccountChange, sumOwed } from './netWorthMath'

const accounts = [{ id: 1, type: 'depository' }, { id: 2, type: 'loan' }, { id: 3, type: 'credit' }]
const signs = balanceSigns(accounts, [{ id: 1, side: 'asset' }, { id: 2, side: 'liability' }])

describe('netWorthMath', () => {
  it('an overpaid balance lowers what is owed', () => {
    expect(sumOwed([{ current_balance: 300 }, { current_balance: -50 }, { current_balance: null }])).toBe(250)
    expect(sumOwed([{ current_value: -50 }], 'current_value')).toBe(-50)
  })

  it('knows which side each snapshot key is on', () => {
    expect(signs).toEqual({ 1: 1, 2: -1, 3: -1, 'manual:1': 1, 'manual:2': -1 })
  })

  it('paying a loan past zero is a gain', () => {
    const r = commonAccountChange({ 1: 1000, 2: -50 }, { 1: 1000, 2: 100 }, signs)
    expect(r).toEqual({ delta: 150, baselineTotal: 900, added: 0 })
  })

  it('leaves new and unknown accounts out of the change', () => {
    const r = commonAccountChange({ 1: 1100, 3: 400, 99: 7000 }, { 1: 1000, 99: 5000 }, signs)
    expect(r).toEqual({ delta: 100, baselineTotal: 1000, added: 1 })
  })

  it('has no answer without a shared account', () => {
    expect(commonAccountChange(null, { 1: 5 }, signs)).toBe(null)
    expect(commonAccountChange({ home: 5 }, { home: 4 }, signs)).toBe(null)
  })
})
