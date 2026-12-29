// Imported first in main.jsx, before any module can read localStorage.
// Switching modes reloads the page, so once per load is enough.
import { isDemoMode, separateStorage } from './demoMode'

if (isDemoMode()) {
  try { separateStorage() } catch { /* storage blocked: nothing to separate */ }
}
