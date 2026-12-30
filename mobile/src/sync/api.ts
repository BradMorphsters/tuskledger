/**
 * HTTP client for /api/mobile/*.
 *
 * Two flavors of fetch wrapper:
 *   - `pairFetch(baseUrl, ...)`: unauthenticated, used during pairing
 *     (POST /pair/claim). The phone has no token yet at this point.
 *   - `mobileFetch(...)`: authenticated, attaches X-Device-Token from
 *     SecureStore and reads `baseUrl` from the paired-host record.
 *     Throws `AuthError` on 401 so the SyncManager knows to wipe and
 *     prompt re-pair.
 *
 * Every authenticated call first finds out which address reaches the laptop
 * (connect.ts), so an unreachable one shows as "offline" within seconds and
 * the timeouts here only have to allow for a slow cellular connection.
 */
import type { DocKey, DocsResponse } from '../docs/types';
import { fetchWithTimeout, findLaptop, forgetRoute, rememberLaptop } from './connect';
import { loadDemoMode, loadPairedHost, loadToken } from './storage';
import type {
  AskFeedbackItemWire,
  AskFeedbackResponse,
  AskResponse,
  AskTurnWire,
  BriefingResponse,
  InsightsResponse,
  ManifestResponse,
  PairClaimResponse,
  SyncResponse,
} from './types';

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export class NetworkError extends Error {
  /** The request had left the phone, so the laptop may have acted on it. */
  readonly maybeSent: boolean;
  constructor(message: string, maybeSent = false) {
    super(message);
    this.name = 'NetworkError';
    this.maybeSent = maybeSent;
  }
}

export async function pairClaim(
  baseUrl: string,
  code: string,
  label: string,
): Promise<PairClaimResponse> {
  let res: Response;
  try {
    res = await fetchWithTimeout(`${baseUrl}/api/mobile/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, label }),
      timeoutMs: 6000,
    });
  } catch (e) {
    throw new NetworkError(
      `Couldn't reach ${baseUrl}. Is the laptop on, and on the same Wi-Fi or Tailscale?`,
    );
  }
  if (res.status === 404) {
    throw new Error('Pairing code not recognized. Try generating a fresh one on the laptop.');
  }
  if (res.status === 410) {
    throw new Error('Pairing code expired. Generate a fresh one on the laptop.');
  }
  if (!res.ok) {
    throw new Error(`Pair claim failed (${res.status}).`);
  }
  return (await res.json()) as PairClaimResponse;
}

export async function authedFetch(
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const [host, token, demoMode] = await Promise.all([
    loadPairedHost(),
    loadToken(),
    loadDemoMode(),
  ]);
  if (!host || !token) {
    throw new AuthError('No paired laptop. Run pairing first.');
  }
  // Demo mode: send the same fintrack_mode=demo cookie the laptop's web
  // UI uses to flip into demo mode. The backend's get_db dependency
  // reads this and serves from tuskledger_demo.db. Token auth is
  // unaffected — require_device_token always uses get_real_db.
  const headers: Record<string, string> = {
    ...((init.headers as Record<string, string>) || {}),
    'X-Device-Token': token,
  };
  if (demoMode) {
    headers.Cookie = 'fintrack_mode=demo';
  }
  const baseUrl = await findLaptop(host);
  if (!baseUrl) throw new NetworkError("Can't reach the laptop right now.");
  let res: Response;
  try {
    res = await fetchWithTimeout(`${baseUrl}${path}`, {
      ...init,
      headers,
    });
  } catch (e) {
    forgetRoute();
    throw new NetworkError("Can't reach the laptop right now.", true);
  }
  if (res.status === 401) {
    throw new AuthError('Device token rejected. Re-pair this phone.');
  }
  return res;
}

export async function fetchManifest(): Promise<ManifestResponse> {
  const res = await authedFetch('/api/mobile/manifest', { timeoutMs: 8000 });
  if (!res.ok) throw new Error(`Manifest failed (${res.status}).`);
  const manifest = (await res.json()) as ManifestResponse;
  await rememberLaptop(manifest);
  return manifest;
}

