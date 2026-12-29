/**
 * Which address reaches the laptop right now?
 *
 * There are two: the home one, and the Tailscale one the laptop reports in
 * its manifest, which works anywhere Tailscale is on. Tailscale goes first,
 * because it encrypts the traffic.
 *
 * Neither is trusted by address alone. On someone else's Wi-Fi a stranger's
 * device can have the laptop's home address, and requests there carry the
 * device token unencrypted. So the address first has to answer /hello with
 * the id of the laptop we paired with, and that question carries no token.
 */
import { loadPairedHost, savePairedHost } from './storage';
import type { ManifestResponse, PairedHost } from './types';

/** How long an answer counts. Short, since the phone may change networks. */
const FRESH_MS = 30_000;
const HOME_TIMEOUT_MS = 3000;
/** Longer: iOS may still be bringing the tunnel up, over a slow signal. */
const AWAY_TIMEOUT_MS = 6000;
/** At home both answer; this is how long the home address waits for Tailscale. */
const HEAD_START_MS = 800;

export async function fetchWithTimeout(
  input: RequestInfo,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { timeoutMs = 25000, ...rest } = init;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(input, { ...rest, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** True when the laptop with this id answers at `baseUrl`. Sends no token. */
export async function isLaptopAt(baseUrl: string, hostId: string, timeoutMs = HOME_TIMEOUT_MS): Promise<boolean> {
  try {
    const res = await fetchWithTimeout(`${baseUrl}/api/mobile/hello`, { timeoutMs });
    return res.ok && (await res.json())?.host_id === hostId;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise<false>((done) => setTimeout(() => done(false), ms));

async function pick(host: PairedHost): Promise<string | null> {
  const { baseUrl, hostId, remoteUrl } = host;
  const home = isLaptopAt(baseUrl, hostId);
  if (!remoteUrl) return (await home) ? baseUrl : null;
  const away = isLaptopAt(remoteUrl, hostId, AWAY_TIMEOUT_MS);
  if (await Promise.race([away, home.then((ok) => (ok ? sleep(HEAD_START_MS) : away))])) return remoteUrl;
  return (await home) ? baseUrl : null;
}

/** `missed`: nothing answered. Kept as long as an answer is, so that offline
 *  only the first request waits. `at` is then when we gave up. */
interface Route {
  key: string;
  at: number;
  found: Promise<string | null>;
  missed?: boolean;
}
let last: Route | null = null;

/** Check again on the next request: the network may have changed. */
export function forgetRoute(): void {
  last = null;
}

/** A sync always looks again, but keeps an address that just answered. */
export function forgetMiss(): void {
  if (last?.missed) last = null;
}

/** The address to use now, or null when the laptop can't be reached. */
export async function findLaptop(host: PairedHost): Promise<string | null> {
  // Not known yet only while pairing, when the address has just come from
  // the laptop's own screen.
  if (!host.hostId) return host.baseUrl;
  const key = [host.hostId, host.baseUrl, host.remoteUrl].join(' ');
  if (last?.key === key && Date.now() - last.at < FRESH_MS) return last.found;
  const mine: Route = { key, at: Date.now(), found: pick(host) };
  last = mine;
  const url = await mine.found;
  if (!url) {
    mine.missed = true;
    mine.at = Date.now();
  }
  return url;
}

/**
 * Can the laptop be reached? Gives up after `withinMs`; the check itself goes
 * on, so that a slow answer is there for the next request.
 */
export async function laptopAnswers(withinMs?: number): Promise<boolean> {
  const host = await loadPairedHost();
  if (!host) return false;
  const found = findLaptop(host);
  return !!(await (withinMs == null ? found : Promise.race([found, sleep(withinMs)])));
}

/** Keep what the laptop says about itself: its id, name and Tailscale address. */
export async function rememberLaptop(m: ManifestResponse): Promise<void> {
  const host = await loadPairedHost();
  if (!host) return;
  const next: PairedHost = {
    ...host,
    hostId: m.host_id,
    hostname: m.hostname,
    // Null while Tailscale is off on the laptop. It keeps the same address
    // when it comes back, so hold on to the one we know.
    remoteUrl: m.remote_url ?? host.remoteUrl,
  };
  if (JSON.stringify(next) !== JSON.stringify(host)) await savePairedHost(next);
}
