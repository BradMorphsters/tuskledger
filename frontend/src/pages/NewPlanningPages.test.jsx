/**
 * Tax Estimate, What If and Monthly Review: each renders its backend's
 * answer, sends what was typed, and saves through usePlanInputs. The API is
 * mocked; all numbers are made up.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const api = vi.hoisted(() => ({
  getPlanInputs: vi.fn(), savePlanInputs: vi.fn(), getTaxEstimate: vi.fn(), getHouseholdPlan: vi.fn(),
  getMonthlyReview: vi.fn(), getCategories: vi.fn(), updateTransaction: vi.fn(),
}))
vi.mock('../api/client', () => api)
vi.mock('recharts', async () => {
  const actual = await vi.importActual('recharts')
  return { ...actual, ResponsiveContainer: ({ children }) => <div style={{ width: 600, height: 300 }}>{children}</div> }
})

import TaxEstimate, { cleanForm, defaultTaxYear } from './TaxEstimate'
import WhatIf, { cleanInputs, monthName, monthsText } from './WhatIf'
import MonthlyReview, { monthOptions, versus } from './MonthlyReview'

const inRouter = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>)

const TAX_RESULT = {
  year: 2026, filing: 'mfj', figures_year: 2026, wages: 150000, interest: 100, dividends: 0, qualified_dividends: 0,
  other_income: 0, business_profit: 0, capital_gain_in_income: 0, capital_loss_carryover_st: 0,
  capital_loss_carryover_lt: 0, total_income: 150100, half_se_tax_deduction: 0, student_loan_deduction: 0,
  adjustments: 0, agi: 150100, standard_deduction: 32200, itemizing: false, deduction: 32200, other_deductions: 0,
  qbi_deduction: 0, taxable_income: 117900, ordinary_taxable: 117900, preferential_income: 0,
  preferential_at_zero: 0, preferential_at_fifteen: 0, preferential_at_twenty: 0, ordinary_tax: 15362,
  preferential_tax: 0, income_tax: 15362, credits: 0, self_employment_tax: 0, niit: 0, additional_medicare_tax: 0,
  federal_tax: 15362, federal_withheld: 14000, estimated_payments: 0, federal_paid: 14000, federal_balance: 1362,
  state_rate: 0.0425, state_taxable: 150100, state_tax: 6379.25, state_paid: 7000, state_balance: -620.75,
  total_tax: 21741.25, total_balance: 741.25, bracket_rate: 0.22, effective_rate: 0.1023, notes: [],
  safe_harbor: { status: 'safe', reason: 'ninety_percent', required: 13825.8, paid: 14000, shortfall: 0, prior_year_known: false },
  marginal_rate_ordinary: 0.2625, marginal_rate_long_term: 0.1925, left_out: ['Alternative minimum tax'],
}
const taxAnswer = (over = {}) => ({
  year: 2026, as_of: '2026-12-29', year_complete: false, needs: [],
  inputs: { state_rate: 0.0425 }, sources: {}, detected: { st_net: -50, lt_net: 200, interest: 100 },
  result: TAX_RESULT, ...over,
})

const point = (month, net) => ({ month, date: `20${27 + Math.floor(month / 12)}-${String(month % 12 + 1).padStart(2, '0')}`, cash: net / 2, investments: net / 2, debt: 1000, net_worth: net })
const run = (shift = 0) => ({
  months: 24, series: Array.from({ length: 25 }, (_, m) => point(m, 100000 + m * 1000 + shift)),
  end: point(24, 124000 + shift), milestones: [], debt_free_month: 30 - shift / 1000, debt_free_date: shift ? '2029-01' : '2029-07',
  interest_paid: 5000 - shift, interest_paid_in_horizon: 4000, extra_paid: 0,
  debts: [{ id: 'acct-1', name: 'Car loan', paid_off_month: 30 - shift / 1000, within_horizon: false, paid_off_date: shift ? '2029-01' : '2029-07', interest_paid: 5000, never_shrinks: false }],
  goals: [{ id: 1, name: 'Cushion', target_date: '2027-06-01', reached_month: 5, reached_date: '2027-06', on_time: true }],
  cash_low: { amount: 50000, month: 0, date: '2027-01' }, below_floor_month: null, below_floor_date: null,
  monthly_surplus_now: 1200,
})
const planAnswer = (changed) => ({
  as_of: '2026-12-29',
  start: {
    cash: 50000, investments: 50000, other_assets: 0, other_debts: 0, credit_cards: 0,
    debts: [{ id: 'acct-1', name: 'Car loan', balance: 12000, rate: 0.06, payment: 400 }],
    loans_without_terms: [], goals: [{ id: 1, name: 'Cushion', remaining: 5000, target_date: '2027-06-01' }],
    average_income: 8000, average_spending: 6400, average_days: 365, loan_payments_in_spending: 400,
    spending_besides_loans: 6000, contributions: 500, retirement: { current_age: null, retirement_age: null },
  },
  flows: { income: 8000, spending: 6000, contributions: 500 },
  assumptions: { horizon_years: 2, cash_floor: 0, months: 24 }, levers: {}, at_retirement: null,
  baseline: run(0), scenario: changed ? run(6000) : null,
  diff: changed ? {
    debt_free_months_sooner: 6, interest_saved: 900, net_worth_change_at_end: 6000, cash_change_at_end: 0,
    investments_change_at_end: 0, cash_low_change: 0, milestones: [],
    goals: [{ id: 1, name: 'Cushion', baseline_date: '2027-06', scenario_date: '2027-09', months_sooner: -3 }],
  } : null,
})

const reviewAnswer = (month) => ({
  month, start: `${month}-01`, end: `${month}-28`, through: `${month}-28`, in_progress: false, transaction_count: 40,
  totals: { income: 6000, spending: 4000, net: 2000, savings_rate: 0.3333 },
  previous: { month: 'x', income: 6000, spending: 4500, net: 1500 }, average: { months: 6, income: 6000, spending: 3800 },
  movers: [{ category: 'Travel', amount: 900, usual: 200, change: 700 }],
  top_categories: [{ category: 'Groceries', amount: 800 }],
  biggest: [{ transaction_id: 9, date: `${month}-03`, merchant: 'Landlord', amount: 1500 }],
  net_worth: { start: 100000, end: 102000, change: 2000, as_of: `${month}-28` },
  budget: { carried_from: null, total_limit: 4200, total_spent: 4000, line_count: 8 },
  checks: {
    uncategorized: [{ id: 'uncat:5', transaction_id: 5, date: `${month}-04`, merchant: 'Mystery Shop', amount: 42 }],
    duplicates: [], new_merchants: [], price_changes: [], over_budget: [],
    large: [{ id: 'large:7', transaction_id: 7, date: `${month}-09`, merchant: 'Power Company', amount: 260, typical_amount: 100 }],
  },
  counts: { uncategorized: 1, duplicates: 0, large: 1, new_merchants: 0, price_changes: 0, over_budget: 0 },
  open_counts: {}, open_total: 2, dismissed: [], reviewed_at: null,
})

beforeEach(() => {
  localStorage.clear()
  Object.values(api).forEach(fn => fn.mockReset())
  api.getPlanInputs.mockResolvedValue({ demo: false })
  api.savePlanInputs.mockResolvedValue({})
  api.getCategories.mockResolvedValue([{ name: 'Groceries' }, { name: 'Shopping' }])
  api.updateTransaction.mockResolvedValue({})
})

describe('Tax Estimate', () => {
  it('shows what is owed and the lines behind it', async () => {
    api.getTaxEstimate.mockResolvedValue(taxAnswer())
    inRouter(<TaxEstimate />)
    expect((await screen.findAllByText('Federal: you owe')).length).toBe(2)
    expect(screen.getAllByText('$1,362').length).toBeGreaterThan(0)
    expect(screen.getAllByText('State: refund').length).toBe(2)
    expect(screen.getByText('Covered')).toBeInTheDocument()
    expect(screen.getByText('Taxable income')).toBeInTheDocument()
    expect(screen.getByText(/top bracket is 22%/)).toBeInTheDocument()
  })

  it('asks for wages before anything else when there is no income at all', async () => {
    api.getTaxEstimate.mockResolvedValue(taxAnswer({ needs: ['wages'], result: { ...TAX_RESULT, total_income: 0 } }))
    inRouter(<TaxEstimate />)
    expect(await screen.findByText(/Add your wages/)).toBeInTheDocument()
    expect(screen.queryByText('How it adds up')).not.toBeInTheDocument()
  })

  it('sends a new job with the next request and saves it for that year', async () => {
    api.getTaxEstimate.mockResolvedValue(taxAnswer())
    inRouter(<TaxEstimate />)
    fireEvent.click(await screen.findByRole('button', { name: /Add a job/ }))
    fireEvent.change(screen.getByLabelText('Job 1 wages'), { target: { value: '90,000' } })
    await waitFor(() => {
      const [, form] = api.getTaxEstimate.mock.calls.at(-1)
      expect(form.earners).toEqual([{ label: '', wages: 90000, federal_withheld: 0, state_withheld: 0 }])
    })
    await waitFor(() => expect(api.savePlanInputs).toHaveBeenCalled(), { timeout: 2000 })
    const [section, body] = api.savePlanInputs.mock.calls.at(-1)
    expect(section).toBe('tax_estimate')
    expect(body.years[String(defaultTaxYear())].earners[0].wages).toBe(90000)
  })

  it('tries a move without saving it', async () => {
    api.getTaxEstimate.mockImplementation(async (year, form, moves) => taxAnswer(moves?.sell_long_term_gain ? {
      result: { ...TAX_RESULT, what_if: {
        change_in_total_tax: 1925, change_in_federal_tax: 1500, change_in_state_tax: 425, total_balance: 2666.25,
        capital_loss_carryover_st: 0, capital_loss_carryover_lt: 0, notes: [],
        safe_harbor: { status: 'safe' },
      } },
    } : {}))
    inRouter(<TaxEstimate />)
    fireEvent.change(await screen.findByLabelText(/Sell at a long-term gain/), { target: { value: '10000' } })
    expect(await screen.findByText(/up \$1,925/)).toBeInTheDocument()
    expect(api.getTaxEstimate.mock.calls.at(-1)[2]).toEqual({ sell_long_term_gain: 10000 })
    expect(api.savePlanInputs).not.toHaveBeenCalled()
  })

  it('cleanForm drops empty boxes and keeps zeros', () => {
    expect(cleanForm({ filing: 'single', interest: null, children: 0, other_income: '', earners: [{ wages: 5 }] }))
      .toEqual({ filing: 'single', children: 0, earners: [{ label: '', wages: 5, federal_withheld: 0, state_withheld: 0 }] })
  })

  it('works on last year through April', () => {
    expect(defaultTaxYear(new Date(2027, 3, 30))).toBe(2026)
    expect(defaultTaxYear(new Date(2027, 4, 1))).toBe(2027)
  })
})

describe('What If', () => {
  it('shows the plan as things stand', async () => {
    api.getHouseholdPlan.mockResolvedValue(planAnswer(false))
    inRouter(<WhatIf />)
    expect(await screen.findByText('Net worth in 2 years')).toBeInTheDocument()
    expect(screen.getByText('$124,000')).toBeInTheDocument()
    expect(screen.getByText('Paid off Jul 2029')).toBeInTheDocument()
    expect(screen.queryByText('What changes')).not.toBeInTheDocument()
  })

  it('sends a lever and explains what moved', async () => {
    api.getHouseholdPlan.mockImplementation(async (inputs) => planAnswer(inputs.levers.extra_debt_payment > 0))
    inRouter(<WhatIf />)
    fireEvent.change(await screen.findByLabelText(/Pay extra toward loans/), { target: { value: '500' } })
    expect(await screen.findByText('What changes')).toBeInTheDocument()
    expect(screen.getByText(/6 months sooner/)).toBeInTheDocument()
    expect(screen.getByText(/3 months later/)).toBeInTheDocument()
    expect(api.getHouseholdPlan.mock.calls.at(-1)[0].levers.extra_debt_payment).toBe(500)
  })

  it('cleanInputs sends purchases as negative amounts and drops empty ones', () => {
    const sent = cleanInputs({
      levers: { extra_debt_payment: null, one_time: [{ label: 'Roof', amount: -9000, month: 3.4, kind: 'out' }, { amount: 0, month: 1 }] },
      assumptions: { horizon_years: 10, monthly_income: null, investment_return: null },
    })
    expect(sent.levers.one_time).toEqual([{ label: 'Roof', amount: -9000, month: 3 }])
    expect(sent.levers.extra_debt_payment).toBe(0)
    expect(sent.assumptions).toEqual({ horizon_years: 10, investment_return: 6 })
  })

  it('names months and spans', () => {
    expect(monthName('2029-07')).toBe('Jul 2029')
    expect(monthsText(1)).toBe('1 month')
    expect(monthsText(-30)).toBe('2 years 6 months')
    expect(monthsText(24)).toBe('2 years')
  })
})

describe('Monthly Review', () => {
  const lastMonth = monthOptions()[1].value

  it('lists what needs a look and the month summary', async () => {
    api.getMonthlyReview.mockImplementation(async (month) => reviewAnswer(month))
    inRouter(<MonthlyReview />)
    expect(await screen.findByText(/2 things to look at/)).toBeInTheDocument()
    expect(api.getMonthlyReview).toHaveBeenCalledWith(lastMonth)
    expect(screen.getByText('Mystery Shop')).toBeInTheDocument()
    expect(screen.getByText(/usually about \$100/)).toBeInTheDocument()
    expect(screen.getByText(/\$500 less than last month/)).toBeInTheDocument()
  })

  it('ticks an item off, saves it, and lets the month be signed off', async () => {
    api.getMonthlyReview.mockImplementation(async (month) => reviewAnswer(month))
    inRouter(<MonthlyReview />)
    fireEvent.click(await screen.findByRole('button', { name: 'Tick off Power Company' }))
    fireEvent.click(screen.getByRole('button', { name: 'Tick off Mystery Shop' }))
    expect(await screen.findByText(/Nothing left to look at/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Mark .* reviewed/ }))
    expect(await screen.findByText(/reviewed on/)).toBeInTheDocument()
    await waitFor(() => expect(api.savePlanInputs).toHaveBeenCalled(), { timeout: 2000 })
    const [section, body] = api.savePlanInputs.mock.calls.at(-1)
    expect(section).toBe('monthly_review')
    expect(body.dismissed[lastMonth]).toEqual(['large:7', 'uncat:5'])
    expect(body.reviewed[lastMonth]).toMatch(/^\d{4}-\d\d-\d\dT/)
  })

  it('files an uncategorized charge and reloads', async () => {
    api.getMonthlyReview.mockImplementation(async (month) => reviewAnswer(month))
    inRouter(<MonthlyReview />)
    fireEvent.change(await screen.findByLabelText('Category for Mystery Shop'), { target: { value: 'Groceries' } })
    await waitFor(() => expect(api.updateTransaction).toHaveBeenCalledWith(5, { custom_category: 'Groceries' }))
    await waitFor(() => expect(api.getMonthlyReview).toHaveBeenCalledTimes(2))
  })

  it('offers this month and the twelve before it', () => {
    const options = monthOptions(new Date(2027, 0, 15))
    expect(options).toHaveLength(13)
    expect(options[0]).toEqual({ value: '2027-01', label: 'January 2027 (so far)' })
    expect(options[1].value).toBe('2026-12')
  })

  it('versus says which way and whether that is good', () => {
    expect(versus(900, 1000, 'last month', true)).toEqual({ text: '$100 less than last month', better: true })
    expect(versus(1000, 1000.4, 'x', true).better).toBeNull()
    expect(versus(5, null, 'x', true)).toBeNull()
  })
})
