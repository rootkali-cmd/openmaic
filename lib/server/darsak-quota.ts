import { SignJWT } from 'jose';

import type { ApiErrorCode } from '@/lib/server/api-response';
import { createLogger } from '@/lib/logger';

/**
 * Monthly lecture quota — the OpenMAIC half of the contract with the Darsak
 * API (`POST /api/quota/class` on DARSAK_API_URL).
 *
 * The app holds no Clerk token for the student, so it authenticates each
 * call with a short-lived HS256 assertion minted from the shared
 * DARSAK_HOST_JWT_SECRET: iss `darsak-api`, aud `darsak-internal` (the
 * sign-in handoff's aud `openmaic` is rejected there, so a leaked handoff
 * token cannot be replayed as a bearer).
 *
 * Fail-closed by design: when the API is unreachable or misconfigured the
 * start is refused (`UNAVAILABLE`) rather than letting runs slip through
 * uncounted — quota protects both the plan's promise and the LLM bill.
 * A slot that is reserved but never settled still counts against the month,
 * so a crash between reserve and release never frees quota twice.
 */

const ISSUER = 'darsak-api';
const AUDIENCE = 'darsak-internal';
const CALL_TIMEOUT_MS = 12_000;

const log = createLogger('DarsakQuota');

/** True when only registered Darsak accounts may use the app (middleware gate). */
const REGISTERED_ONLY = /^(1|true)$/i.test(process.env.REQUIRE_REGISTERED_USER ?? '');

export type QuotaFailure =
  | 'MONTHLY_QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'UNAVAILABLE'
  | 'PLAN_REQUIRED';

export class QuotaError extends Error {
  constructor(
    readonly code: QuotaFailure,
    readonly retryAfterSeconds?: number,
    readonly limit?: number,
    readonly used?: number,
    readonly planCode?: string,
  ) {
    super(code);
    this.name = 'QuotaError';
  }
}

export interface QuotaReservation {
  reservationId: string;
  planCode: string;
  limit: number;
  used: number;
}

/** A reserved slot: settle it (`consume` when the run started, `release` when it did not). */
export interface ClassQuotaGrant {
  clerkUserId: string;
  reservationId: string;
}

/** A start the quota refused: answer with it. `headers` carries a `Retry-After`. */
export interface ClassQuotaRefusal {
  status: number;
  code: ApiErrorCode;
  message: string;
  headers?: Array<[string, string]>;
}

function apiBase(): string {
  return (
    process.env.DARSAK_API_URL ??
    process.env.NEXT_PUBLIC_DARSAK_WEB_URL ??
    'https://darsak-ai-0dad2515c6f0.herokuapp.com'
  ).replace(/\/+$/, '');
}

function hostSecret(): string {
  const secret = process.env.DARSAK_HOST_JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new QuotaError('UNAVAILABLE');
  }
  return secret;
}

