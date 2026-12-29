/**
 * One line near a planning form when its answers didn't reach the laptop.
 * `state` is the third value of hooks/usePlanInputs.
 */
export default function PlanInputsNotice({ state }) {
  if (!state) return null
  if (state.kind === 'waiting') {
    return (
      <div role="status" style={{ fontSize: 11, color: 'var(--text-muted)', margin: '8px 0' }}>
        Kept in this browser. Will retry saving to the laptop.
      </div>
    )
  }
  const { fields } = state
  return (
    <div role="status" style={{
      padding: 10, margin: '8px 0', background: 'var(--accent-orange-bg)',
      border: '1px solid var(--accent-orange-border)',
      borderRadius: 6, fontSize: 12, color: 'var(--accent-orange)',
    }}>
      {fields.length ? `Out of range: ${fields.join(', ')}.` : 'A value is out of range.'}
      {' '}Your answers are kept in this browser but not saved to the laptop until you correct {fields.length > 1 ? 'them' : 'it'}.
    </div>
  )
}