export async function fetchSync(opts: {
  since: string | null;
  full?: boolean;
}): Promise<SyncResponse> {
  const params = new URLSearchParams();
  if (opts.full) params.set('full', 'true');
  else if (opts.since) params.set('since', opts.since);
  const res = await authedFetch(`/api/mobile/sync?${params.toString()}`);
  if (!res.ok) throw new Error(`Sync failed (${res.status}).`);
  return (await res.json()) as SyncResponse;
}

/**
 * Derived insights — safe-to-spend + weekly digest (schema_version >= 5).
 * Called once per sync cycle after the delta pages drain. A laptop on an
 * older backend 404s here; the caller treats that as "no insights" rather
 * than a failed sync.
 */
export async function fetchInsights(): Promise<InsightsResponse | null> {
  const res = await authedFetch('/api/mobile/insights', { timeoutMs: 20000 });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Insights failed (${res.status}).`);
  return (await res.json()) as InsightsResponse;
}

/**
 * Laptop-computed documents for the secondary screens. null on an older
 * backend (404). A document the laptop couldn't build arrives as ok: false.
 */
export async function fetchDocs(keys: readonly DocKey[]): Promise<DocsResponse | null> {
  const res = await authedFetch(`/api/mobile/docs?keys=${keys.join(',')}`, { timeoutMs: 30000 });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Documents failed (${res.status}).`);
  return (await res.json()) as DocsResponse;
}

/**
 * Ask Tusk — the laptop's grounded assistant (schema_version >= 6). The
 * local model can take a while to narrate, hence the long timeout; the
 * screen shows a typing indicator meanwhile. A 404 means an older backend.
 */
export async function askTusk(question: string, history: AskTurnWire[] = []): Promise<AskResponse> {
  const res = await authedFetch('/api/mobile/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, history: history.slice(-6) }),
    timeoutMs: 60000,
  });
  if (res.status === 404) throw new Error('Your laptop needs an update before the phone can ask questions.');
  if (!res.ok) throw new Error(`Ask failed (${res.status}).`);
  return (await res.json()) as AskResponse;
}

/**
 * Flagged answers (👍/👎) in a batch → the laptop's review log. null on an
 * older backend (404) so the caller keeps them queued rather than dropping them.
 */
export async function sendAskFeedback(items: AskFeedbackItemWire[]): Promise<AskFeedbackResponse | null> {
  const res = await authedFetch('/api/mobile/ask/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
    timeoutMs: 15000,
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Feedback failed (${res.status}).`);
  return (await res.json()) as AskFeedbackResponse;
}

/** Can the laptop turn speech into text? False on an older backend. */
export async function fetchVoiceStatus(): Promise<boolean> {
  const res = await authedFetch('/api/mobile/voice/status', { timeoutMs: 8000 });
  return res.ok && (await res.json()).can_transcribe === true;
}

/** A WAV file on this phone → its words. The first one loads the model, hence the wait. */
export async function transcribe(uri: string): Promise<string> {
  const audio = await (await fetch(uri)).blob();
  const res = await authedFetch('/api/mobile/voice/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav' },
    body: audio,
    timeoutMs: 60000,
  });
  if (!res.ok) throw new Error(`Transcription failed (${res.status}).`);
  return String((await res.json()).text ?? '').trim();
}

export async function fetchBriefing(): Promise<BriefingResponse | null> {
  const res = await authedFetch('/api/mobile/briefing', { timeoutMs: 20000 });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Briefing failed (${res.status}).`);
  return (await res.json()) as BriefingResponse;
}

/**
 * Unauthenticated probe used by the manual-host setup screen — given
 * a base URL the user typed in, see if there's a Tusk Ledger on the
 * other end. Doesn't touch the device-token codepath because the
 * user might be probing a DIFFERENT laptop than the one they're
 * currently paired with.
 */
export async function probeHost(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(`${baseUrl}/api/health`, {
      timeoutMs: 3000,
    });
    if (!res.ok) return false;
    const body = await res.json();
    return body && typeof body === 'object' && 'app' in body;
  } catch {
    return false;
  }
}