/** The assertion the Darsak API verifies for server-to-server quota calls. */
async function mintAssertion(clerkUserId: string): Promise<string> {
  return new SignJWT({ kind: 'darsak-quota' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(clerkUserId)
    .setIssuedAt()
    .setExpirationTime('2m')
    .setJti(`${Date.now()}-${Math.random().toString(36).slice(2, 12)}`)
    .sign(new TextEncoder().encode(hostSecret()));
}

interface QuotaResponse {
  ok: boolean;
  status: number;
  body: {
    error?: string;
    retryAfterSeconds?: number;
    reservationId?: string;
    planCode?: string;
    limit?: number;
    used?: number;
  };
}

async function callQuota(
  clerkUserId: string,
  body: Record<string, unknown>,
): Promise<QuotaResponse> {
  let assertion: string;
  try {
    assertion = await mintAssertion(clerkUserId);
  } catch (error) {
    if (error instanceof QuotaError) throw error;
    log.error('Quota assertion signing failed:', error);
    throw new QuotaError('UNAVAILABLE');
  }

  try {
    const response = await fetch(`${apiBase()}/api/quota/class`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${assertion}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    let parsed: QuotaResponse['body'] = {};
    try {
      parsed = (await response.json()) as QuotaResponse['body'];
    } catch {
      // Non-JSON body (proxy error page): keep the status, drop the payload.
    }
    return { ok: response.ok, status: response.status, body: parsed };
  } catch (error) {
    log.error('Quota API unreachable:', error);
    throw new QuotaError('UNAVAILABLE');
  }
}

function toQuotaError(result: QuotaResponse): QuotaError {
  const { error, retryAfterSeconds, limit, used, planCode } = result.body;
  if (error === 'MONTHLY_QUOTA_EXCEEDED') {
    return new QuotaError('MONTHLY_QUOTA_EXCEEDED', undefined, limit, used, planCode);
  }
  if (error === 'RATE_LIMITED') {
    return new QuotaError('RATE_LIMITED', retryAfterSeconds);
  }
  return new QuotaError('UNAVAILABLE');
}

/** Hold one monthly lecture slot for `clerkUserId`. Throws QuotaError. */
export async function reserveClassQuota(clerkUserId: string): Promise<QuotaReservation> {
  // Two attempts: a cold API dyno can take the first call's whole timeout, and
  // the failed call is usually what wakes it. Both fail-closed.
  let last: QuotaError | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await callQuota(clerkUserId, { phase: 'reserve' });
      if (result.ok && result.body.reservationId) {
        return {
          reservationId: result.body.reservationId,
          planCode: result.body.planCode ?? 'free',
          limit: result.body.limit ?? 0,
          used: result.body.used ?? 0,
        };
      }
      // An answered refusal (429) is final — retrying it changes nothing.
      throw toQuotaError(result);
    } catch (error) {
      if (!(error instanceof QuotaError)) throw error;
      if (error.code !== 'UNAVAILABLE') throw error;
      last = error;
    }
  }
  throw last ?? new QuotaError('UNAVAILABLE');
}

/**
 * Settle a held slot: `consume` once the run actually started, `release`
 * when it never did. Best-effort by contract — `reserved` already counts
 * toward the month, so a failed settle cannot leak quota (the worst case is
 * a student keeping a slot they did not use, which releases on the next
 * monthly reset).
 */
export async function settleClassQuota(
  clerkUserId: string,
  reservationId: string,
  phase: 'consume' | 'release',
): Promise<void> {
  try {
    const result = await callQuota(clerkUserId, { phase, reservationId });
    if (!result.ok) {
      log.warn(`Quota ${phase} for ${reservationId} answered ${result.status}`);
    }
  } catch (error) {
    log.warn(`Quota ${phase} for ${reservationId} failed:`, error);
  }
}

/** What `admitClassStart` answers. */
export type ClassQuotaAdmission =
  | { allowed: true; grant?: ClassQuotaGrant }
  | { allowed: false; refusal: ClassQuotaRefusal };

function refusalFor(error: QuotaError): ClassQuotaRefusal {
  switch (error.code) {
    case 'MONTHLY_QUOTA_EXCEEDED': {
      const limit = typeof error.limit === 'number' ? error.limit : null;
      const suffix =
        limit !== null
          ? ` (${limit === 1 ? 'محاضرة واحدة' : `${limit} محاضرات`} هذا الشهر)`
          : '';
      return {
        status: 429,
        code: 'MONTHLY_QUOTA_EXCEEDED',
        message: `لقد وصلت إلى حد محاضراتك الشهرية${suffix}. جدّد خطتك أو انتظر بداية الشهر الجديد.`,
      };
    }
    case 'RATE_LIMITED': {
      const seconds = error.retryAfterSeconds ?? 60;
      return {
        status: 429,
        code: 'RATE_LIMITED',
        message: `ضغط مؤقت على الخدمة؛ أعد المحاولة بعد ${seconds} ثانية.`,
        headers: [['retry-after', String(seconds)]],
      };
    }
    case 'PLAN_REQUIRED':
      return {
        status: 403,
        code: 'PLAN_REQUIRED',
        message: 'هذه الخطوة متاحة لحسابات دارس المسجّلة فقط. سجّل دخولك ثم أعد المحاولة.',
      };
    default:
      return {
        status: 503,
        code: 'QUOTA_UNAVAILABLE',
        message: 'تعذّر التحقق من اشتراكك الآن. حاول مرة أخرى بعد قليل.',
      };
  }
}

/**
 * Check the caller's monthly lecture quota and hold one slot, before a run is
 * created. `POST /api/generation-runs` and `POST /api/generate-classroom`
 * both admit through here, so there is no start path that skips the count.
 *
 * Owners that are not Darsak accounts (`user:<clerk id>`) have no plan to
 * meter: with `REQUIRE_REGISTERED_USER` on they cannot exist anyway, so one
 * is refused rather than opened uncounted; with the gate off (local or
 * self-hosted) there is no plan system at all and the start proceeds.
 */
export async function admitClassStart(ownerId: string): Promise<ClassQuotaAdmission> {
  if (!ownerId.startsWith('user:')) {
    if (REGISTERED_ONLY) {
      return { allowed: false, refusal: refusalFor(new QuotaError('PLAN_REQUIRED')) };
    }
    log.info(`Quota skipped for non-Darsak owner ${ownerId.split(':')[0]}:`);
    return { allowed: true };
  }

  const clerkUserId = ownerId.slice('user:'.length);
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(clerkUserId)) {
    return { allowed: false, refusal: refusalFor(new QuotaError('PLAN_REQUIRED')) };
  }

  try {
    const reservation = await reserveClassQuota(clerkUserId);
    // The plan the run will generate under: warm for the model tier, so the
    // run's steps never have to call the API for it.
    rememberPlanForOwner(ownerId, reservation.planCode);
    return { allowed: true, grant: { clerkUserId, reservationId: reservation.reservationId } };
  } catch (error) {
    if (!(error instanceof QuotaError)) {
      log.error('Quota reserve failed unexpectedly:', error);
      return { allowed: false, refusal: refusalFor(new QuotaError('UNAVAILABLE')) };
    }
    return { allowed: false, refusal: refusalFor(error) };
  }
}

