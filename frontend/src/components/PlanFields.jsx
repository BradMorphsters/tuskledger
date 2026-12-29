/**
 * Small form pieces shared by the Tax Estimate and What If pages.
 *
 * NumberField keeps what was typed as text while the box has focus (so "1."
 * or "-" don't get eaten) and hands the page a number, or null for an empty
 * box. An empty box with a `placeholder` is how those pages say "the app's
 * own figure is used".
 */
import { useEffect, useState } from 'react'

const boxStyle = {
  padding: '6px 8px', fontSize: 13, borderRadius: 6, width: '100%', boxSizing: 'border-box',
  border: '1px solid var(--border)', background: 'var(--bg-input)', color: 'var(--text-primary)',
}

export function parseAmount(text) {
  const cleaned = String(text ?? '').replace(/[$,\s]/g, '')
  if (cleaned === '' || cleaned === '-' || cleaned === '.') return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

export function NumberField({
  value, onChange, placeholder, prefix = '$', suffix, allowNegative = false, ariaLabel, width, integer = false,
}) {
  const shown = value === null || value === undefined ? '' : String(value)
  const [text, setText] = useState(shown)
  const [focused, setFocused] = useState(false)
  useEffect(() => { if (!focused) setText(shown) }, [shown, focused])

  const handle = (e) => {
    let next = e.target.value
    if (!/^-?[\d,]*\.?\d*$/.test(next.replace(/[$\s]/g, ''))) return
    if (!allowNegative) next = next.replace(/-/g, '')
    if (integer) next = next.replace(/\..*$/, '')
    setText(next)
    onChange(parseAmount(next))
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, width: width || '100%' }}>
      {prefix && <span style={{ color: 'var(--text-muted)', fontSize: 13 }}>{prefix}</span>}
      <input
        type="text" inputMode={allowNegative ? 'text' : 'decimal'} aria-label={ariaLabel}
        value={text} placeholder={placeholder}
        onChange={handle} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        style={boxStyle}
      />
      {suffix && <span style={{ color: 'var(--text-muted)', fontSize: 13 }}>{suffix}</span>}
    </span>
  )
}

/** A label, an optional line of help, and the box it belongs to. */
export function Field({ label, help, children }) {
  return (
    <label style={{ display: 'block', minWidth: 0 }}>
      <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>{label}</div>
      {children}
      {help && <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>{help}</div>}
    </label>
  )
}

export function FieldGrid({ children, min = 180 }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: `repeat(auto-fill, minmax(${min}px, 1fr))`, gap: 12 }}>
      {children}
    </div>
  )
}

export function SectionCard({ title, subtitle, children, right }) {
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-header" style={{ alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
        <span className="card-title">{title}</span>
        {subtitle && <span style={{ fontSize: 12, color: 'var(--text-muted)', flex: 1 }}>{subtitle}</span>}
        {right}
      </div>
      {children}
    </div>
  )
}

const wholeDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
/** Whole dollars: these pages are estimates, and cents would claim otherwise. */
export function dollars(value) {
  const n = Math.round(Number(value) || 0)
  return wholeDollars.format(n === 0 ? 0 : n)
}

export const selectStyle = { ...boxStyle, width: 'auto' }
export const textBoxStyle = boxStyle
