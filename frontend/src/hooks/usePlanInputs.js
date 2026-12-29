/**
 * usePlanInputs — page answers that live on the laptop, not in one browser.
 *
 * Used by the Retirement form, the Trading Tax rates and the Loans what-ifs.
 * The server's copy (/api/settings/plan-inputs) is the real one; localStorage
 * is what the page starts from, and what it runs on when the server can't be
 * reached or refuses the save (read-only device, demo).
 *
 *   on mount   the server's answers replace the browser's. If the server has
 *              none, answers already in this browser are sent up, which is how
 *              answers from before this hook existed get there.
 *   on edit    saved in the browser at once and on the server after a pause.
 *   no server  the edit is marked unsaved, wins over the server's copy on the
 *              next visit, and is sent then.
 *
 * The third value says how the last save went, for <PlanInputsNotice>: null
 * when there is nothing to say (including 403, a device that may not save),
 * { kind: 'refused', fields } when the server won't take a value (422, say an
 * age of 400), { kind: 'waiting' } when it couldn't be reached.
 *
 *   const [value, setValue, saveState] = usePlanInputs('tax_rates', {
 *     initial: () => ...,        // from localStorage, or the defaults
 *     persist: v => ...,         // to localStorage
 *     toServer: v => ...,        // optional: the page's shape → the API's
 *     fromServer: saved => ...,  // optional: and back
 *     isDefault: v => ...,       // true = nothing worth sending up
 *   })
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getPlanInputs, savePlanInputs } from '../api/client'
import { loadJSON, removeKey, saveJSON } from '../lib/storage'

export const SAVE_DELAY = 800
export const unsavedKey = (section) => `tuskledger.planInputs.unsaved.${section}`

// Only where the key itself doesn't read as the box's label.
const FIELD_NAMES = {
  current_age: 'your age', ordinary: 'ordinary rate', ltcg: 'long-term rate', state: 'state rate',
  extra: 'extra payment', exclude: 'loans left out', rate: 'loan rate', payment: 'loan payment',
  one_time_expenses: 'one-time events', pension_pct: '% of salary',
}
const ABBREVIATIONS = { ss: 'SS', ss2: 'spouse SS', hsa: 'HSA', ltc: 'LTC', cola: 'COLA', pct: '%' }

/**
 * The boxes a 422 is about, in words. `detail` is FastAPI's list of
 * { loc: ['current_age', ...] }; under a loan, the box is the part after its id.
 */
export function refusedFields(detail) {
  if (!Array.isArray(detail)) return []
  const names = detail.map(({ loc }) => {
    const parts = (Array.isArray(loc) ? loc : []).filter(p => p !== 'body')
    const key = parts[0] === 'overrides' ? parts[2] : parts[0]
    if (typeof key !== 'string') return null
    return FIELD_NAMES[key] || key.split('_').map(w => ABBREVIATIONS[w] || w).join(' ')
  })
  return [...new Set(names.filter(Boolean))]
}

export function usePlanInputs(section, options) {
  const opts = useRef(options)
  opts.current = options
  const [value, setValue] = useState(options.initial)
  const latest = useRef(value)
  const edited = useRef(false)
  const timer = useRef(null)
  const [saveState, setSaveState] = useState(null)

  const save = useCallback(async () => {
    timer.current = null
    const sent = latest.current
    const { toServer = v => v } = opts.current
    try {
      await savePlanInputs(section, toServer(sent))
      setSaveState(null)
    } catch (e) {
      if (e?.status === 422) setSaveState({ kind: 'refused', fields: refusedFields(e.detail) })
      else setSaveState(e?.status === 403 ? null : { kind: 'waiting' })
      // 403 = this device may not save. Its edits last as long as the page
      // does; the laptop's answers are back on the next visit.
      if (e?.status !== 403) return
    }
    if (latest.current === sent) removeKey(unsavedKey(section))
  }, [section])

  const edit = useCallback((next) => {
    const v = typeof next === 'function' ? next(latest.current) : next
    latest.current = v
    edited.current = true
    setValue(v)
    opts.current.persist(v)
    saveJSON(unsavedKey(section), true)
    clearTimeout(timer.current)
    timer.current = setTimeout(save, SAVE_DELAY)
  }, [section, save])

  useEffect(() => {
    let alive = true
    getPlanInputs().then(all => {
      if (!alive || edited.current) return   // an edit made meanwhile saves itself
      if (loadJSON(unsavedKey(section))) { save(); return }
      const saved = all?.[section]
      const { fromServer = v => v, isDefault, persist } = opts.current
      if (saved) {
        const v = fromServer(saved)
        latest.current = v
        setValue(v)
        persist(v)
      } else if (all && !all.demo && !isDefault(latest.current)) {
        save()
      }
    }).catch(() => {})
    return () => {
      alive = false
      if (timer.current) { clearTimeout(timer.current); save() }   // leaving the page
    }
  }, [section, save])

  return [value, edit, saveState]
}
