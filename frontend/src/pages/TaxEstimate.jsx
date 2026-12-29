import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Plus, Trash2 } from 'lucide-react'
import { getTaxEstimate } from '../api/client'
import Stat from '../components/Stat'
import LoadError from '../components/LoadError'
import PlanInputsNotice from '../components/PlanInputsNotice'
import { SkeletonPage } from '../components/Skeleton'
import { dollars as fmt, Field, FieldGrid, NumberField, SectionCard, selectStyle, textBoxStyle } from '../components/PlanFields'
import { usePlanInputs } from '../hooks/usePlanInputs'
import { useLatestRequest } from '../hooks/useLatestRequest'
import { yearOptions } from '../lib/format'
import { loadJSON, saveJSON } from '../lib/storage'

/**
 * Tax Estimate — "what will we owe, or get back, in April?"
 *
 * The app already knows the year's realized gains (Trading Tax), business
 * profit (Business) and the interest and dividends it can see. This page asks
 * for the one thing a bank feed can't show, wages and withholding, and the
 * backend (services/tax_estimate.py) turns the lot into a simplified 1040.
 * The page does no tax math of its own.
 *
 * An empty box with a grey figure in it means "using the app's own number";
 * typing replaces it for this year only. Answers are saved on the laptop per
 * tax year (hooks/usePlanInputs, section "tax_estimate").
 */
const STORAGE_KEY = 'tuskledger.taxEstimate.v1'
const CARRYOVER_KEY = 'tuskledger.capitalLossCarryover.v1'
const REFRESH_DELAY = 350
const EMPTY_YEAR = { filing: 'mfj', earners: [] }
const FILINGS = [['mfj', 'Married filing jointly'], ['single', 'Single'], ['hoh', 'Head of household']]
const MOVES = [
  ['sell_long_term_gain', 'Sell at a long-term gain', 'Held over a year. Use a minus sign for a loss.', true],
  ['sell_short_term_gain', 'Sell at a short-term gain', 'Held a year or less. Use a minus sign for a loss.', true],
  ['pretax_contribution', 'Put more in a 401(k) or payroll HSA', 'Comes out of your wages before tax.', false],
  ['ira_or_hsa_deduction', 'Add to an IRA or HSA yourself', 'Paid from your bank account and deducted.', false],
  ['extra_income', 'Extra income', 'A bonus or side income not in your W-2 figures yet.', false],
  ['extra_payment', 'Make an estimated payment', 'Sent to the IRS before the deadline.', false],
]

export function defaultTaxYear(today = new Date()) {
  // Through April the return being worked on is last year's.
  return today.getMonth() <= 3 ? today.getFullYear() - 1 : today.getFullYear()
}

/** The year's answers in the shape the API takes: empty boxes dropped. */
export function cleanForm(form) {
  const out = { filing: form.filing || 'mfj' }
  for (const [key, value] of Object.entries(form)) {
    if (key === 'filing' || key === 'earners') continue
    if (value !== null && value !== undefined && value !== '') out[key] = value
  }
  out.earners = (form.earners || []).map(e => ({
    label: (e.label || '').slice(0, 60),
    wages: e.wages || 0,
    federal_withheld: e.federal_withheld || 0,
    state_withheld: e.state_withheld || 0,
  }))
  return out
}

function pctText(rate) {
  return `${+(rate * 100).toFixed(2)}%`
}

function owedText(balance) {
  if (Math.abs(balance) < 0.5) return { label: 'Even', value: fmt(0), tone: 'neutral' }
  return balance > 0
    ? { label: 'You owe', value: fmt(balance), tone: 'negative' }
    : { label: 'Refund', value: fmt(-balance), tone: 'positive' }
}

