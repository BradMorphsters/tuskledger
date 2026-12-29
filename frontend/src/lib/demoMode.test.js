import { afterEach, describe, expect, it } from 'vitest'
import { isDemoMode, separateStorage } from './demoMode'

const setCookie = (v) => { document.cookie = `fintrack_mode=${v}; path=/` }

describe('isDemoMode', () => {
  afterEach(() => setCookie('real'))
  it('follows the cookie the server uses', () => {
    expect(isDemoMode()).toBe(false)
    setCookie('demo')
    expect(isDemoMode()).toBe(true)
  })
})

describe('separateStorage', () => {
  it('hides saved answers from the demo, and demo edits from the real app', () => {
    localStorage.setItem('tuskledger.retirement', 'real')
    localStorage.setItem('tuskledger-theme', 'light')
    const undo = separateStorage()
    try {
      expect(localStorage.getItem('tuskledger.retirement')).toBe(null)
      expect(localStorage.getItem('tuskledger-theme')).toBe('light')
      localStorage.setItem('tuskledger.retirement', 'demo')
      expect(localStorage.getItem('tuskledger.retirement')).toBe('demo')
      localStorage.removeItem('tuskledger.retirement')
      expect(localStorage.getItem('tuskledger.retirement')).toBe(null)
      localStorage.setItem('tuskledger.retirement', 'demo')
    } finally {
      undo()
    }
    expect(localStorage.getItem('tuskledger.retirement')).toBe('real')
  })
})
