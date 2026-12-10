import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { logger } from "@/lib/logger";

const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

const redis = redisUrl && redisToken ? new Redis({ url: redisUrl, token: redisToken }) : null;

if (!redis && process.env.NODE_ENV === "production") {
  logger.warn(
    "Redis is not configured — rate limiting will use in-memory fallback. " +
      "Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN for production.",
  );
}

// ── In-memory fallback for when Redis is unavailable ────────────
const memoryStore = new Map<string, { count: number; resetAt: number }>();

/**
 * Bound on the fallback store.
 *
 * Entries used to be inserted and never removed: the only "expiry" was a
 * timestamp check on read, so a key that was never requested again stayed in
 * the Map for the lifetime of the process. The keys are attacker-influenced
 * (client IP, submitted email), so an unauthenticated endpoint on the fallback
 * path could grow this without limit. Auth-critical kinds fail closed instead
 * of reaching here (see DISTRIBUTED_REQUIRED), but the bulk-communication kinds
 * do not, so the bound is still needed.
 *
 * Opportunistic sweep rather than a timer: a serverless instance should not
 * hold a long-lived interval, and the cost is paid at most once per window.
 */
const MEMORY_STORE_MAX_ENTRIES = 10_000;

function sweepExpiredEntries(now: number): void {
  for (const [key, entry] of memoryStore) {
    if (now > entry.resetAt) memoryStore.delete(key);
  }
}

function inMemoryCheck(
  key: string,
  maxRequests: number,
  windowMs: number,
): { success: boolean; retryAfterSeconds: number } {
  const now = Date.now();

  if (memoryStore.size >= MEMORY_STORE_MAX_ENTRIES) {
    sweepExpiredEntries(now);
    // Still full after dropping everything expired: every remaining key is
    // inside a live window, which for an IP-keyed limit means a genuinely
    // large burst. Drop the oldest insertions so the store cannot exceed the
    // bound. This weakens the limit under attack, which is the correct
    // trade — losing a rate-limit budget is better than losing the process.
    while (memoryStore.size >= MEMORY_STORE_MAX_ENTRIES) {
      const oldest = memoryStore.keys().next();
      if (oldest.done) break;
      memoryStore.delete(oldest.value);
    }
  }

  const entry = memoryStore.get(key);

  if (!entry || now > entry.resetAt) {
    memoryStore.set(key, { count: 1, resetAt: now + windowMs });
    return { success: true, retryAfterSeconds: 0 };
  }

  if (entry.count >= maxRequests) {
    const retryAfterSeconds = Math.ceil((entry.resetAt - now) / 1000);
    return { success: false, retryAfterSeconds };
  }

  entry.count++;
  return { success: true, retryAfterSeconds: 0 };
}

// ── Limiter configuration ────────────────────────────────────────
const limiterConfig = {
  // Admissions
  draft: { maxRequests: 5, windowMs: 3_600_000, prefix: "fis:admissions:draft" },
  upload: { maxRequests: 40, windowMs: 3_600_000, prefix: "fis:admissions:upload" },
  payment: { maxRequests: 8, windowMs: 3_600_000, prefix: "fis:admissions:payment" },
  status: { maxRequests: 30, windowMs: 600_000, prefix: "fis:admissions:status" },
  contact: { maxRequests: 5, windowMs: 3_600_000, prefix: "fis:contact" },
  // Authentication — brute-force / credential-stuffing protection
  login: { maxRequests: 10, windowMs: 900_000, prefix: "fis:auth:login" }, // 10 attempts per 15 min
  loginStrict: { maxRequests: 3, windowMs: 900_000, prefix: "fis:auth:login-strict" }, // 3 failures per 15 min (per email+IP — FAILURES only, see checkRateLimit)
  // Backoff for the same email+IP pair: a caller who keeps failing across
  // windows is held for up to a day, not handed three fresh guesses every 15 min.
  loginStrictDaily: {
    maxRequests: 10,
    windowMs: 86_400_000,
    prefix: "fis:auth:login-strict-day",
  },
  // Ceiling per email across ALL IPs (failures only). Deliberately far above
  // the per-IP limit: student logins are guessable, so a low per-email lock is
  // a way for anyone to lock a whole class out. This bounds a distributed
  // guess at one account without making lockout a one-request attack.
  loginEmailCeiling: {
    maxRequests: 30,
    windowMs: 900_000,
    prefix: "fis:auth:login-email",
  },
  // Federated College SSO was retired with YK Virtual (W1); its limiters are
  // removed. Auth brute-force protection is covered by login/loginStrict below.
  passwordReset: { maxRequests: 3, windowMs: 3_600_000, prefix: "fis:auth:pw-reset" }, // 3 resets per hour
  // Redeeming a reset link. Per IP; roomier than `passwordReset` because a
  // whole computer room resets from one address at the start of term.
  passwordResetConfirm: {
    maxRequests: 10,
    windowMs: 3_600_000,
    prefix: "fis:auth:pw-reset-confirm",
  },
  changePassword: { maxRequests: 5, windowMs: 3_600_000, prefix: "fis:auth:pw-change" }, // 5 changes per hour
  signup: { maxRequests: 5, windowMs: 3_600_000, prefix: "fis:signup" }, // 5 signups per hour
  // Staff activation — the endpoint is unauthenticated by necessity (the
  // account does not exist yet), so the invite token is the only secret
  // protecting staff-account creation. Throttle guessing.
  staffActivate: { maxRequests: 10, windowMs: 3_600_000, prefix: "fis:staff:activate" },
  studentActivate: { maxRequests: 10, windowMs: 3_600_000, prefix: "fis:student:activate" },
  // Bulk communications — sending results to parents, publishing news or an
  // announcement, or messaging a family. A teacher is rate-limited per account
  // so a misbehaving client (or a stuck retry loop) cannot spam every parent's
  // inbox. Generous limits: they protect against abuse, not legitimate use.
  sendResults: { maxRequests: 20, windowMs: 3_600_000, prefix: "fis:teacher:send-results" },
  announcement: { maxRequests: 30, windowMs: 3_600_000, prefix: "fis:teacher:announcement" },
  newsPost: { maxRequests: 30, windowMs: 3_600_000, prefix: "fis:admin:news" },
  message: { maxRequests: 60, windowMs: 3_600_000, prefix: "fis:messages" },
  // Public practice-CBT funnel (quiz draw, per-question check, attempt save).
  // Deliberately generous for a legitimate practice session; non-critical so
  // the public page keeps working on the in-memory fallback, but it bounds
  // question-bank enumeration and spam attempts rows.
  cbt: { maxRequests: 240, windowMs: 3_600_000, prefix: "fis:cbt" },
} as const;

