import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The monthly lecture quota admission (`lib/server/darsak-quota`): what a
 * start is allowed to do when the Darsak API answers, refuses, or is down.
 * The route keeps no quota logic of its own, so these decisions are what the
 * two start routes enforce.
 */

const SECRET = 'x'.repeat(48);

type QuotaModule = typeof import('@/lib/server/darsak-quota');

/** A fresh module per test: `REQUIRE_REGISTERED_USER` is read at load time. */
async function load(env: Record<string, string> = {}): Promise<QuotaModule> {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv('DARSAK_HOST_JWT_SECRET', SECRET);
  vi.stubEnv('DARSAK_API_URL', 'https://api.test');
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return import('@/lib/server/darsak-quota');
}

function answer(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('admitClassStart', () => {
  it('refuses an owner that is no Darsak account while the gate is on', async () => {
    const { admitClassStart } = await load({ REQUIRE_REGISTERED_USER: 'true' });

    const admission = await admitClassStart('anon:00000000-0000-0000-0000-000000000000');

    expect(admission.allowed).toBe(false);
    if (admission.allowed) throw new Error('expected a refusal');
    expect(admission.refusal.status).toBe(403);
    expect(admission.refusal.code).toBe('PLAN_REQUIRED');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lets a non-Darsak owner through when the gate is off (local, self-hosted)', async () => {
    const { admitClassStart } = await load({ REQUIRE_REGISTERED_USER: 'false' });

    const admission = await admitClassStart('anon:00000000-0000-0000-0000-000000000000');

    expect(admission).toEqual({ allowed: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('holds a slot for a registered student', async () => {
    const { admitClassStart } = await load({ REQUIRE_REGISTERED_USER: 'true' });
    fetchMock.mockResolvedValue(
      answer(200, {
        reservationId: '656565656565656565656565',
        planCode: 'basic',
        limit: 10,
        used: 3,
      }),
    );

    const admission = await admitClassStart('user:user_2abc');

    expect(admission).toEqual({
      allowed: true,
      grant: { clerkUserId: 'user_2abc', reservationId: '656565656565656565656565' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      authorization: expect.stringMatching(/^Bearer\s+[\w-]+\.[\w-]+\.[\w-]+$/),
    });
  });

  it('answers 429 with the plan limit once the month is spent', async () => {
    const { admitClassStart } = await load({ REQUIRE_REGISTERED_USER: 'true' });
    fetchMock.mockResolvedValue(
      answer(429, {
        error: 'MONTHLY_QUOTA_EXCEEDED',
        planCode: 'basic',
        limit: 10,
        used: 10,
        periodKey: '2026-12',
      }),
    );

    const admission = await admitClassStart('user:user_2abc');

    expect(admission.allowed).toBe(false);
    if (admission.allowed) throw new Error('expected a refusal');
    expect(admission.refusal.status).toBe(429);
    expect(admission.refusal.code).toBe('MONTHLY_QUOTA_EXCEEDED');
    expect(admission.refusal.message).toContain('حد محاضراتك الشهرية');
    expect(admission.refusal.message).toContain('10 محاضرات');
    // An answered refusal is final: no second call.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('answers 429 with a Retry-After past the fair-use burst', async () => {
    const { admitClassStart } = await load({ REQUIRE_REGISTERED_USER: 'true' });
    fetchMock.mockResolvedValue(
      answer(429, { error: 'RATE_LIMITED', retryAfterSeconds: 42 }),
    );

    const admission = await admitClassStart('user:user_2abc');

    expect(admission.allowed).toBe(false);
    if (admission.allowed) throw new Error('expected a refusal');
    expect(admission.refusal.status).toBe(429);
    expect(admission.refusal.code).toBe('RATE_LIMITED');
    expect(admission.refusal.headers).toContainEqual(['retry-after', '42']);
  });

  it('fails closed when the Darsak API cannot be reached', async () => {
    const { admitClassStart } = await load({ REQUIRE_REGISTERED_USER: 'true' });
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    const admission = await admitClassStart('user:user_2abc');

    expect(admission.allowed).toBe(false);
    if (admission.allowed) throw new Error('expected a refusal');
    expect(admission.refusal.status).toBe(503);
    expect(admission.refusal.code).toBe('QUOTA_UNAVAILABLE');
    // One retry: the first call is usually what wakes a sleeping dyno.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails closed when the shared secret is missing', async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('DARSAK_API_URL', 'https://api.test');
    vi.stubEnv('REQUIRE_REGISTERED_USER', 'true');
    const { admitClassStart } = await import('@/lib/server/darsak-quota');

    const admission = await admitClassStart('user:user_2abc');

    expect(admission.allowed).toBe(false);
    if (admission.allowed) throw new Error('expected a refusal');
    expect(admission.refusal.code).toBe('QUOTA_UNAVAILABLE');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses an owner whose id carries no Clerk subject', async () => {
    const { admitClassStart } = await load({ REQUIRE_REGISTERED_USER: 'true' });

    const admission = await admitClassStart('user:not/a/clerk/id');

    expect(admission.allowed).toBe(false);
    if (admission.allowed) throw new Error('expected a refusal');
    expect(admission.refusal.code).toBe('PLAN_REQUIRED');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('settleClassStart', () => {
  it('consumes the held slot once the run started', async () => {
    const { admitClassStart, settleClassStart } = await load({ REQUIRE_REGISTERED_USER: 'true' });
    fetchMock.mockResolvedValue(
      answer(200, { reservationId: '656565656565656565656565', planCode: 'free', limit: 1, used: 1 }),
    );
    const admission = await admitClassStart('user:user_2abc');
    if (!admission.allowed) throw new Error('expected an admission');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(answer(200, { ok: true }));

    settleClassStart(admission.grant, 'consume');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(init.body)).toContain('"phase":"consume"');
  });

  it('never throws when the settle itself fails', async () => {
    const { admitClassStart, settleClassStart } = await load({ REQUIRE_REGISTERED_USER: 'true' });
    fetchMock.mockResolvedValue(
      answer(200, { reservationId: '656565656565656565656565', planCode: 'free', limit: 1, used: 1 }),
    );
    const admission = await admitClassStart('user:user_2abc');
    if (!admission.allowed) throw new Error('expected an admission');
    fetchMock.mockRejectedValue(new Error('gone'));

    expect(() => settleClassStart(admission.grant, 'release')).not.toThrow();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it('does nothing without a grant', async () => {
    const { settleClassStart } = await load({ REQUIRE_REGISTERED_USER: 'true' });

    settleClassStart(undefined, 'consume');
    await Promise.resolve();

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
