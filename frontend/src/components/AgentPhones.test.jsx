/** Approve from your phone: who is allowed, the code, and when it goes away. API mocked. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'

const api = vi.hoisted(() => ({ getAgentTradingPhones: vi.fn(), allowAgentTradingPhone: vi.fn(), stopAgentTradingPhone: vi.fn(), setAgentTradingPhoneAlert: vi.fn() }))
vi.mock('../api/client', () => api)
import AgentPhones from './AgentPhones'

const phone = (over) => ({ id: 3, label: 'Test phone', last_seen_at: null, can_approve: false, allowed_at: null, ...over })
const answer = (p) => api.getAgentTradingPhones.mockResolvedValue({ phones: p ? [p] : [] })
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
const minutes = (n) => new Date(Date.now() + n * 60000).toISOString()

beforeEach(() => { vi.useFakeTimers(); Object.values(api).forEach((f) => f.mockReset()) })
afterEach(() => vi.useRealTimers())

describe('AgentPhones', () => {
  it('shows a code on Allow, and puts it away once the phone has scanned it', async () => {
    answer(phone())
    api.allowAgentTradingPhone.mockResolvedValue({ qr_data_url: 'data:image/png;base64,AA', expires_at: minutes(5) })
    render(<AgentPhones />)
    await settle()
    expect(screen.getByText('View only')).toBeTruthy()
    fireEvent.click(screen.getByText('Allow'))
    await settle()
    expect(api.allowAgentTradingPhone).toHaveBeenCalledWith(3)
    expect(screen.getByAltText('Approval code')).toBeTruthy()
    answer(phone({ can_approve: true, allowed_at: 5 }))
    await settle(2100)
    expect(screen.queryByAltText('Approval code')).toBeNull()
    expect(screen.getByText('Can approve')).toBeTruthy()
  })

  it('setting up again keeps the code until the new scan, and drops it when it runs out', async () => {
    answer(phone({ can_approve: true, allowed_at: 5 }))
    api.allowAgentTradingPhone.mockResolvedValue({ qr_data_url: 'data:x', expires_at: minutes(1) })
    render(<AgentPhones />)
    await settle()
    fireEvent.click(screen.getByText('Set up again'))
    await settle(4100)
    expect(screen.getByAltText('Approval code')).toBeTruthy()
    await settle(60000)
    expect(screen.queryByAltText('Approval code')).toBeNull()
  })

  it('Stop takes the permission away', async () => {
    answer(phone({ can_approve: true, allowed_at: 5 }))
    api.stopAgentTradingPhone.mockResolvedValue({})
    render(<AgentPhones />)
    await settle()
    answer(phone())
    fireEvent.click(screen.getByText('Stop'))
    await settle()
    expect(api.stopAgentTradingPhone).toHaveBeenCalledWith(3)
    expect(screen.getByText('View only')).toBeTruthy()
  })

  it('turns the iPhone alert on, and stays off with the reason when that fails', async () => {
    answer(phone())
    render(<AgentPhones />)
    await settle()
    api.setAgentTradingPhoneAlert.mockRejectedValueOnce(new Error('macOS is blocking this.'))
    fireEvent.click(screen.getByText('Turn on'))
    await settle()
    expect(screen.getByText('macOS is blocking this.')).toBeTruthy()
    expect(screen.queryByText('Send a test')).toBeNull()
    api.setAgentTradingPhoneAlert.mockResolvedValueOnce({ alert_on: true })
    fireEvent.click(screen.getByText('Turn on'))
    await settle()
    expect(api.setAgentTradingPhoneAlert).toHaveBeenLastCalledWith('on')
    expect(screen.getByText('Send a test')).toBeTruthy()
    expect(screen.queryByText('macOS is blocking this.')).toBeNull()
  })
})
