import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Check, CheckCircle2, RotateCcw } from 'lucide-react'
import { getCategories, getMonthlyReview, updateTransaction } from '../api/client'
import Stat from '../components/Stat'
import LoadError from '../components/LoadError'
import PlanInputsNotice from '../components/PlanInputsNotice'
import { SkeletonPage } from '../components/Skeleton'
import { dollars as fmt, SectionCard, selectStyle } from '../components/PlanFields'
import { usePlanInputs } from '../hooks/usePlanInputs'
import { useLatestRequest } from '../hooks/useLatestRequest'
import { formatCurrency, formatDate } from '../lib/format'
import { loadJSON, saveJSON } from '../lib/storage'

/**
 * Monthly Review — the month-end close on one page.
 *
 * Top: how the month went against last month and the half-year average.
 * Middle: everything worth a decision (uncategorized charges, likely
 * duplicates, unusually large charges, first-time merchants, bills that went
 * up, budget lines that ran over). Each item is fixed in place (pick a
 * category) or ticked off as fine. When the list is empty the month can be
 * signed off.
 *
 * Every figure and every item comes from GET /review/month
 * (services/monthly_review.py). Ticks and sign-offs are saved on the laptop
 * (hooks/usePlanInputs, section "monthly_review").
 */
const STORAGE_KEY = 'tuskledger.monthlyReview.v1'
const MONTHS_BACK = 12
const EMPTY = { reviewed: {}, dismissed: {} }

const CHECKS = [
  ['uncategorized', 'No category', 'The bank left these in the catch-all. Pick where each belongs.'],
  ['duplicates', 'Possible double charges', 'The same amount at the same place within a few days.'],
  ['large', 'Larger than usual', 'At least twice what this merchant normally costs.'],
  ['price_changes', 'Bills that went up', 'A regular charge that came in well above its usual amount.'],
  ['new_merchants', 'First-time merchants', "Places you hadn't paid before. Easy to miss a new subscription."],
  ['over_budget', 'Over budget', 'Budget lines that finished above their limit.'],
]

function monthKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

export function monthOptions(today = new Date(), count = MONTHS_BACK) {
  return Array.from({ length: count + 1 }, (_, i) => {
    const d = new Date(today.getFullYear(), today.getMonth() - i, 1)
    return {
      value: monthKey(d),
      label: d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) + (i === 0 ? ' (so far)' : ''),
    }
  })
}

function longMonth(key) {
  const [y, m] = key.split('-').map(Number)
  return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long' })
}

