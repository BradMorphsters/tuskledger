import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Plus, Trash2 } from 'lucide-react'
import {
  CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts'
import { getHouseholdPlan } from '../api/client'
import Stat from '../components/Stat'
import LoadError from '../components/LoadError'
import PlanInputsNotice from '../components/PlanInputsNotice'
import { SkeletonPage } from '../components/Skeleton'
import { dollars as fmt, Field, FieldGrid, NumberField, SectionCard, selectStyle, textBoxStyle } from '../components/PlanFields'
import { usePlanInputs } from '../hooks/usePlanInputs'
import { useLatestRequest } from '../hooks/useLatestRequest'
import { formatCompactCurrency } from '../lib/format'
import { loadJSON, saveJSON } from '../lib/storage'

/**
 * What If — one change, followed through everything it touches.
 *
 * Loans, Goals, Cash Flow and Retirement each project their own corner. This
 * page runs them on one month-by-month timeline (services/household_plan.py)
 * and shows two lines: the household as things stand, and with the change.
 * An extra loan payment moves the debt-free date but also the cash cushion
 * and every goal behind it; a big purchase does the reverse.
 *
 * All the math is the backend's. The levers and assumptions are saved on the
 * laptop (hooks/usePlanInputs, section "what_if").
 */
const STORAGE_KEY = 'tuskledger.whatIf.v1'
const REFRESH_DELAY = 350
const DEFAULT_LEVERS = {
  extra_debt_payment: 0, monthly_spending_change: 0, monthly_income_change: 0, monthly_investing: 0, one_time: [],
}
const DEFAULT_ASSUMPTIONS = {
  investment_return: 6, cash_yield: 2, income_growth: 3, inflation: 3, home_growth: 3,
  horizon_years: 10, cash_floor: 0, monthly_income: null, monthly_spending: null, monthly_contributions: null,
}
const SERIES = [['net_worth', 'Net worth'], ['cash', 'Cash'], ['investments', 'Investments'], ['debt', 'Loans']]
const HORIZONS = [5, 10, 15, 20, 30]

const withDefaults = (saved) => ({
  levers: { ...DEFAULT_LEVERS, ...(saved?.levers || {}) },
  assumptions: { ...DEFAULT_ASSUMPTIONS, ...(saved?.assumptions || {}) },
})

/** The page's state in the shape the API takes. */
export function cleanInputs({ levers, assumptions }) {
  const a = { ...assumptions }
  for (const key of ['monthly_income', 'monthly_spending', 'monthly_contributions']) {
    if (a[key] === null || a[key] === undefined || a[key] === '') delete a[key]
  }
  for (const key of Object.keys(DEFAULT_ASSUMPTIONS)) {
    if (a[key] === null && DEFAULT_ASSUMPTIONS[key] !== null) a[key] = DEFAULT_ASSUMPTIONS[key]
  }
  return {
    levers: {
      ...Object.fromEntries(Object.keys(DEFAULT_LEVERS).filter(k => k !== 'one_time').map(k => [k, levers[k] || 0])),
      one_time: (levers.one_time || [])
        .filter(e => e.amount)
        .map(e => ({ label: (e.label || '').slice(0, 60), amount: e.amount, month: Math.max(0, Math.round(e.month || 0)) })),
    },
    assumptions: a,
  }
}

export function monthName(ym) {
  if (!ym) return ''
  const [y, m] = ym.split('-').map(Number)
  return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
}

export function monthsText(n) {
  const months = Math.abs(n)
  if (months < 12) return `${months} month${months === 1 ? '' : 's'}`
  const years = Math.floor(months / 12)
  const rest = months % 12
  return `${years} year${years === 1 ? '' : 's'}${rest ? ` ${rest} month${rest === 1 ? '' : 's'}` : ''}`
}

const good = { color: 'var(--accent-green)' }
const bad = { color: 'var(--accent-red)' }

function Findings({ plan }) {
  const { baseline, scenario, diff, at_retirement: retire, assumptions } = plan
  const lines = []
  const sooner = diff.debt_free_months_sooner
  if (baseline.debts.length) {
    if (sooner === null) {
      if (scenario.debt_free_date && !baseline.debt_free_date) {
        lines.push(<>Your loans are paid off in <strong>{monthName(scenario.debt_free_date)}</strong>. As things stand at least one never shrinks.</>)
      }
    } else if (sooner !== 0) {
      lines.push(<>You are debt-free in <strong>{monthName(scenario.debt_free_date)}</strong>,{' '}
        <strong style={sooner > 0 ? good : bad}>{monthsText(sooner)} {sooner > 0 ? 'sooner' : 'later'}</strong>
        {' '}than {monthName(baseline.debt_free_date)}.</>)
    }
    if (Math.abs(diff.interest_saved) >= 1) {
      lines.push(<>You pay <strong style={diff.interest_saved > 0 ? good : bad}>
        {fmt(Math.abs(diff.interest_saved))} {diff.interest_saved > 0 ? 'less' : 'more'}</strong> interest over the life of the loans.</>)
    }
  }
  for (const g of diff.goals) {
    if (g.months_sooner === null) {
      if (g.baseline_date && !g.scenario_date) lines.push(<><strong>{g.name}</strong> is no longer reached, where it was due in {monthName(g.baseline_date)}.</>)
      if (!g.baseline_date && g.scenario_date) lines.push(<><strong>{g.name}</strong> is reached in {monthName(g.scenario_date)}, where it wasn't before.</>)
    } else if (g.months_sooner !== 0) {
      lines.push(<><strong>{g.name}</strong> is reached in {monthName(g.scenario_date)},{' '}
        <strong style={g.months_sooner > 0 ? good : bad}>{monthsText(g.months_sooner)} {g.months_sooner > 0 ? 'sooner' : 'later'}</strong>.</>)
    }
  }
  if (scenario.below_floor_date && !baseline.below_floor_date) {
    lines.push(<><strong style={bad}>Cash drops below your {fmt(assumptions.cash_floor)} cushion in {monthName(scenario.below_floor_date)}</strong>,
      reaching {fmt(scenario.cash_low.amount)} in {monthName(scenario.cash_low.date)}.</>)
  } else if (scenario.cash_low.amount < 0 && baseline.cash_low.amount >= 0) {
    lines.push(<><strong style={bad}>You run out of cash in {monthName(scenario.cash_low.date)}</strong>, {fmt(-scenario.cash_low.amount)} short at the lowest point.</>)
  } else if (Math.abs(diff.cash_low_change) >= 1) {
    lines.push(<>Your lowest cash balance is {fmt(scenario.cash_low.amount)} in {monthName(scenario.cash_low.date)},
      {' '}{fmt(Math.abs(diff.cash_low_change))} {diff.cash_low_change > 0 ? 'higher' : 'lower'} than otherwise.</>)
  }
  const change = diff.net_worth_change_at_end
  lines.push(<>In {assumptions.horizon_years} years your net worth is <strong>{fmt(scenario.end.net_worth)}</strong>
    {Math.abs(change) >= 1
      ? <>, <strong style={change > 0 ? good : bad}>{fmt(Math.abs(change))} {change > 0 ? 'higher' : 'lower'}</strong> than as things stand.</>
      : <>, the same as it would be anyway.</>}</>)
  if (retire && retire.scenario_investments !== null && retire.scenario_investments !== retire.baseline_investments) {
    const d = retire.scenario_investments - retire.baseline_investments
    lines.push(<>At {retire.age} your investments are {fmt(retire.scenario_investments)},{' '}
      <strong style={d > 0 ? good : bad}>{fmt(Math.abs(d))} {d > 0 ? 'more' : 'less'}</strong>. <Link to="/retirement">Retirement</Link> has the full picture.</>)
  }
  return (
    <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 8, fontSize: 14, lineHeight: 1.45 }}>
      {lines.map((line, i) => <li key={i}>{line}</li>)}
    </ul>
  )
}

