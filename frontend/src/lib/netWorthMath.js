/**
 * Net-worth arithmetic shared by the Dashboard and Net Worth pages.
 *
 * A loan or card balance is positive while money is owed. Below zero it was
 * overpaid, and the lender owes the difference back, so it reduces what is
 * owed. Never take the absolute value: that turns the credit into debt.
 */
export const isLiabilityAccount = (a) => a?.type === 'credit' || a?.type === 'loan'

export const sumOwed = (rows, field = 'current_balance') =>
  (rows || []).reduce((sum, r) => sum + (Number(r?.[field]) || 0), 0)

/**
 * Snapshot key -> +1 (asset) or -1 (liability). Snapshots store balances as
 * recorded, with money owed as a positive number.
 */
export function balanceSigns(accounts, manualAssets) {
  const signs = {}
  for (const a of accounts || []) signs[String(a.id)] = isLiabilityAccount(a) ? -1 : 1
  for (const m of manualAssets || []) signs[`manual:${m.id}`] = m.side === 'liability' ? -1 : 1
  return signs
}

/**
 * Change between two snapshots over the accounts present in both, so adding
 * an account doesn't look like growth. Null when they share no known account.
 */
export function commonAccountChange(latest, baseline, signs) {
  const known = (balances) => Object.keys(balances || {}).filter((id) => id in signs)
  const before = new Set(known(baseline))
  const now = known(latest)
  const shared = now.filter((id) => before.has(id))
  if (shared.length === 0) return null
  const total = (balances) =>
    shared.reduce((sum, id) => sum + signs[id] * (Number(balances[id]) || 0), 0)
  const baselineTotal = total(baseline)
  return {
    delta: total(latest) - baselineTotal,
    baselineTotal,
    added: now.length - shared.length,
  }
}