const redisLimiters: Record<string, Ratelimit | null> = redis
  ? {
      draft: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(5, "1 h"),
        prefix: "fis:admissions:draft",
      }),
      upload: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(40, "1 h"),
        prefix: "fis:admissions:upload",
      }),
      payment: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(8, "1 h"),
        prefix: "fis:admissions:payment",
      }),
      status: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(30, "10 m"),
        prefix: "fis:admissions:status",
      }),
      contact: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(5, "1 h"),
        prefix: "fis:contact",
      }),
      login: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(10, "15 m"),
        prefix: "fis:auth:login",
      }),
      loginStrict: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(3, "15 m"),
        prefix: "fis:auth:login-strict",
      }),
      loginStrictDaily: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(10, "1 d"),
        prefix: "fis:auth:login-strict-day",
      }),
      loginEmailCeiling: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(30, "15 m"),
        prefix: "fis:auth:login-email",
      }),
      passwordReset: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(3, "1 h"),
        prefix: "fis:auth:pw-reset",
      }),
      passwordResetConfirm: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(10, "1 h"),
        prefix: "fis:auth:pw-reset-confirm",
      }),
      changePassword: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(5, "1 h"),
        prefix: "fis:auth:pw-change",
      }),
      signup: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(5, "1 h"),
        prefix: "fis:signup",
      }),
      staffActivate: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(10, "1 h"),
        prefix: "fis:staff:activate",
      }),
      studentActivate: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(10, "1 h"),
        prefix: "fis:student:activate",
      }),
      sendResults: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(20, "1 h"),
        prefix: "fis:teacher:send-results",
      }),
      announcement: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(30, "1 h"),
        prefix: "fis:teacher:announcement",
      }),
      newsPost: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(30, "1 h"),
        prefix: "fis:admin:news",
      }),
      message: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(60, "1 h"),
        prefix: "fis:messages",
      }),
      cbt: new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(240, "1 h"),
        prefix: "fis:cbt",
      }),
    }
  : {};

export type RateLimitKind = keyof typeof limiterConfig;

/**
 * Kinds whose entire purpose is brute-force / credential-stuffing / payment
 * abuse resistance. Without a SHARED store these are not controls at all:
 * in-memory state is per container, so serverless gives every invocation a
 * fresh budget and multi-instance multiplies the budget by replica count.
 *
 * In production these kinds FAIL CLOSED (503 via configurationError) when no
 * distributed limiter is available. A genuinely single-instance deployment can
 * opt in to the memory fallback with ALLOW_MEMORY_RATE_LIMITS=true — that is
 * an explicit, documented risk acceptance, not a silent downgrade.
 */
const DISTRIBUTED_REQUIRED: ReadonlySet<RateLimitKind> = new Set<RateLimitKind>([
  "login",
  "loginStrict",
  "loginStrictDaily",
  "loginEmailCeiling",
  "passwordReset",
  "passwordResetConfirm",
  "changePassword",
  "signup",
  "staffActivate",
  "studentActivate",
  // Admissions surface (public, unauthenticated writes and reads)
  "draft",
  "upload",
  "payment",
  "status",
]);