function Line({ label, value, strong, indent, muted, sign }) {
  const shown = value === null || value === undefined ? '' : `${sign && value > 0 ? sign : ''}${fmt(value)}`
  return (
    <tr style={{ borderTop: strong ? '1px solid var(--border)' : 'none' }}>
      <td style={{
        padding: '5px 0', paddingLeft: indent ? 16 : 0, fontSize: 13,
        fontWeight: strong ? 600 : 400, color: muted ? 'var(--text-muted)' : 'var(--text-primary)',
      }}>{label}</td>
      <td className="tabular" style={{
        padding: '5px 0', textAlign: 'right', fontSize: 13, fontWeight: strong ? 600 : 400,
        color: muted ? 'var(--text-muted)' : 'var(--text-primary)',
      }}>{shown}</td>
    </tr>
  )
}

function safeHarborText(sh) {
  if (!sh) return null
  if (sh.status === 'short') {
    return {
      tone: 'negative', value: `Short by ${fmt(sh.shortfall)}`,
      sub: sh.prior_year_known
        ? `You've paid ${fmt(sh.paid)} of the ${fmt(sh.required)} needed to avoid an underpayment penalty.`
        : `You've paid ${fmt(sh.paid)}; 90% of this year's tax is ${fmt(sh.required)}. Enter last year's tax below, which may lower the bar.`,
    }
  }
  const why = {
    under_floor: 'You owe less than $1,000 at filing.',
    ninety_percent: "You've paid at least 90% of this year's tax.",
    prior_year: "You've paid enough to cover last year's tax.",
  }[sh.reason]
  return { tone: 'positive', value: 'Covered', sub: why }
}

