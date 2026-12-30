/**
 * Automatic runs — whether the backend runs cycles by itself, what its readiness checks say
 * right now, and what the last few runs did. Read-only: a run only queues orders for Approve.
 */
import { useEffect, useState } from 'react'
import { CalendarClock, CheckCircle2, XCircle, AlertTriangle } from 'lucide-react'
import { getAgentTradingAutorun } from '../api/client'
import Pill from './Pill'

const OUTCOME = {
  queued: { tone: 'warning', label: 'order to approve' },
  nothing: { tone: 'success', label: 'nothing to do' },
  skipped: { tone: 'neutral', label: 'skipped' },
  error: { tone: 'danger', label: 'error' },
}
const TRIGGER = { scheduled: 'daily run', stop_hit: 'stop-loss hit', research_changed: 'research changed' }

function when(iso) {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

export default function AgentAutorun() {
  const [data, setData] = useState(null)
  useEffect(() => { getAgentTradingAutorun().then(setData).catch(() => setData(null)) }, [])
  if (!data) return null
  const last = (data.runs || [])[0]
  return (
    <div style={{
      border: '1px solid var(--border)', borderRadius: 12, padding: '12px 16px', marginBottom: 18,
      background: 'var(--bg-elevated, var(--bg-secondary))',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
        <CalendarClock size={18} style={{ color: 'var(--accent-blue, #3b82f6)' }} />
        <span style={{ fontWeight: 650, fontSize: 15 }}>Automatic runs</span>
        <Pill tone={data.enabled ? 'success' : 'neutral'}>{data.enabled ? 'On' : 'Off'}</Pill>
        <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
          {data.enabled
            ? `Each market day at ${data.daily_time_et} ET, and within ${data.watch_minutes} minutes of a stop-loss being hit or research changing. Orders still wait for your Approve.`
            : 'Set AGENT_TRADING_AUTORUN=true in backend/.env to turn on.'}
        </span>
      </div>
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 10 }}>
        {(data.checks || []).map((c) => {
          const Icon = c.ok ? CheckCircle2 : (c.blocking ? XCircle : AlertTriangle)
          const color = c.ok ? 'var(--accent-green,#10b981)' : (c.blocking ? 'var(--accent-red,#ef4444)' : 'var(--accent-orange,#f59e0b)')
          return (
            <span key={c.name} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
              <Icon size={14} style={{ color, flexShrink: 0 }} /> {c.detail}
            </span>
          )
        })}
      </div>
      {last && (
        <div style={{ marginTop: 10, fontSize: 12.5, color: 'var(--text-secondary)', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          Last run {when(last.ts)} ({TRIGGER[last.trigger] || last.trigger}):
          <Pill tone={(OUTCOME[last.outcome] || OUTCOME.skipped).tone} soft>{(OUTCOME[last.outcome] || { label: last.outcome }).label}</Pill>
          {last.outcome === 'queued' ? (last.tickers || []).join(', ') : last.reason}
        </div>
      )}
    </div>
  )
}