const ALLOW_MEMORY_RATE_LIMITS = process.env.ALLOW_MEMORY_RATE_LIMITS === "true";

const failClosedWarned = new Set<string>();

function failClosed(kind: RateLimitKind, reason: string) {
  if (!failClosedWarned.has(kind)) {
    failClosedWarned.add(kind);
    logger.error(
      `Rate limiter for "${kind}" is FAILING CLOSED: ${reason}. ` +
        "Configure UPSTASH_REDIS_REST_URL/TOKEN (or set ALLOW_MEMORY_RATE_LIMITS=true " +
        "only for an accepted single-instance deployment).",
    );
  }
  return {
    success: false,
    retryAfterSeconds: 900,
    configurationError: true as const,
  };
}

/**
 * Generic rate limiter — works for admissions, auth, and any future endpoint.
 * Tries Redis first, falls back to in-memory if unavailable — except for
 * security-critical kinds in production, which fail closed instead of
 * silently downgrading to a per-instance budget (see DISTRIBUTED_REQUIRED).
 */
export async function enforceRateLimit(kind: RateLimitKind, identifier: string) {
  const production = process.env.NODE_ENV === "production";
  const critical = DISTRIBUTED_REQUIRED.has(kind) && !ALLOW_MEMORY_RATE_LIMITS;

  // ── No shared store configured at all ─────────────────────
  if (!redis) {
    if (production && critical) {
      return failClosed(
        kind,
        "no distributed store configured (UPSTASH_REDIS_REST_URL/TOKEN missing)",
      );
    }
  } else {
    // ── Try Redis first ──────────────────────────────────────
    const redisLimiter = redisLimiters[kind];
    if (redisLimiter) {
      try {
        const result = await redisLimiter.limit(identifier);
        const retryAfterSeconds = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
        return {
          success: result.success,
          retryAfterSeconds,
          configurationError: false as const,
        };
      } catch (err) {
        logger.error("Redis rate limit failed", { error: String(err), kind });
        if (production && critical) {
          return failClosed(kind, "the configured Redis store errored");
        }
      }
    }
  }

  // ── In-memory fallback (dev/test, non-critical kinds, or accepted risk) ──
  const config = limiterConfig[kind];
  const key = `${config.prefix}:${identifier}`;
  const { success, retryAfterSeconds } = inMemoryCheck(key, config.maxRequests, config.windowMs);

  return { success, retryAfterSeconds, configurationError: false as const };
}

/**
 * PEEK at a limiter without consuming budget.
 *
 * enforceRateLimit counts every call — correct for attempt-bounded endpoints,
 * wrong for kinds that must count FAILURES only. loginStrict's documented
 * contract is "3 failures per 15 min (per email)", but the login route used
 * to call enforceRateLimit on every attempt, so three SUCCESSFUL sign-ins
 * locked the account for 15 minutes (audit finding AUD-F3 — a real lockout
 * for multi-device families). The correct pattern:
 *
 *   const peek = await checkRateLimit("loginStrict", email);
 *   if (!peek.success) return tooManyRequests(peek);
 *   …verify credentials…
 *   if (failed) await enforceRateLimit("loginStrict", email); // record it
 *
 * Same fail-closed rules as enforceRateLimit for DISTRIBUTED_REQUIRED kinds.
 */
export async function checkRateLimit(kind: RateLimitKind, identifier: string) {
  const production = process.env.NODE_ENV === "production";
  const critical = DISTRIBUTED_REQUIRED.has(kind) && !ALLOW_MEMORY_RATE_LIMITS;

  if (!redis) {
    if (production && critical) {
      return failClosed(
        kind,
        "no distributed store configured (UPSTASH_REDIS_REST_URL/TOKEN missing)",
      );
    }
  } else {
    const redisLimiter = redisLimiters[kind];
    if (redisLimiter) {
      try {
        const { remaining, reset } = await redisLimiter.getRemaining(identifier);
        if (remaining <= 0) {
          return {
            success: false,
            retryAfterSeconds: Math.max(1, Math.ceil((reset - Date.now()) / 1000)),
            configurationError: false as const,
          };
        }
        return { success: true, retryAfterSeconds: 0, configurationError: false as const };
      } catch (err) {
        logger.error("Redis rate limit check failed", { error: String(err), kind });
        if (production && critical) {
          return failClosed(kind, "the configured Redis store errored");
        }
      }
    }
  }

  // ── In-memory peek: read the window WITHOUT counting this call ──
  const config = limiterConfig[kind];
  const key = `${config.prefix}:${identifier}`;
  const now = Date.now();
  const entry = memoryStore.get(key);
  if (!entry || now > entry.resetAt) {
    return { success: true, retryAfterSeconds: 0, configurationError: false as const };
  }
  if (entry.count >= config.maxRequests) {
    return {
      success: false,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      configurationError: false as const,
    };
  }
  return { success: true, retryAfterSeconds: 0, configurationError: false as const };
}