function shortDay(iso) {
  return new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

export function versus(now, before, label, lowerIsBetter) {
  if (before === null || before === undefined) return null
  const d = now - before
  if (Math.abs(d) < 1) return { text: `Same as ${label}`, better: null }
  return { text: `${fmt(Math.abs(d))} ${d > 0 ? 'more' : 'less'} than ${label}`, better: lowerIsBetter ? d < 0 : d > 0 }
}

function describe(kind, item) {
  switch (kind) {
    case 'duplicates':
      return <><strong>{item.merchant}</strong> charged {formatCurrency(item.amount)} on {shortDay(item.other_date)} and again on {shortDay(item.date)}</>
    case 'large':
      return <><strong>{item.merchant}</strong> was {formatCurrency(item.amount)} on {shortDay(item.date)}. It is usually about {fmt(item.typical_amount)}.</>
    case 'price_changes':
      return <><strong>{item.merchant}</strong> was {formatCurrency(item.latest_amount)}, up {Math.round(item.delta_pct)}% from the usual {formatCurrency(item.typical_amount)}</>
    case 'new_merchants':
      return <><strong>{item.merchant}</strong>, {formatCurrency(item.amount)}</>
    case 'over_budget':
      return <><strong>{item.category}</strong>: {fmt(item.spent)} of {fmt(item.limit)}, over by {fmt(item.over_by)}</>
    default:
      return <><strong>{item.merchant}</strong>, {formatCurrency(item.amount)} on {shortDay(item.date)}</>
  }
}

export default function MonthlyReview() {
  const options = useMemo(() => monthOptions(), [])
  const [month, setMonth] = useState(options[1].value)
  const [saved, setSaved, saveState] = usePlanInputs('monthly_review', {
    initial: () => ({ ...EMPTY, ...loadJSON(STORAGE_KEY) }),
    persist: v => saveJSON(STORAGE_KEY, v),
    fromServer: v => ({ ...EMPTY, ...v }),
    isDefault: v => !Object.keys(v.reviewed || {}).length && !Object.keys(v.dismissed || {}).length,
  })
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [categories, setCategories] = useState([])
  const [fixing, setFixing] = useState({})       // transaction id → 'saving' | 'failed'
  const [showTicked, setShowTicked] = useState(false)
  const runLatest = useLatestRequest()

  const load = useCallback((quiet = false) => {
    if (!quiet) setLoading(true)
    setError(false)
    return runLatest(token => getMonthlyReview(month)
      .then(d => { if (token.live) { setData(d); setLoading(false) } })
      .catch(() => { if (token.live) { setError(true); setLoading(false) } }))
  }, [runLatest, month])
  useEffect(() => load(), [load])
  useEffect(() => { getCategories().then(c => setCategories(c || [])).catch(() => {}) }, [])

  const ticked = useMemo(() => new Set(saved.dismissed?.[month] || []), [saved, month])
  const reviewedAt = saved.reviewed?.[month]
  const tick = (id, on = true) => setSaved(prev => {
    const now = new Set(prev.dismissed?.[month] || [])
    if (on) now.add(id); else now.delete(id)
    return { ...prev, dismissed: { ...(prev.dismissed || {}), [month]: [...now].slice(0, 500) } }
  })
  const signOff = (on) => setSaved(prev => {
    const reviewed = { ...(prev.reviewed || {}) }
    if (on) reviewed[month] = new Date().toISOString().slice(0, 19); else delete reviewed[month]
    return { ...prev, reviewed }
  })
  const categorize = async (item, category) => {
    if (!category) return
    setFixing(f => ({ ...f, [item.transaction_id]: 'saving' }))
    try {
      await updateTransaction(item.transaction_id, { custom_category: category })
      setFixing(f => ({ ...f, [item.transaction_id]: undefined }))
      load(true)
    } catch {
      setFixing(f => ({ ...f, [item.transaction_id]: 'failed' }))
    }
  }

  if (loading && !data) return <SkeletonPage stats={4} cards={2} rows={5} />

  const name = longMonth(month)
  const sections = data ? CHECKS.map(([key, title, help]) => {
    const items = data.checks[key] || []
    return { key, title, help, open: items.filter(i => !ticked.has(i.id)), done: items.filter(i => ticked.has(i.id)) }
  }) : []
  const openTotal = sections.reduce((n, s) => n + s.open.length, 0)
  const tickedTotal = sections.reduce((n, s) => n + s.done.length, 0)
  const t = data?.totals
  const spendVsLast = data && versus(t.spending, data.previous?.spending, 'last month', true)
  const spendVsAvg = data && versus(t.spending, data.average?.spending, 'your average', true)

  return (
    <div>
      <div className="page-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h1 className="page-title">Monthly Review</h1>
          <p style={{ color: 'var(--text-muted)', fontSize: 13, margin: '4px 0 0' }}>
            Close out the month: check what looks off, then sign it off.
          </p>
        </div>
        <select aria-label="Month" value={month} style={selectStyle}
          onChange={e => { setMonth(e.target.value); setShowTicked(false) }}>
          {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </div>

      {error && <div style={{ marginBottom: 16 }}><LoadError what="the review" onRetry={() => load()} /></div>}
      <PlanInputsNotice state={saveState} />

      {data && data.month === month && (
        <>
          <div className="card" style={{
            marginBottom: 16, display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap',
            borderColor: reviewedAt ? 'var(--accent-green-border)' : openTotal ? 'var(--accent-orange-border)' : 'var(--border)',
          }}>
            <div style={{ flex: 1, minWidth: 220 }}>
              {reviewedAt ? (
                <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 8, color: 'var(--accent-green)' }}>
                  <CheckCircle2 size={18} /> {name} reviewed on {formatDate(reviewedAt.slice(0, 10))}
                </strong>
              ) : data.transaction_count === 0 ? (
                <strong>No transactions in {name}.</strong>
              ) : openTotal ? (
                <strong>{openTotal} thing{openTotal === 1 ? '' : 's'} to look at in {name}</strong>
              ) : (
                <strong>Nothing left to look at in {name}.</strong>
              )}
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                {data.in_progress
                  ? `The month isn't over. This covers it through ${formatDate(data.through)}.`
                  : `${data.transaction_count} transactions, not counting transfers.`}
                {reviewedAt && openTotal > 0 ? ` ${openTotal} item${openTotal === 1 ? ' has' : 's have'} appeared since.` : ''}
              </div>
            </div>
            {reviewedAt ? (
              <button className="btn btn-ghost btn-sm" onClick={() => signOff(false)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <RotateCcw size={13} /> Reopen
              </button>
            ) : !data.in_progress && data.transaction_count > 0 && (
              <button className={`btn ${openTotal ? 'btn-secondary' : 'btn-primary'}`} onClick={() => signOff(true)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Check size={14} /> {openTotal ? 'Mark reviewed anyway' : `Mark ${name} reviewed`}
              </button>
            )}
          </div>

          <div className="stats-grid">
            <Stat label="Income" value={fmt(t.income)}
              sub={data.average ? `${fmt(data.average.income)} is your ${data.average.months}-month average` : undefined} />
            <Stat label="Spending" value={fmt(t.spending)}
              tone={spendVsAvg && spendVsAvg.better !== null ? (spendVsAvg.better ? 'positive' : 'negative') : undefined}
              sub={[spendVsLast, spendVsAvg].filter(Boolean).map(v => v.text).join('. ') || undefined} />
            <Stat label={t.net >= 0 ? 'Left over' : 'Overspent'} value={fmt(Math.abs(t.net))}
              tone={t.net >= 0 ? 'positive' : 'negative'}
              sub={t.savings_rate !== null ? `${Math.round(t.savings_rate * 100)}% of income` : undefined} />
            {data.net_worth ? (
              <Stat label="Net worth" value={`${data.net_worth.change >= 0 ? '+' : '−'}${fmt(Math.abs(data.net_worth.change))}`}
                tone={data.net_worth.change >= 0 ? 'positive' : 'negative'}
                sub={`${fmt(data.net_worth.end)} on ${formatDate(data.net_worth.as_of)}`} />
            ) : (
              <Stat label="Net worth" value="—" tone="neutral" sub="No snapshots around this month" />
            )}
          </div>

          <SectionCard title="Needs a look"
            subtitle={openTotal ? 'Fix it here, or tick it off if it is fine' : undefined}
            right={tickedTotal > 0 ? (
              <button className="btn btn-ghost btn-sm" onClick={() => setShowTicked(s => !s)}>
                {showTicked ? 'Hide' : 'Show'} {tickedTotal} ticked off
              </button>
            ) : null}>
            {openTotal === 0 && !(showTicked && tickedTotal) && (
              <p style={{ margin: '0 0 12px', color: 'var(--text-secondary)', fontSize: 14 }}>
                {data.transaction_count === 0 ? 'Nothing here yet.' : 'All clear. Nothing unusual turned up.'}
              </p>
            )}
            {sections.map(({ key, title, help, open, done }) => {
              const rows = showTicked ? [...open, ...done] : open
              if (!rows.length) return null
              return (
                <div key={key} style={{ marginBottom: 18 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
                    <strong style={{ fontSize: 14 }}>{title}</strong>
                    <span className="pill pill-neutral">{open.length}</span>
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{help}</span>
                  </div>
                  {rows.map(item => {
                    const isDone = ticked.has(item.id)
                    const state = fixing[item.transaction_id]
                    return (
                      <div key={item.id} style={{
                        display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '8px 0',
                        borderTop: '1px solid var(--border)', fontSize: 13, opacity: isDone ? 0.55 : 1,
                      }}>
                        <span style={{ flex: 1, minWidth: 220 }}>{describe(key, item)}</span>
                        {key === 'uncategorized' && !isDone && (
                          <select aria-label={`Category for ${item.merchant}`} value="" disabled={state === 'saving'}
                            onChange={e => categorize(item, e.target.value)} style={selectStyle}>
                            <option value="">{state === 'saving' ? 'Saving…' : state === 'failed' ? "Couldn't save. Try again" : 'Pick a category'}</option>
                            {categories.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}
                          </select>
                        )}
                        <button className="btn btn-ghost btn-sm" onClick={() => tick(item.id, !isDone)}
                          aria-label={`${isDone ? 'Put back' : 'Tick off'} ${item.merchant || item.category}`}>
                          {isDone ? 'Put back' : key === 'uncategorized' ? 'Leave as is' : 'Looks fine'}
                        </button>
                      </div>
                    )
                  })}
                  {data.counts[key] > (data.checks[key] || []).length && (
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', paddingTop: 6 }}>
                      Showing the largest {data.checks[key].length} of {data.counts[key]}.
                    </div>
                  )}
                </div>
              )
            })}
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              To edit or split a charge, find it on <Link to="/transactions">Transactions</Link>.
              {data.budget ? (
                <> Budget: {fmt(data.budget.total_spent)} of {fmt(data.budget.total_limit)} across {data.budget.line_count} lines
                  {data.budget.carried_from ? ', using the most recent budget before this month' : ''}. <Link to="/budgets">Budgets</Link></>
              ) : <> No budget is set for this month. <Link to="/budgets">Budgets</Link></>}
            </div>
          </SectionCard>

          {data.transaction_count > 0 && (
            <SectionCard title="How the month went">
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 28 }}>
                {data.movers.length > 0 && (
                  <div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>
                      Different from your usual month
                    </div>
                    {data.movers.map(m => (
                      <div key={m.category} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '5px 0', fontSize: 13 }}>
                        <span>{m.category}</span>
                        <span className="tabular" style={{ color: m.change > 0 ? 'var(--accent-red)' : 'var(--accent-green)' }}>
                          {fmt(m.amount)} ({m.change > 0 ? '+' : '−'}{fmt(Math.abs(m.change))})
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>Where it went</div>
                  {data.top_categories.map(c => (
                    <div key={c.category} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '5px 0', fontSize: 13 }}>
                      <span>{c.category}</span><span className="tabular">{fmt(c.amount)}</span>
                    </div>
                  ))}
                </div>
                <div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>Largest charges</div>
                  {data.biggest.map(b => (
                    <div key={b.transaction_id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '5px 0', fontSize: 13 }}>
                      <span>{b.merchant} <span style={{ color: 'var(--text-muted)' }}>· {shortDay(b.date)}</span></span>
                      <span className="tabular">{fmt(b.amount)}</span>
                    </div>
                  ))}
                </div>
              </div>
              <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '14px 0 0' }}>
                For week-by-week detail see the <Link to="/digest">Weekly Digest</Link>;
                for categories over time, <Link to="/spending">Spending &amp; Income</Link>.
              </p>
            </SectionCard>
          )}
        </>
      )}
    </div>
  )
}
