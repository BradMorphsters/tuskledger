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
 * An unreachable or read-only server is silent on purpose: the page keeps
 * working from its own values and the edit is sent later. A save the server
 * refuses (422, say an age of 400) will never go through by itself, so that
 * one says so, once, until a save works again.
 *
 *   const [value, setValue] = usePlanInputs('tax_rates', {
 *     initial: () => ...,        // from localStorage, or the defaults
 *     persist: v => ...,         // to localStorage
 *     toServer: v => ...,        // optional: the page's shape → the API's
 *     fromServer: saved => ...,  // optional: and back
 *     isDefault: v => ...,       // true = nothing worth sending up
 *   })
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getPlanInputs, savePlanInputs } from '../api/client'
import { useToast } from '../components/Toast'
import { loadJSON, removeKey, saveJSON } from '../lib/storage'

export const SAVE_DELAY = 800
const LABELS = { retirement: 'retirement answers', tax_rates: 'tax rates', loans: 'loan what-ifs' }
export const unsavedKey = (section) => `tuskledger.planInputs.unsaved.${section}`

export function usePlanInputs(section, options) {
  const opts = useRef(options)
  opts.current = options
  const [value, setValue] = useState(options.initial)
  const latest = useRef(value)
  const edited = useRef(false)
  const timer = useRef(null)
  const told = useRef(false)
  const { toast } = useToast()
  const say = useRef(toast)
  say.current = toast

  const save = useCallback(async () => {
    timer.current = null
    const sent = latest.current
    const { toServer = v => v } = opts.current
    try {
      await savePlanInputs(section, toServer(sent))
      told.current = false
    } catch (e) {
      if (e?.status === 422 && !told.current) {
        told.current = true
        say.current({
          kind: 'error',
          assistant: false,
          timeout: 10000,
          message: `Your ${LABELS[section] ?? 'answers'} weren't saved: a value is out of range. `
            + 'They stay in this browser until you correct it.',
        })
      }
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

  return [value, edit]
}