export default function WhatIf() {
  const [inputs, setInputs, saveState] = usePlanInputs('what_if', {
    initial: () => withDefaults(loadJSON(STORAGE_KEY)),
    persist: v => saveJSON(STORAGE_KEY, v),
    toServer: cleanInputs,
    fromServer: withDefaults,
    isDefault: v => JSON.stringify(cleanInputs(v)) === JSON.stringify(cleanInputs(withDefaults())),
  })
  const { levers, assumptions } = inputs
  const setLever = (patch) => setInputs(prev => ({ ...prev, levers: { ...prev.levers, ...patch } }))
  const setAssumption = (patch) => setInputs(prev => ({ ...prev, assumptions: { ...prev.assumptions, ...patch } }))
  const setEvent = (index, patch) => setLever({
    one_time: levers.one_time.map((e, i) => (i === index ? { ...e, ...patch } : e)),
  })

  const [plan, setPlan] = useState(null)
  const [error, setError] = useState(false)
  const [reload, setReload] = useState(0)
  const [series, setSeries] = useState('net_worth')
  const runLatest = useLatestRequest()
  const sent = useMemo(() => JSON.stringify(cleanInputs(inputs)), [inputs])

  useEffect(() => runLatest(token => {
    const timer = setTimeout(() => {
      getHouseholdPlan(JSON.parse(sent))
        .then(p => { if (token.live) { setPlan(p); setError(false) } })
        .catch(() => { if (token.live) setError(true) })
    }, plan ? REFRESH_DELAY : 0)
    return () => clearTimeout(timer)
  // `plan` only picks the first delay; it must not re-run the request.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [runLatest, sent, reload])

  const chart = useMemo(() => {
    if (!plan) return []
    return plan.baseline.series.map((point, i) => ({
      date: point.date,
      baseline: point[series],
      scenario: plan.scenario ? plan.scenario.series[i][series] : undefined,
    }))
  }, [plan, series])

  if (!plan && !error) return <SkeletonPage stats={4} cards={3} rows={4} />
  if (!plan) return <LoadError what="the plan" onRetry={() => setReload(n => n + 1)} />

  const { start, baseline, scenario, flows } = plan
  const shown = scenario || baseline
  const changed = Boolean(scenario)
  const years = plan.assumptions.horizon_years
  const reset = () => setInputs(prev => ({ ...prev, levers: { ...DEFAULT_LEVERS, one_time: [] } }))
  const assume = (key, props = {}) => (
    <NumberField value={assumptions[key] ?? null} onChange={v => setAssumption({ [key]: v })} {...props} />
  )
  const pct = (key) => assume(key, { prefix: '', suffix: '%', allowNegative: key !== 'cash_yield' && key !== 'inflation' })
  const emptyBooks = !start.cash && !start.investments && !start.debts.length && !start.average_income

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">What If</h1>
          <p style={{ color: 'var(--text-muted)', fontSize: 13, margin: '4px 0 0' }}>
            Try a change and see what it does to your loans, goals, cash and net worth together.
          </p>
        </div>
      </div>

      {error && <div style={{ marginBottom: 16 }}><LoadError what="the plan" onRetry={() => setReload(n => n + 1)} /></div>}
      <PlanInputsNotice state={saveState} />

      <SectionCard title="Try a change" subtitle="Every amount is per month unless it says otherwise"
        right={changed ? <button className="btn btn-ghost btn-sm" onClick={reset}>Clear changes</button> : null}>
        <FieldGrid min={210}>
          <Field label="Pay extra toward loans" help="Goes to the highest-rate loan first">
            <NumberField value={levers.extra_debt_payment || null} placeholder="0"
              onChange={v => setLever({ extra_debt_payment: v ?? 0 })} />
          </Field>
          <Field label="Change in spending" help="Use a minus sign to spend less">
            <NumberField value={levers.monthly_spending_change || null} placeholder="0" allowNegative
              onChange={v => setLever({ monthly_spending_change: v ?? 0 })} />
          </Field>
          <Field label="Change in take-home pay" help="A raise, or a minus sign for a cut">
            <NumberField value={levers.monthly_income_change || null} placeholder="0" allowNegative
              onChange={v => setLever({ monthly_income_change: v ?? 0 })} />
          </Field>
          <Field label="Invest more" help="Moved from cash into investments">
            <NumberField value={levers.monthly_investing || null} placeholder="0"
              onChange={v => setLever({ monthly_investing: v ?? 0 })} />
          </Field>
        </FieldGrid>

        <div style={{ marginTop: 16 }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>One-time amounts</div>
          {levers.one_time.map((e, i) => {
            const purchase = (e.amount || 0) <= 0 && e.kind !== 'in'
            return (
              <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
                <select aria-label={`One-time amount ${i + 1} kind`} value={purchase ? 'out' : 'in'} style={selectStyle}
                  onChange={ev => setEvent(i, {
                    kind: ev.target.value, amount: Math.abs(e.amount || 0) * (ev.target.value === 'out' ? -1 : 1),
                  })}>
                  <option value="out">Purchase</option>
                  <option value="in">Money in</option>
                </select>
                <input type="text" aria-label={`One-time amount ${i + 1} name`} value={e.label || ''} maxLength={60}
                  placeholder={purchase ? 'New roof' : 'Bonus'} onChange={ev => setEvent(i, { label: ev.target.value })}
                  style={{ ...textBoxStyle, width: 160 }} />
                <NumberField ariaLabel={`One-time amount ${i + 1}`} width={130} placeholder="0"
                  value={Math.abs(e.amount || 0) || null}
                  onChange={v => setEvent(i, { amount: (v ?? 0) * (purchase ? -1 : 1) })} />
                <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>in</span>
                <NumberField ariaLabel={`One-time amount ${i + 1} months from now`} width={90} prefix="" suffix="months"
                  integer value={e.month ?? null} placeholder="0" onChange={v => setEvent(i, { month: v ?? 0 })} />
                <button className="btn btn-ghost btn-icon" aria-label={`Remove one-time amount ${i + 1}`}
                  onClick={() => setLever({ one_time: levers.one_time.filter((_, j) => j !== i) })}>
                  <Trash2 size={14} />
                </button>
              </div>
            )
          })}
          <button className="btn btn-secondary btn-sm" disabled={levers.one_time.length >= 20}
            onClick={() => setLever({ one_time: [...levers.one_time, { label: '', amount: 0, month: 6, kind: 'out' }] })}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Plus size={14} /> Add a purchase or windfall
          </button>
        </div>
      </SectionCard>

      {emptyBooks && (
        <div className="card" style={{ marginBottom: 16 }}>
          <strong>Nothing to plan from yet.</strong>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: '6px 0 0' }}>
            Connect an account on <Link to="/connect">Accounts</Link>, or type your monthly pay and spending under
            "Starting point" below.
          </p>
        </div>
      )}

      {changed && (
        <SectionCard title="What changes">
          <Findings plan={plan} />
        </SectionCard>
      )}

      <div className="stats-grid">
        <Stat label={`Net worth in ${years} years`} value={fmt(shown.end.net_worth)}
          sub={changed ? `${fmt(baseline.end.net_worth)} as things stand` : `${fmt(baseline.series[0].net_worth)} today`} />
        <Stat label="Debt-free"
          value={!start.debts.length ? 'No loans' : shown.debt_free_date ? monthName(shown.debt_free_date) : 'Not on this plan'}
          tone={shown.debt_free_date || !start.debts.length ? undefined : 'negative'}
          sub={start.debts.length ? `${fmt(shown.interest_paid)} interest still to pay` : undefined} />
        <Stat label="Lowest cash balance" value={fmt(shown.cash_low.amount)}
          tone={shown.cash_low.amount < 0 || shown.below_floor_date ? 'negative' : undefined}
          sub={shown.cash_low.month === 0 ? 'Today. It only grows from here.' : `In ${monthName(shown.cash_low.date)}`} />
        <Stat label="Left over each month" value={fmt(shown.monthly_surplus_now)}
          tone={shown.monthly_surplus_now < 0 ? 'negative' : 'positive'}
          sub="After spending, loan payments and anything above" />
      </div>

      <SectionCard title={`The next ${years} years`}
        right={(
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <div className="segmented" role="group" aria-label="What to chart">
              {SERIES.map(([key, label]) => (
                <button key={key} className={`segmented__option${series === key ? ' active' : ''}`} aria-pressed={series === key}
                  onClick={() => setSeries(key)}>{label}</button>
              ))}
            </div>
            <select aria-label="Years to show" value={assumptions.horizon_years} style={selectStyle}
              onChange={e => setAssumption({ horizon_years: Number(e.target.value) })}>
              {[...new Set([...HORIZONS, assumptions.horizon_years])].sort((a, b) => a - b)
                .map(y => <option key={y} value={y}>{y} years</option>)}
            </select>
          </div>
        )}>
        <ResponsiveContainer width="100%" height={320}>
          <LineChart data={chart} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="date" stroke="var(--text-muted)" fontSize={12} minTickGap={40}
              ticks={chart.filter(p => p.date.endsWith('-01')).map(p => p.date)} tickFormatter={d => d.slice(0, 4)} />
            <YAxis stroke="var(--text-muted)" fontSize={12} width={68} tickFormatter={formatCompactCurrency} />
            <Tooltip formatter={(val) => fmt(val)} labelFormatter={monthName}
              contentStyle={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 8 }} />
            {changed && <Legend />}
            {series === 'cash' && assumptions.cash_floor > 0 && (
              <ReferenceLine y={assumptions.cash_floor} stroke="var(--accent-orange)" strokeDasharray="4 4"
                label={{ value: 'Cushion', fill: 'var(--accent-orange)', fontSize: 11, position: 'insideTopLeft' }} />
            )}
            <Line type="monotone" dataKey="baseline" name="As things stand" dot={false} strokeWidth={2}
              stroke={changed ? 'var(--text-secondary)' : '#34d399'} strokeDasharray={changed ? '5 4' : undefined} />
            {changed && <Line type="monotone" dataKey="scenario" name="With the change" dot={false} strokeWidth={2} stroke="#34d399" />}
          </LineChart>
        </ResponsiveContainer>
      </SectionCard>

      {(start.debts.length > 0 || start.goals.length > 0) && (
        <SectionCard title="Loans and goals" subtitle="Goals fill in date order from the cash you build up from today">
          <div className="table-wrap">
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: 'left', color: 'var(--text-secondary)', fontSize: 12 }}>
                  <th style={{ padding: '0 8px 6px 0', fontWeight: 500 }} />
                  <th style={{ padding: '0 8px 6px 0', fontWeight: 500 }}>Today</th>
                  <th style={{ padding: '0 8px 6px 0', fontWeight: 500 }}>As things stand</th>
                  {changed && <th style={{ padding: '0 0 6px 0', fontWeight: 500 }}>With the change</th>}
                </tr>
              </thead>
              <tbody>
                {baseline.debts.map((d, i) => {
                  const s = scenario?.debts[i]
                  return (
                    <tr key={d.id} style={{ borderTop: '1px solid var(--border)' }}>
                      <td style={{ padding: '7px 8px 7px 0' }}>{d.name}</td>
                      <td className="tabular" style={{ padding: '7px 8px 7px 0' }}>{fmt(start.debts[i].balance)} owed</td>
                      <td style={{ padding: '7px 8px 7px 0' }}>
                        {d.paid_off_date ? `Paid off ${monthName(d.paid_off_date)}` : 'Payment only covers interest'}
                      </td>
                      {changed && (
                        <td style={{ padding: '7px 0', ...(s.paid_off_month !== null && d.paid_off_month !== null && s.paid_off_month < d.paid_off_month ? good : {}) }}>
                          {s.paid_off_date ? `Paid off ${monthName(s.paid_off_date)}` : 'Payment only covers interest'}
                        </td>
                      )}
                    </tr>
                  )
                })}
                {baseline.goals.map((g, i) => {
                  const s = scenario?.goals[i]
                  const from = start.goals.find(x => x.id === g.id)
                  const text = (x) => (x.reached_date
                    ? `${x.reached_month === 0 ? 'Already there' : `Reached ${monthName(x.reached_date)}`}${x.on_time === false ? ' (late)' : ''}`
                    : 'Not reached')
                  return (
                    <tr key={`goal-${g.id}`} style={{ borderTop: '1px solid var(--border)' }}>
                      <td style={{ padding: '7px 8px 7px 0' }}>
                        {g.name}{g.target_date ? <span style={{ color: 'var(--text-muted)' }}> · due {monthName(g.target_date.slice(0, 7))}</span> : null}
                      </td>
                      <td className="tabular" style={{ padding: '7px 8px 7px 0' }}>{from ? `${fmt(from.remaining)} to go` : ''}</td>
                      <td style={{ padding: '7px 8px 7px 0', ...(g.on_time === false ? bad : {}) }}>{text(g)}</td>
                      {changed && <td style={{ padding: '7px 0', ...(s.on_time === false ? bad : {}) }}>{text(s)}</td>}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </SectionCard>
      )}

      <SectionCard title="Starting point" subtitle="Grey figures come from your accounts. Type over one to replace it.">
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '0 0 12px' }}>
          Today: {fmt(start.cash)} cash, {fmt(start.investments)} invested, {fmt(start.other_assets)} in other assets,
          {' '}{fmt(start.debts.reduce((sum, d) => sum + d.balance, 0))} in loans
          {start.other_debts > 0 ? <> and {fmt(start.other_debts)} in cards and other debts, which stay as they are</> : null}.
        </p>
        <FieldGrid min={210}>
          <Field label="Take-home pay per month"
            help={start.average_days
              ? `Average of the last ${Math.round(start.average_days / 30.4)} months${
                start.one_off_income?.length
                  ? `, leaving out ${start.one_off_income.length === 1 ? 'one unusually large deposit' : `${start.one_off_income.length} unusually large deposits`} (${fmt(start.one_off_income.reduce((s, d) => s + d.amount, 0))}). Type a figure to count ${start.one_off_income.length === 1 ? 'it' : 'them'}.`
                  : ''}`
              : 'No income seen yet'}>
            {assume('monthly_income', { placeholder: fmt(start.average_income) })}
          </Field>
          <Field label="Spending per month, besides loan payments"
            help={`${fmt(start.average_spending)} average, less ${fmt(start.loan_payments_in_spending)} of loan payments`}>
            {assume('monthly_spending', { placeholder: fmt(start.spending_besides_loans) })}
          </Field>
          <Field label="Retirement contributions per month" help={<>From payroll and employer. Starts from your <Link to="/retirement">Retirement</Link> answers.</>}>
            {assume('monthly_contributions', { placeholder: fmt(start.contributions) })}
          </Field>
          <Field label="Cash cushion to keep" help="Warns when cash would fall below it">
            {assume('cash_floor', { placeholder: '0' })}
          </Field>
          <Field label="Investment growth per year">{pct('investment_return')}</Field>
          <Field label="Interest on cash per year">{pct('cash_yield')}</Field>
          <Field label="Raises per year">{pct('income_growth')}</Field>
          <Field label="Price increases per year">{pct('inflation')}</Field>
          <Field label="Home and other assets, growth per year">{pct('home_growth')}</Field>
        </FieldGrid>
        {start.loans_without_terms.length > 0 && (
          <p style={{ fontSize: 12, color: 'var(--accent-orange)', margin: '12px 0 0' }}>
            {start.loans_without_terms.map(l => l.name).join(', ')} {start.loans_without_terms.length === 1 ? 'has' : 'have'} no
            rate or payment on file, so {start.loans_without_terms.length === 1 ? 'it stays' : 'they stay'} at today's balance.
            Add the terms on <Link to="/loans">Loans</Link>.
          </p>
        )}
        <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '12px 0 0', lineHeight: 1.5 }}>
          Using {fmt(flows.income)} in, {fmt(flows.spending)} out and {fmt(start.debts.reduce((sum, d) => sum + d.payment, 0))} of
          loan payments a month. Money left over stays in cash unless you invest it above. Taxes on investment growth aren't modeled,
          and growth is a steady rate, not a forecast.
        </p>
      </SectionCard>
    </div>
  )
}
