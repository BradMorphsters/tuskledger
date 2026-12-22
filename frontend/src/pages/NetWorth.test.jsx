import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const day = (back) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() - back)
  return d.toISOString().slice(0, 10)
}

vi.mock('../api/client', async (importOriginal) => {
  const real = await importOriginal()
  const stub = Object.fromEntries(Object.keys(real).map((k) => [k, typeof real[k] === 'function' ? vi.fn(() => Promise.resolve([])) : real[k]]))
  return {
    ...stub,
    getAccounts: vi.fn(() => Promise.resolve([
      { id: 1, name: 'Checking', type: 'depository', current_balance: 1000, status: 'active' },
      { id: 2, name: 'Car Loan', type: 'loan', current_balance: -50, status: 'active' },
    ])),
    getNetWorthHistory: vi.fn(() => Promise.resolve([
      { date: day(8), net_worth: 900, total_assets: 1000, total_liabilities: 100, account_balances: { 1: 1000, 2: 100 } },
      { date: day(0), net_worth: 1050, total_assets: 1000, total_liabilities: -50, account_balances: { 1: 1000, 2: -50 } },
    ])),
    getDebtPayoff: vi.fn(() => Promise.resolve({ debts: [] })),
  }
})

describe('Net Worth with an overpaid loan', () => {
  it('adds the credit to net worth and says it is one', async () => {
    const { default: NetWorth } = await import('./NetWorth')
    const { container } = render(<MemoryRouter><NetWorth /></MemoryRouter>)
    expect(await screen.findByText('$50.00 credit')).toBeTruthy()
    const text = container.textContent
    expect(text).toContain('Net Worth$1,050.00')
    expect(text).toContain('Liabilities-$50.00')
    expect(text).toMatch(/7 days ago\+\$150/)
  })
})
