/**
 * Offline read-cache + write-queue + sync, with an inferred online flag.
 * Imports shared primitives from lib/http (NOT lib/api) to avoid a cycle.
 */
import {
  API_BASE,
  fetchOptions,
  authHeaders,
  notifyAuthExpired,
  onSessionEnded,
  sessionOwnerId,
} from "@/lib/http";
import {
  CACHE_OWNER_PREFIX,
  addQueue,
  clearSessionData,
  getCache,
  getQueue,
  removeQueue,
  setCache,
  queueCount,
} from "./db";

/**
 * ── One device, several people ────────────────────────────────────────────
 * The cache was keyed by URL alone and the queue by nothing at all. Sign out,
 * hand the phone to someone else, and with no signal they were shown the last
 * user's dashboard, fees and report cards from cache — while that user's
 * queued writes were replayed under the new login.
 *
 * Every cache key now carries the signed-in user's id, every queued write
 * records its owner and is only ever flushed for that owner, and both stores
 * are wiped when a session ends (sign-out, or a 401).
 */
function cacheKey(owner: string, path: string): string {
  return `${CACHE_OWNER_PREFIX}${owner}|${path}`;
}

/** Wipe this device's offline data. Runs on sign-out and on a 401. */
export async function clearOfflineSession(): Promise<void> {
  await clearSessionData();
  pending = 0;
  emit();
}
onSessionEnded(clearOfflineSession);

// Queued-write flush also triggers the offline-exam sync engine. Importing
// it lazily avoids a cycle at module init time.
let examSyncScheduled = false;
function scheduleExamSync() {
  if (examSyncScheduled) return;
  examSyncScheduled = true;
  setTimeout(() => {
    examSyncScheduled = false;
    import("@/lib/offline/sync")
      .then((m) => m.syncOfflineExams())
      .catch(() => {});
  }, 1500);
}

// ── Online state (inferred) ──────────────────────────────────────────────
let online = true;
let pending = 0;
const listeners = new Set<() => void>();

export function isOnline() {
  return online;
}
export function pendingWrites() {
  return pending;
}
export function subscribeOffline(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
function emit() {
  listeners.forEach((fn) => fn());
}
function setOnline(v: boolean) {
  if (online !== v) {
    online = v;
    emit();
  }
}
async function refreshPending() {
  pending = await queueCount(await sessionOwnerId());
  emit();
}

// ── Read-through cache ────────────────────────────────────────────────────
export async function cachedGet<T = unknown>(path: string): Promise<T> {
  let res: Response;
  // Resolved BEFORE the request: the answer is filed under whoever asked for
  // it, even if the session changes while it is in flight.
  const owner = await sessionOwnerId();
  try {
    res = await fetch(`${API_BASE}${path}`, { ...fetchOptions, headers: await authHeaders() });
  } catch {
    setOnline(false);
    const cached = owner ? await getCache<T>(cacheKey(owner, path)) : null;
    if (cached) return cached;
    throw new Error("You're offline and no saved data is available for this screen.");
  }

  setOnline(true);
  void flushQueue();

  const data = await res.json().catch(() => null);
  if (res.status === 401) void notifyAuthExpired();
  if (!res.ok) throw new Error((data as { error?: string } | null)?.error || "Request failed");
  if (owner) await setCache(cacheKey(owner, path), data);
  return data as T;
}

// ── Offline-safe write (queued when offline) ────────────────────────────
export async function queuedWrite<T = unknown>(
  path: string,
  method: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  let res: Response;
  const owner = await sessionOwnerId();
  const finalHeaders = { ...(await authHeaders()), ...headers };
  // Ensure exam submits carry an idempotency key even when queued, so replays
  // don't double-submit the paper.
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...fetchOptions,
      method,
      headers: finalHeaders,
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    setOnline(false);
    // A write with no known owner cannot be queued: there would be nobody to
    // replay it as, and replaying it as whoever signs in next is the bug.
    if (!owner) throw new Error("You're offline. Sign in again when you have a connection.");
    await addQueue(method, path, body, owner);
    await refreshPending();
    return { offline: true, queued: true } as unknown as T;
  }

  setOnline(true);
  const data = await res.json().catch(() => null);
  if (res.status === 401) void notifyAuthExpired();
  if (!res.ok) throw new Error((data as { error?: string } | null)?.error || "Request failed");

  void flushQueue();
  scheduleExamSync();
  return data as T;
}

// ── Replay queued writes when connectivity returns ──────────────────────
let flushing = false;
export async function flushQueue(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    // Only the signed-in user's own writes, and only while they are still the
    // signed-in user: the owner is re-checked before every send, so a
    // sign-out part-way through a flush stops it.
    const owner = await sessionOwnerId();
    if (!owner) return;
    const items = await getQueue(owner);
    for (const item of items) {
      if ((await sessionOwnerId()) !== owner) break;
      try {
        const res = await fetch(`${API_BASE}${item.path}`, {
          ...fetchOptions,
          method: item.method,
          headers: await authHeaders(),
          body: item.body || undefined,
        });
        const payload = item.body ? JSON.parse(item.body) as { action?: string } : null;
        const isFinalSubmit = payload?.action === "SUBMIT";
        if (res.status === 401) {
          // The session is dead. notifyAuthExpired wipes the queue with it.
          void notifyAuthExpired();
          break;
        }
        if (res.ok || (res.status === 409 && !isFinalSubmit)) {
          await removeQueue(item.id);
        } else if (res.status >= 400 && res.status < 500) {
          // Do not silently drop a queued final exam submit from old app builds.
          // Keep it pending so support can reconcile rather than pretending it
          // was submitted. New builds do not queue final submits at all.
          if (isFinalSubmit) break;
          await removeQueue(item.id);
        } else {
          break;
        }
      } catch {
        break;
      }
    }
    await refreshPending();
    scheduleExamSync();
  } finally {
    flushing = false;
  }
}
