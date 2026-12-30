/**
 * Approve from your phone — which paired phones may answer the bot's orders.
 *
 * Pairing a phone lets it read. Approving spends money, so it is allowed one phone at a time, here:
 * "Allow" shows a QR code holding a key made for that phone, which its Trading tab scans.
 * The key goes from this screen to its camera and never over the network.
 */
import { useCallback, useEffect, useState } from 'react'
import { Smartphone } from 'lucide-react'
import { allowAgentTradingPhone, getAgentTradingPhones, setAgentTradingPhoneAlert, stopAgentTradingPhone } from '../api/client'
import Pill from './Pill'

const SMALL = { fontSize: 12.5, color: 'var(--text-secondary)' }
const BTN = {
  border: '1px solid var(--border)', borderRadius: 8, padding: '6px 12px', background: 'transparent',
  color: 'var(--text-primary)', fontSize: 13, fontWeight: 600, cursor: 'pointer',
}
const LOOK_EVERY_MS = 2000

export default function AgentPhones() {
  const [phones, setPhones] = useState(null)
  const [code, setCode] = useState(null)      // { id, before, qr_data_url, expires_at }
  const [err, setErr] = useState(null)
  const [alertOn, setAlertOn] = useState(false)
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)
  const load = useCallback(() => getAgentTradingPhones().then((d) => { setPhones(d.phones); setAlertOn(d.alert_on === true); return d.phones }), [])

  useEffect(() => { load().catch(() => setPhones(null)) }, [load])

  // While a code is up: has the phone scanned it, or has it run out?
  useEffect(() => {
    if (!code) return undefined
    const timer = setInterval(() => {
      if (Date.now() >= new Date(code.expires_at).getTime()) { setCode(null); return }
      load().then((list) => {
        const phone = list.find((p) => p.id === code.id)
        if (!phone || (phone.can_approve && phone.allowed_at !== code.before)) setCode(null)
      }).catch(() => {})
    }, LOOK_EVERY_MS)
    return () => clearInterval(timer)
  }, [code, load])

  if (!phones) return null

  const act = async (fn) => {
    setErr(null)
    try { await fn() } catch (e) { setErr(e.message || 'That did not work') }
  }
  const allow = (p) => act(async () => {
    const made = await allowAgentTradingPhone(p.id)
    setCode({ id: p.id, before: p.allowed_at, ...made })
  })
  const stop = (p) => act(async () => { setCode(null); await stopAgentTradingPhone(p.id); await load() })

  const alert = (action) => act(async () => {
    setSent(false); setSending(true)
    try {
      setAlertOn((await setAgentTradingPhoneAlert(action)).alert_on)
      setSent(action !== 'off')
    } finally { setSending(false) }
  })

  return (
    <div style={{
      border: '1px solid var(--border)', borderRadius: 12, padding: '12px 16px', marginBottom: 18,
      background: 'var(--bg-elevated, var(--bg-secondary))',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
        <Smartphone size={18} style={{ color: 'var(--accent-blue, #3b82f6)' }} />
        <span style={{ fontWeight: 650, fontSize: 15 }}>Approve from your phone</span>
        <span style={SMALL}>
          {phones.length
            ? 'A phone you allow can approve and reject orders. Approving asks for Face ID.'
            : 'No phone is paired yet. Pair one under Pair phone first.'}
        </span>
      </div>
      {phones.map((p) => (
        <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10, fontSize: 13.5, flexWrap: 'wrap' }}>
          <span>{p.label}</span>
          <Pill tone={p.can_approve ? 'success' : 'neutral'}>{p.can_approve ? 'Can approve' : 'View only'}</Pill>
          <span style={SMALL}>{p.last_seen_at ? `last seen ${new Date(p.last_seen_at).toLocaleString()}` : 'never seen'}</span>
          <button style={{ ...BTN, marginLeft: 'auto' }} onClick={() => allow(p)}>
            {p.can_approve ? 'Set up again' : 'Allow'}
          </button>
          {p.can_approve && <button style={BTN} onClick={() => stop(p)}>Stop</button>}
        </div>
      ))}
      {code && (
        <div style={{ display: 'flex', gap: 18, alignItems: 'center', flexWrap: 'wrap', marginTop: 14 }}>
          <img src={code.qr_data_url} alt="Approval code" style={{ width: 230, background: '#fff', padding: 8, borderRadius: 8, imageRendering: 'pixelated' }} />
          <div style={{ ...SMALL, flex: '1 1 220px', lineHeight: 1.6 }}>
            In the phone app, open the Trading tab and tap Scan code.
            <br />This code works once, until {new Date(code.expires_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.
            Don't share a picture of it.
            <br /><button style={{ ...BTN, marginTop: 8 }} onClick={() => setCode(null)}>Hide code</button>
          </div>
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)', fontSize: 13.5, flexWrap: 'wrap' }}>
        <span>Alert my iPhone when an order waits</span>
        <Pill tone={alertOn ? 'success' : 'neutral'}>{alertOn ? 'On' : 'Off'}</Pill>
        <span style={{ ...SMALL, flex: '1 1 260px' }}>
          {sending ? 'If macOS asks whether Reminders may be used, click Allow.'
            : sent ? 'Test sent. Your iPhone should alert in about a minute.'
              : 'Through a reminder in iCloud. It works with the app closed.'}
        </span>
        {alertOn && <button style={BTN} disabled={sending} onClick={() => alert('test')}>Send a test</button>}
        <button style={BTN} disabled={sending} onClick={() => alert(alertOn ? 'off' : 'on')}>
          {sending ? 'Sending…' : alertOn ? 'Turn off' : 'Turn on'}
        </button>
      </div>
      {err && <div style={{ marginTop: 10, fontSize: 13, color: 'var(--accent-red, #ef4444)' }}>{err}</div>}
    </div>
  )
}
