/**
 * Unit tests for the pure helpers in Loans.jsx.
 *
 * Importing the page module pulls in lucide-react and recharts, but we
 * only exercise the exported helper functions here — no rendering. The
 * point is to lock down the HELOC subtype detection contract (which
 * spans Plaid's inconsistent labels) and the icon routing.
 */
import { describe, expect, it } from 'vitest'
import { Home, Car, GraduationCap, CreditCard, Zap } from 'lucide-react'
import { balanceLabel, iconFor, isDefaultPlan, isHelocSubtype, loadPlan, planToServer } from './Loans'

describe('isHelocSubtype', () => {
  it('matches the bare "heloc" string', () => {
    expect(isHelocSubtype('heloc')).toBe(true)
  })

  it('matches case-insensitively', () => {
    expect(isHelocSubtype('HELOC')).toBe(true)
    expect(isHelocSubtype('Home Equity')).toBe(true)
  })

  it('matches Plaid\'s "home equity" subtype variant', () => {
    expect(isHelocSubtype('home equity')).toBe(true)
  })

  it('matches "home equity line of credit" long form', () => {
    expect(isHelocSubtype('home equity line of credit')).toBe(true)
  })

  it('matches generic "line of credit"', () => {
    // Conservative — any line-of-credit subtype gets HELOC treatment
    // since other LOCs are rare and the two-phase amortization model
    // is still the most useful framing.
    expect(isHelocSubtype('line of credit')).toBe(true)
  })

  it('does NOT match a regular mortgage', () => {
    expect(isHelocSubtype('mortgage')).toBe(false)
  })

  it('does NOT match auto / student / credit card', () => {
    expect(isHelocSubtype('auto')).toBe(false)
    expect(isHelocSubtype('student')).toBe(false)
    expect(isHelocSubtype('credit card')).toBe(false)
  })

  it('handles null/undefined/empty defensively', () => {
    expect(isHelocSubtype(null)).toBe(false)
    expect(isHelocSubtype(undefined)).toBe(false)
    expect(isHelocSubtype('')).toBe(false)
  })

  it('coerces non-string inputs without crashing', () => {
    expect(isHelocSubtype(42)).toBe(false)
  })
})

describe('iconFor', () => {
  it('routes mortgage → Home', () => {
    expect(iconFor('mortgage')).toBe(Home)
  })

  it('routes auto → Car', () => {
    expect(iconFor('auto')).toBe(Car)
  })

  it('routes student → GraduationCap', () => {
    expect(iconFor('student')).toBe(GraduationCap)
  })

  it('routes HELOC subtypes → Zap (the lightning bolt)', () => {
    expect(iconFor('heloc')).toBe(Zap)
    expect(iconFor('home equity')).toBe(Zap)
  })

  it('falls back to CreditCard for unknown subtypes', () => {
    expect(iconFor('personal')).toBe(CreditCard)
    expect(iconFor(undefined)).toBe(CreditCard)
    expect(iconFor('')).toBe(CreditCard)
  })

  it('does not match HELOC partial strings inside unrelated subtypes', () => {
    // Defensive: "auto loan" shouldn't route to HELOC even though it
    // contains the substring "loan". The HELOC matcher only triggers
    // on heloc / home equity / line of credit specifically.
    expect(iconFor('auto loan')).toBe(CreditCard)
  })
})

import { hasStoredTerms, piecePayoffMonths } from './Loans'

describe('hasStoredTerms', () => {
  it('is true only for manual loans with both rate and payment stored', () => {
    expect(hasStoredTerms({ source: 'liability', interest_rate: 0.05, monthly_payment: 200 })).toBe(true)
    expect(hasStoredTerms({ source: 'liability', interest_rate: null, monthly_payment: 200 })).toBe(false)
    expect(hasStoredTerms({ source: 'account', interest_rate: 0.06, monthly_payment: 900 })).toBe(false)
    expect(hasStoredTerms(undefined)).toBe(false)
  })
})

describe('piecePayoffMonths', () => {
  it('matches the fixed-payment payoff formula', () => {
    expect(piecePayoffMonths(1200, 0, 100)).toBe(12)
    expect(piecePayoffMonths(4000, 0.065, 60)).toBe(83)   // same as the backend formula
  })
  it('returns null when the payment never covers interest', () => {
    expect(piecePayoffMonths(10000, 0.12, 50)).toBeNull()
    expect(piecePayoffMonths(0, 0.05, 50)).toBeNull()
  })
})

describe('balanceLabel', () => {
  it('shows what is owed', () => {
    expect(balanceLabel({ balance: 900, credit_balance: 0 })).toBe('$900')
  })
  it('never shows an overpaid loan as money owed', () => {
    expect(balanceLabel({ balance: 0, credit_balance: 50 })).toBe('Paid off · $50 credit')
    expect(balanceLabel({ balance: 0 })).toBe('Paid off')
  })
})

describe('saved plan', () => {
  it('reads what earlier versions left in the browser', () => {
    localStorage.setItem('tuskledger.loanOverrides.v1', '{"liab-3":{"rate":0.05,"payment":200}}')
    localStorage.setItem('tuskledger.loanPlan.extra.v1', '150')
    localStorage.setItem('tuskledger.loanPlan.exclude.v1', '["acct-1"]')
    const plan = loadPlan()
    expect(plan).toEqual({ overrides: { 'liab-3': { rate: 0.05, payment: 200 } }, extra: 150, exclude: ['acct-1'] })
    expect(planToServer(plan)).toEqual(plan)
    expect(isDefaultPlan(plan)).toBe(false)
  })
  it('survives missing and damaged storage', () => {
    const empty = { overrides: {}, extra: 0, exclude: [] }
    expect(loadPlan()).toEqual(empty)
    localStorage.setItem('tuskledger.loanOverrides.v1', '{oops')
    localStorage.setItem('tuskledger.loanPlan.exclude.v1', '"x"')
    expect(loadPlan()).toEqual(empty)
    expect(isDefaultPlan(empty)).toBe(true)
  })
  it('sends only what the server accepts', () => {
    expect(planToServer({
      overrides: { 'liab-1': { rate: 0, payment: 200 }, 'liab-5': { rate: '', payment: 60000 }, 'liab-2': { rate: 0.4 }, 7: { rate: 0.05 }, 'acct-4': null },
      extra: 100, exclude: ['liab-1', 'junk'],
    })).toEqual({ overrides: { 'liab-1': { rate: 0, payment: 200 } }, extra: 100, exclude: ['liab-1'] })
  })
})
