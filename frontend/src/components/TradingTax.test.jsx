/**
 * Tests for the TradingTax component's pure display helpers.
 *
 * The component itself is mostly a viewer over server-computed data
 * (the heavy math is unit-tested in test_trading_tax.py). The display
 * helpers — color routing for ST/LT and holding-period formatting —
 * are the only frontend-side logic worth pinning.
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  termColor,
  gainLossColor,
  formatHoldingPeriod,
  taxCoverageNote,
  washDisallowedNote,
  washLockedTile,
  WashAmount,
  agentAccountNote,
} from './TradingTax'

describe('termColor', () => {
  it('routes LT to green (the calmer accent)', () => {
    expect(termColor('LT')).toBe('var(--accent-green)')
  })

  it('routes ST to orange (the more-taxed term gets attention)', () => {
    expect(termColor('ST')).toBe('var(--accent-orange)')
  })

  it('treats unknown values as ST (conservative — assume the worse term)', () => {
    expect(termColor('???')).toBe('var(--accent-orange)')
    expect(termColor(undefined)).toBe('var(--accent-orange)')
  })
})

describe('gainLossColor', () => {
  it('routes positive amounts to green', () => {
    expect(gainLossColor(100)).toBe('var(--accent-green)')
  })

  it('routes negative amounts to red', () => {
    expect(gainLossColor(-100)).toBe('var(--accent-red)')
  })

  it('routes zero to muted (neither win nor loss)', () => {
    expect(gainLossColor(0)).toBe('var(--text-muted)')
  })
})

describe('taxCoverageNote', () => {
  it('says a retirement account is not taxed', () => {
    expect(taxCoverageNote({ tax_advantaged: true }).title).toMatch(/not taxed/i)
  })

  it('counts the accounts left out of the default view', () => {
    const note = n => taxCoverageNote({ excludes_tax_advantaged: true, excluded_account_count: n })
    expect(note(1).body).toMatch(/^1 retirement or HSA account is/)
    expect(note(3).body).toMatch(/^3 retirement or HSA accounts are/)
    expect(note(0)).toBeNull()
  })

  it('is silent for one taxable account or an older backend', () => {
    expect(taxCoverageNote({ tax_advantaged: false, excludes_tax_advantaged: false, excluded_account_count: 0 })).toBeNull()
    expect(taxCoverageNote({})).toBeNull()
  })
})

describe('formatHoldingPeriod', () => {
  it('renders sub-30-day periods in days', () => {
    expect(formatHoldingPeriod(5)).toBe('5d')
    expect(formatHoldingPeriod(29)).toBe('29d')
  })

  it('renders 1-12 month periods in months (30-day approx)', () => {
    expect(formatHoldingPeriod(30)).toBe('1mo')
    expect(formatHoldingPeriod(90)).toBe('3mo')
    expect(formatHoldingPeriod(364)).toBe('12mo')
  })

  it('renders >1yr periods as years (with months when nonzero)', () => {
    expect(formatHoldingPeriod(365)).toBe('1y')
    expect(formatHoldingPeriod(395)).toBe('1y 1mo')
    expect(formatHoldingPeriod(730)).toBe('2y')
    expect(formatHoldingPeriod(800)).toBe('2y 2mo')
  })

  it('returns 0d for zero days (defensive)', () => {
    expect(formatHoldingPeriod(0)).toBe('0d')
  })
})

describe('washDisallowedNote', () => {
  const data = (disallowed, locked) => ({
    by_symbol: [{ symbol: 'AAA', wash_disallowed: disallowed }],
    summary: { wash_sale_disallowed_locked: locked },
  })

  it('says whether any loss is still locked', () => {
    expect(washDisallowedNote(data(500, 0))).toMatch(/Nothing is still locked/)
    expect(washDisallowedNote(data(500, 120))).toMatch(/still locked: \$120\.00/)
  })

  it('is silent without wash sales', () => {
    expect(washDisallowedNote(data(0, 0))).toBeNull()
    expect(washDisallowedNote({})).toBeNull()
  })
})

describe('agentAccountNote', () => {
  const agent_account = { trade_count: 2, last_trade: '2025-03-04' }

  it('says how many trades are counted and through when', () => {
    expect(agentAccountNote({ agent_account })).toMatch(/2 trades .* Mar 4, 2025/)
  })

  it('is silent for one account, or with no agent trades', () => {
    expect(agentAccountNote({ agent_account, is_account_filtered: true })).toBeNull()
    expect(agentAccountNote({ agent_account: null })).toBeNull()
  })
})

describe('washLockedTile', () => {
  it('counts what is still locked from earlier years', () => {
    const t = washLockedTile({
      summary: { wash_sale_disallowed_locked: 0, wash_sale_disallowed_captured: 0 },
      wash_sale_carried_in: { amount: 40, symbols: ['AAA', 'BBB'] },
    })
    expect(t).toEqual({ value: 40, sub: '$40.00 from earlier years (AAA, BBB)', accent: 'orange' })
  })

  it('is orange only while something is locked', () => {
    const tile = (locked, captured) => washLockedTile({
      summary: { wash_sale_disallowed_locked: locked, wash_sale_disallowed_captured: captured },
    })
    expect(tile(10, 90)).toMatchObject({ value: 10, accent: 'orange' })
    expect(tile(10, 90).sub).toMatch(/\$90\.00 released/)
    expect(tile(0, 90)).toMatchObject({ value: 0, accent: 'green' })
    expect(tile(0, 0)).toMatchObject({ sub: 'no wash sales detected', accent: 'muted' })
  })
})

describe('WashAmount', () => {
  const html = props => renderToStaticMarkup(<WashAmount {...props} />)

  it('shows only the locked part in orange', () => {
    expect(html({ disallowed: 500, locked: 0 })).toBe('$500.00')
    expect(html({ disallowed: 500, locked: 20 })).toMatch(/^\$500\.00<div style="color:var\(--accent-orange\)[^>]*>\$20\.00 still locked/)
    expect(html({ disallowed: 500, locked: 500 })).toMatch(/^<span style="color:var\(--accent-orange\)">\$500\.00/)
    expect(html({ disallowed: 0 })).toBe('—')
  })
})