/** Settle a granted slot. Best-effort: never throws, never blocks the reply. */
export function settleClassStart(
  grant: ClassQuotaGrant | undefined,
  phase: 'consume' | 'release',
): void {
  if (!grant) return;
  void settleClassQuota(grant.clerkUserId, grant.reservationId, phase);
}

/**
 * The owner's plan, read for the model tier (`lib/server/plan-tier`).
 *
 * The reserve answer already carries it, so the normal path never calls the
 * API again: a run start warms this cache, and a cold one (a restart, or a
 * run started before this deployed) is filled by one `GET /api/quota/class`,
 * cached for ten minutes. An owner whose plan cannot be read answers `null`
 * and the caller keeps the configured model — quota still blocks the start,
 * so a failed plan read can never spend a lecture.
 */
const PLAN_TTL_MS = 10 * 60_000;
const planCache = new Map<string, { plan: string; at: number }>();

/** Bound the cache: stale entries go before new ones are refused. */
function prunePlanCache(): void {
  if (planCache.size < 5_000) return;
  const cutoff = Date.now() - PLAN_TTL_MS;
  for (const [ownerId, entry] of planCache) {
    if (entry.at < cutoff) planCache.delete(ownerId);
  }
  // Still full of live entries: the oldest half goes regardless.
  if (planCache.size >= 5_000) {
    const oldest = [...planCache.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [ownerId] of oldest.slice(0, Math.floor(oldest.length / 2))) {
      planCache.delete(ownerId);
    }
  }
}

/** Record the plan a reserve just answered with, for the run's model tier. */
export function rememberPlanForOwner(ownerId: string, planCode: string | undefined): void {
  if (!ownerId.startsWith('user:') || !planCode) return;
  planCache.set(ownerId, { plan: planCode, at: Date.now() });
  prunePlanCache();
}

async function fetchPlan(clerkUserId: string): Promise<string | null> {
  const assertion = await mintAssertion(clerkUserId);
  const response = await fetch(`${apiBase()}/api/quota/class`, {
    headers: { authorization: `Bearer ${assertion}` },
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as { planCode?: unknown } | null;
  return typeof body?.planCode === 'string' ? body.planCode : null;
}

/** The owner's plan code, or null when it cannot be read. */
export async function planForOwner(ownerId: string): Promise<string | null> {
  if (!ownerId.startsWith('user:')) return null;
  const hit = planCache.get(ownerId);
  if (hit && Date.now() - hit.at < PLAN_TTL_MS) return hit.plan;

  const clerkUserId = ownerId.slice('user:'.length);
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(clerkUserId)) return null;
  try {
    const plan = await fetchPlan(clerkUserId);
    if (plan) {
      planCache.set(ownerId, { plan, at: Date.now() });
      prunePlanCache();
    }
    return plan;
  } catch (error) {
    log.warn(`Plan lookup for ${ownerId} failed:`, error);
    return null;
  }
}
