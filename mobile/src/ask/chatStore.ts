/**
 * The Ask conversation, in memory only. It lives outside the screen because
 * locking the app unmounts every screen, and coming back should not lose
 * the chat, or an answer that was on its way.
 *
 * Never persist this: it holds answers about someone's money. It ends with
 * the process, and forgetChat() ends it when the mirror is wiped (unpair,
 * revoked token, resync, demo switch).
 */
import { create } from 'zustand';
import type { AskTurnWire } from '../sync/types';
import type { LocalAnswer } from './local';

export type Origin = 'laptop' | 'phone' | 'system';

export interface Message {
  id: string;
  who: 'you' | 'tusk';
  text: string;
  origin?: Origin;
  /** Provenance line under a Tusk answer. */
  basis?: string;
  rows?: LocalAnswer['rows'];
  pending?: boolean;
  /** The question this reply answers (for the review log). */
  q?: string;
  /** Retriever / parser intent and assistant provenance, when known. */
  intent?: string | null;
  source?: string | null;
  /** 👍/👎 given on this reply. */
  rated?: 'up' | 'down';
}

export type Reply = Omit<Message, 'id' | 'who'>;

/** Ties an answer to the bubble waiting for it, and to its conversation. */
export interface Ticket {
  id: string;
  epoch: number;
  /** The turns before the question, for the laptop. */
  history: AskTurnWire[];
}

interface ChatState {
  messages: Message[];
  draft: string;
  /** A question is waiting for its answer. */
  busy: boolean;
  /** Where the list was scrolled to by hand; null = at the end, follow it. */
  scrollY: number | null;
  /** Goes up when the conversation is wiped. */
  epoch: number;
}

const EMPTY = { messages: [], draft: '', busy: false, scrollY: null };

export const useChatStore = create<ChatState>(() => ({ ...EMPTY, epoch: 0 }));

let nextId = 1;
const mid = () => String(nextId++);
const { getState: get, setState: set } = useChatStore;

export const setDraft = (draft: string) => set({ draft });
export const setScrollY = (scrollY: number | null) => {
  if (get().scrollY !== scrollY) set({ scrollY });
};

export const hasQuestions = (messages: readonly Message[]) => messages.some((m) => m.who === 'you');

/**
 * The opening line. Never touches a conversation that has begun, and the
 * offline hello doesn't replace a briefing that is already there.
 */
export function greet(epoch: number, text: string, origin: 'laptop' | 'system'): void {
  const s = get();
  if (epoch !== s.epoch || hasQuestions(s.messages)) return;
  if (origin === 'system' && s.messages.length > 0) return;
  set({ messages: [{ id: mid(), who: 'tusk', text, origin }] });
}

/** Add a question and the bubble its answer will fill. Null while busy. */
export function beginQuestion(question: string): Ticket | null {
  const s = get();
  if (!question || s.busy) return null;
  const history = s.messages
    .filter((m) => !m.pending && m.origin !== 'system')
    .slice(-6)
    .map((m) => ({ who: m.who, text: m.text }));
  const id = mid();
  set({
    draft: '',
    busy: true,
    scrollY: null,
    messages: [
      ...s.messages,
      { id: mid(), who: 'you', text: question },
      { id, who: 'tusk', text: '', pending: true },
    ],
  });
  return { id, epoch: s.epoch, history };
}

/** False when the conversation was wiped while the answer was on its way. */
export function finishQuestion(ticket: Ticket, reply: Reply): boolean {
  const s = get();
  if (ticket.epoch !== s.epoch) return false;
  set({
    busy: false,
    scrollY: null,
    messages: s.messages.map((m) => (m.id === ticket.id ? { ...reply, id: m.id, who: 'tusk' } : m)),
  });
  return true;
}

export function markRated(id: string, rated: 'up' | 'down'): void {
  set((s) => ({ messages: s.messages.map((m) => (m.id === id ? { ...m, rated } : m)) }));
}

export function forgetChat(): void {
  set((s) => ({ ...EMPTY, epoch: s.epoch + 1 }));
}