export default function TaxEstimate() {
  const [year, setYear] = useState(defaultTaxYear)
  const [all, setAll, saveState] = usePlanInputs('tax_estimate', {
    initial: () => ({ years: {}, ...loadJSON(STORAGE_KEY) }),
    persist: v => saveJSON(STORAGE_KEY, v),
    toServer: v => ({ years: Object.fromEntries(Object.entries(v.years || {}).map(([y, f]) => [y, cleanForm(f)])) }),
    fromServer: saved => ({ years: saved.years || {} }),
    isDefault: v => Object.keys(v.years || {}).length === 0,
  })
  const form = useMemo(() => ({ ...EMPTY_YEAR, ...(all.years?.[year] || {}) }), [all, year])
  const setForm = (patch) => setAll(prev => ({
    ...prev,
    years: { ...(prev.years || {}), [year]: { ...EMPTY_YEAR, ...(prev.years?.[year] || {}), ...patch } },
  }))
  const setEarner = (index, patch) => setForm({
    earners: form.earners.map((e, i) => (i === index ? { ...e, ...patch } : e)),
  })

  const [moves, setMoves] = useState({})
  const [data, setData] = useState(null)
  const [error, setError] = useState(false)
  const [reload, setReload] = useState(0)
  const runLatest = useLatestRequest()

  const sentForm = useMemo(() => JSON.stringify(cleanForm(form)), [form])
  const sentMoves = useMemo(
    () => JSON.stringify(Object.fromEntries(Object.entries(moves).filter(([, v]) => v))), [moves])
  useEffect(() => runLatest(token => {
    const timer = setTimeout(() => {
      getTaxEstimate(year, JSON.parse(sentForm), JSON.parse(sentMoves))
        .then(d => { if (token.live) { setData(d); setError(false) } })
        .catch(() => { if (token.live) setError(true) })
    }, data ? REFRESH_DELAY : 0)
    return () => clearTimeout(timer)
  // `data` only picks the first delay; it must not re-run the request.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [runLatest, year, sentForm, sentMoves, reload])

  const tracker = loadJSON(CARRYOVER_KEY) || {}
  const trackerHasLoss = (Number(tracker.short_term) || 0) + (Number(tracker.long_term) || 0) > 0
  const carryoverEmpty = form.carryover_st == null && form.carryover_lt == null

  if (!data && !error) return <SkeletonPage stats={4} cards={3} rows={4} />

  const r = data?.result
  const detected = data?.detected || {}
  const auto = (key) => (detected[key] !== undefined && detected[key] !== null ? fmt(detected[key]) : undefined)
  const federal = r && owedText(r.federal_balance)
  const state = r && owedText(r.state_balance)
  const total = r && owedText(r.total_balance)
  const harbor = r && safeHarborText(r.safe_harbor)
  const needsWages = data?.needs?.includes('wages')
  // Without wages the figure only means something if there is other income.
  const showEstimate = r && (!needsWages || r.total_income !== 0)
  const w = r?.what_if
  const num = (key, props = {}) => (
    <NumberField value={form[key] ?? null} onChange={v => setForm({ [key]: v })} {...props} />
  )

  return (
    <div>
      <div className="page-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h1 className="page-title">Tax Estimate</h1>
          <p style={{ color: 'var(--text-muted)', fontSize: 13, margin: '4px 0 0' }}>
            {data?.year_complete
              ? `What you'll owe or get back when you file for ${year}.`
              : `Where ${year} stands so far. It moves as the year's income comes in.`}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <select aria-label="Tax year" value={year} onChange={e => { setYear(Number(e.target.value)); setMoves({}) }} style={selectStyle}>
            {yearOptions(2, 1).map(y => <option key={y} value={y}>{y}</option>)}
          </select>
          <select aria-label="Filing status" value={form.filing} onChange={e => setForm({ filing: e.target.value })} style={selectStyle}>
            {FILINGS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        </div>
      </div>

      {error && <div style={{ marginBottom: 16 }}><LoadError what="the tax estimate" onRetry={() => setReload(n => n + 1)} /></div>}
      <PlanInputsNotice state={saveState} />

      {r && needsWages && (
        <div className="card" style={{ marginBottom: 16, borderColor: 'var(--accent-blue-border)' }}>
          <strong>Add your wages to see the whole picture.</strong>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: '6px 0 0' }}>
            Your bank only shows take-home pay, so the app can't see what you earned or what was withheld.
            Type them in below from each W-2, or from the last pay stub of the year.
            Everything else here is already filled in from your accounts.
          </p>
        </div>
      )}
      {r && showEstimate && (
        <div className="stats-grid">
          <Stat label={`Federal: ${federal.label.toLowerCase()}`} value={federal.value} tone={federal.tone}
            sub={`${fmt(r.federal_tax)} tax, ${fmt(r.federal_paid)} paid`} />
          <Stat label={`State: ${state.label.toLowerCase()}`} value={state.value} tone={state.tone}
            sub={`${fmt(r.state_tax)} tax at ${pctText(r.state_rate)}, ${fmt(r.state_paid)} paid`} />
          <Stat label={`Together: ${total.label.toLowerCase()}`} value={total.value} tone={total.tone}
            sub={`${pctText(r.effective_rate)} of income goes to federal tax`} />
          <Stat label="Underpayment penalty" value={harbor.value} tone={harbor.tone} sub={harbor.sub} />
        </div>
      )}

      {data?.needs?.includes('withholding') && (
        <div role="status" style={{
          padding: 10, marginBottom: 16, background: 'var(--accent-orange-bg)', fontSize: 13,
          border: '1px solid var(--accent-orange-border)', borderRadius: 6, color: 'var(--accent-orange)',
        }}>
          No federal withholding is entered, so the whole tax shows as owed. Add the amount withheld from each W-2.
        </div>
      )}

      <SectionCard title="Wages and withholding" subtitle="From each W-2, or the year-to-date figures on your last pay stub">
        {form.earners.length > 0 && (
          <div className="table-wrap">
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ textAlign: 'left', fontSize: 12, color: 'var(--text-secondary)' }}>
                  <th style={{ padding: '0 8px 6px 0', fontWeight: 500 }}>Job</th>
                  <th style={{ padding: '0 8px 6px 0', fontWeight: 500 }}>Wages (box 1)</th>
                  <th style={{ padding: '0 8px 6px 0', fontWeight: 500 }}>Federal withheld (box 2)</th>
                  <th style={{ padding: '0 8px 6px 0', fontWeight: 500 }}>State withheld (box 17)</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {form.earners.map((e, i) => (
                  <tr key={i}>
                    <td style={{ padding: '0 8px 8px 0', minWidth: 120 }}>
                      <input type="text" aria-label={`Job ${i + 1} name`} value={e.label || ''} maxLength={60}
                        placeholder={i === 0 ? 'You' : 'Spouse'}
                        onChange={ev => setEarner(i, { label: ev.target.value })} style={textBoxStyle} />
                    </td>
                    {['wages', 'federal_withheld', 'state_withheld'].map(key => (
                      <td key={key} style={{ padding: '0 8px 8px 0', minWidth: 130 }}>
                        <NumberField ariaLabel={`Job ${i + 1} ${key.replace('_', ' ')}`} value={e[key] || null}
                          onChange={v => setEarner(i, { [key]: v ?? 0 })} placeholder="0" />
                      </td>
                    ))}
                    <td style={{ paddingBottom: 8 }}>
                      <button className="btn btn-ghost btn-icon" aria-label={`Remove job ${i + 1}`}
                        onClick={() => setForm({ earners: form.earners.filter((_, j) => j !== i) })}>
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <button className="btn btn-secondary btn-sm" disabled={form.earners.length >= 6}
          onClick={() => setForm({ earners: [...form.earners, { label: '', wages: 0, federal_withheld: 0, state_withheld: 0 }] })}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Plus size={14} /> Add a job
        </button>
      </SectionCard>

      <SectionCard title="Other income" subtitle="Grey figures come from your accounts. Type over one to replace it.">
        <FieldGrid>
          <Field label="Short-term gains" help={<>Net for the year, from <Link to="/trading-tax">Trading Tax</Link></>}>
            {num('st_net', { placeholder: auto('st_net'), allowNegative: true })}
          </Field>
          <Field label="Long-term gains" help="Net for the year, after wash sales">
            {num('lt_net', { placeholder: auto('lt_net'), allowNegative: true })}
          </Field>
          <Field label="Business profit" help={<>Income less expenses, from <Link to="/business">Business</Link></>}>
            {num('business_profit', { placeholder: auto('business_profit') ?? '0', allowNegative: true })}
          </Field>
          <Field label="Interest" help="Paid into your bank accounts">
            {num('interest', { placeholder: auto('interest') ?? '0' })}
          </Field>
          <Field label="Dividends" help="Paid in taxable investment accounts">
            {num('ordinary_dividends', { placeholder: auto('ordinary_dividends') ?? '0' })}
          </Field>
          <Field label="Of which qualified" help="Box 1b on a 1099-DIV. Taxed at the long-term rates.">
            {num('qualified_dividends', { placeholder: '0' })}
          </Field>
          <Field label="Other income" help="Anything else taxable">
            {num('other_income', { placeholder: '0', allowNegative: true })}
          </Field>
          <Field label="Short-term loss carried in" help="From last year's return">
            {num('carryover_st', { placeholder: '0' })}
          </Field>
          <Field label="Long-term loss carried in" help="From last year's return">
            {num('carryover_lt', { placeholder: '0' })}
          </Field>
        </FieldGrid>
        {trackerHasLoss && carryoverEmpty && (
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '10px 0 0' }}>
            The Investments page has a loss carryover of {fmt(Number(tracker.short_term) || 0)} short-term
            and {fmt(Number(tracker.long_term) || 0)} long-term{tracker.tax_year ? ` (${tracker.tax_year})` : ''}.{' '}
            <button className="btn btn-ghost btn-sm" onClick={() => setForm({
              carryover_st: Number(tracker.short_term) || 0, carryover_lt: Number(tracker.long_term) || 0,
            })}>Use it</button>
          </p>
        )}
      </SectionCard>

      <SectionCard title="Deductions, credits and payments" subtitle="Leave a box empty if it doesn't apply">
        <FieldGrid>
          <Field label="HSA paid in yourself" help="Not through payroll, which is already out of your wages">
            {num('hsa_deduction', { placeholder: '0' })}
          </Field>
          <Field label="Deductible IRA contributions">{num('ira_deduction', { placeholder: '0' })}</Field>
          <Field label="Student loan interest paid" help="Up to $2,500, less at higher incomes">
            {num('student_loan_interest', { placeholder: '0' })}
          </Field>
          <Field label="Itemized deductions" help={r ? `Used only if over the ${fmt(r.standard_deduction)} standard deduction` : undefined}>
            {num('itemized_deductions', { placeholder: '0' })}
          </Field>
          <Field label="Other deductions" help="Overtime, tips, or others you qualify for">
            {num('other_deductions', { placeholder: '0' })}
          </Field>
          <Field label="Children under 17">
            {num('children', { placeholder: '0', prefix: '', integer: true })}
          </Field>
          <Field label="Other dependents">
            {num('other_dependents', { placeholder: '0', prefix: '', integer: true })}
          </Field>
          <Field label="Other credits" help="Child care, education, energy">
            {num('other_credits', { placeholder: '0' })}
          </Field>
          <Field label="Federal estimated payments made">{num('estimated_payments', { placeholder: '0' })}</Field>
          <Field label="State estimated payments made">{num('state_estimated_payments', { placeholder: '0' })}</Field>
          <Field label="State tax rate" help="One flat rate">
            {num('state_rate', { placeholder: data ? String(+(data.inputs.state_rate * 100).toFixed(2)) : '', prefix: '', suffix: '%' })}
          </Field>
          <Field label="State exemptions" help="Income your state doesn't tax, such as personal exemptions">
            {num('state_subtractions', { placeholder: '0' })}
          </Field>
          <Field label={`Total tax on your ${year - 1} return`} help="For the penalty check">
            {num('prior_year_tax', { placeholder: '0' })}
          </Field>
          <Field label={`Adjusted gross income in ${year - 1}`} help="Over $150,000 raises the bar to 110%">
            {num('prior_year_agi', { placeholder: '0' })}
          </Field>
        </FieldGrid>
      </SectionCard>

      {r && showEstimate && (
        <>
          <SectionCard title="What would a move change?"
            subtitle="Try something before you do it. Nothing here is saved."
            right={Object.values(moves).some(Boolean)
              ? <button className="btn btn-ghost btn-sm" onClick={() => setMoves({})}>Clear</button> : null}>
            <FieldGrid min={220}>
              {MOVES.map(([key, label, help, negative]) => (
                <Field key={key} label={label} help={help}>
                  <NumberField value={moves[key] ?? null} allowNegative={negative} placeholder="0"
                    onChange={v => setMoves(m => ({ ...m, [key]: v }))} />
                </Field>
              ))}
            </FieldGrid>
            {w ? (
              <div style={{ marginTop: 14, padding: 12, borderRadius: 8, background: 'var(--bg-elevated)', fontSize: 14 }}>
                {Math.abs(w.change_in_total_tax) >= 0.5 ? (
                  <>Your tax goes <strong style={{ color: w.change_in_total_tax > 0 ? 'var(--accent-red)' : 'var(--accent-green)' }}>
                    {w.change_in_total_tax > 0 ? 'up' : 'down'} {fmt(Math.abs(w.change_in_total_tax))}
                  </strong> ({fmt(Math.abs(w.change_in_federal_tax))} federal, {fmt(Math.abs(w.change_in_state_tax))} state). </>
                ) : <>Your tax doesn't change. </>}
                At filing you would {w.total_balance > 0 ? 'owe' : 'get back'} <strong>{fmt(Math.abs(w.total_balance))}</strong>
                {' '}instead of {total.label === 'Refund' ? 'getting back' : 'owing'} {total.value}.
                {(w.capital_loss_carryover_st + w.capital_loss_carryover_lt) > 0 && (
                  <> {fmt(w.capital_loss_carryover_st + w.capital_loss_carryover_lt)} of losses would carry to next year.</>
                )}
                {w.safe_harbor.status !== r.safe_harbor.status && (
                  <> The penalty check becomes <strong>{w.safe_harbor.status === 'safe' ? 'covered' : `short by ${fmt(w.safe_harbor.shortfall)}`}</strong>.</>
                )}
                {w.notes.map(n => <div key={n} style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>{n}</div>)}
              </div>
            ) : (
              <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '12px 0 0' }}>
                Right now another dollar of pay costs about {pctText(r.marginal_rate_ordinary)} in tax,
                and another dollar of long-term gain about {pctText(r.marginal_rate_long_term)}, state included.
              </p>
            )}
          </SectionCard>

          <SectionCard title="How it adds up" subtitle={`${year} figures, ${FILINGS.find(([v]) => v === r.filing)?.[1].toLowerCase()}`}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 32 }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <tbody>
                  <Line label="Wages" value={r.wages} />
                  {r.interest !== 0 && <Line label="Interest" value={r.interest} />}
                  {r.dividends !== 0 && <Line label="Dividends" value={r.dividends} />}
                  {r.business_profit !== 0 && <Line label="Business profit" value={r.business_profit} />}
                  {r.capital_gain_in_income !== 0 && <Line label={r.capital_gain_in_income < 0 ? 'Capital loss (up to $3,000)' : 'Capital gains'} value={r.capital_gain_in_income} />}
                  {r.other_income !== 0 && <Line label="Other income" value={r.other_income} />}
                  <Line label="Total income" value={r.total_income} strong />
                  {r.adjustments !== 0 && <Line label="Adjustments" value={-r.adjustments} />}
                  <Line label="Adjusted gross income" value={r.agi} strong />
                  <Line label={r.itemizing ? 'Itemized deductions' : 'Standard deduction'} value={-r.deduction} />
                  {r.other_deductions !== 0 && <Line label="Other deductions" value={-r.other_deductions} />}
                  {r.qbi_deduction !== 0 && <Line label="Business income deduction" value={-r.qbi_deduction} />}
                  <Line label="Taxable income" value={r.taxable_income} strong />
                </tbody>
              </table>
              <table style={{ width: '100%', borderCollapse: 'collapse', alignSelf: 'start' }}>
                <tbody>
                  <Line label={`Tax on ${fmt(r.ordinary_taxable)} at regular rates`} value={r.ordinary_tax} />
                  {r.preferential_income !== 0 && <Line label={`Tax on ${fmt(r.preferential_income)} of long-term gains and qualified dividends`} value={r.preferential_tax} />}
                  {r.credits !== 0 && <Line label="Credits" value={-r.credits} />}
                  {r.self_employment_tax !== 0 && <Line label="Self-employment tax" value={r.self_employment_tax} />}
                  {r.niit !== 0 && <Line label="Investment income tax (3.8%)" value={r.niit} />}
                  {r.additional_medicare_tax !== 0 && <Line label="Additional Medicare tax" value={r.additional_medicare_tax} />}
                  <Line label="Federal tax" value={r.federal_tax} strong />
                  <Line label="Withheld" value={-r.federal_withheld} />
                  {r.estimated_payments !== 0 && <Line label="Estimated payments" value={-r.estimated_payments} />}
                  <Line label={`Federal: ${federal.label.toLowerCase()}`} value={Math.abs(r.federal_balance)} strong />
                  <Line label={`State tax (${pctText(r.state_rate)} of ${fmt(r.state_taxable)})`} value={r.state_tax} />
                  <Line label="State paid" value={-r.state_paid} />
                  <Line label={`State: ${state.label.toLowerCase()}`} value={Math.abs(r.state_balance)} strong />
                </tbody>
              </table>
            </div>
            {(r.capital_loss_carryover_st + r.capital_loss_carryover_lt) > 0 && (
              <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '12px 0 0' }}>
                {fmt(r.capital_loss_carryover_st + r.capital_loss_carryover_lt)} of capital losses carry to {year + 1}
                {' '}({fmt(r.capital_loss_carryover_st)} short-term, {fmt(r.capital_loss_carryover_lt)} long-term).
              </p>
            )}
            {r.notes.map(n => (
              <p key={n} style={{ fontSize: 12, color: 'var(--accent-orange)', margin: '8px 0 0' }}>{n}</p>
            ))}
          </SectionCard>

          <p style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
            This is an estimate for planning, not a tax return. Your top bracket is {pctText(r.bracket_rate)}. It leaves out:{' '}
            {r.left_out.map(s => s.charAt(0).toLowerCase() + s.slice(1)).join('; ')}.
            For the forms themselves see <Link to="/tax-prep">Tax Prep</Link>.
          </p>
        </>
      )}
    </div>
  )
}
