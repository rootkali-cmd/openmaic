import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { planForOwner } from '@/lib/server/darsak-quota';
import { applyPlanTier, planTierIndex, planTierModels, planTierModelFor, tierModelForPlan } from '@/lib/server/plan-tier';
import type { ResolvedModel } from '@/lib/server/resolve-model';

/**
 * The plan → model tier policy (lib/server/plan-tier): which model a plan may
 * run, and what happens when the tier cannot be applied (nothing does — the
 * configuration's model stays).
 */

vi.mock('@/lib/server/darsak-quota', () => ({ planForOwner: vi.fn() }));

const TIERS = 'openrouter:cheap,openrouter:mid,openrouter:pro,openrouter:best';

function resolvedWith(modelString: string): ResolvedModel {
  const [providerId, modelId] = modelString.split(':');
  return {
    model: { modelId } as unknown as ResolvedModel['model'],
    modelInfo: {} as ResolvedModel['modelInfo'],
    modelString,
    providerId,
    modelId,
    apiKey: 'sk-configured',
    serverManaged: true,
  };
}

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('DARSAK_MODEL_TIERS', TIERS);
  vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
  vi.mocked(planForOwner).mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('planTierModels', () => {
  it('reads the tier list cheapest first, prefixing bare ids with openrouter', () => {
    vi.stubEnv('DARSAK_MODEL_TIERS', 'a/b,c/d, openrouter:e/f');
    expect(planTierModels()).toEqual(['openrouter:a/b', 'openrouter:c/d', 'openrouter:e/f']);
  });

  it('falls back to OPENROUTER_MODELS, the list the API routes with', () => {
    vi.stubEnv('DARSAK_MODEL_TIERS', '');
    vi.stubEnv('OPENROUTER_MODELS', 'x/y,z/w');
    expect(planTierModels()).toEqual(['openrouter:x/y', 'openrouter:z/w']);
  });

  it('answers nothing without any list: no tier policy, no clamping', () => {
    vi.stubEnv('DARSAK_MODEL_TIERS', '');
    vi.stubEnv('OPENROUTER_MODELS', '');
    expect(planTierModels()).toEqual([]);
  });
});

describe('planTierIndex', () => {
  it('maps free/basic/pro/ultra onto 0/1/2/3', () => {
    expect(planTierIndex('free')).toBe(0);
    expect(planTierIndex('basic')).toBe(1);
    expect(planTierIndex('pro')).toBe(2);
    expect(planTierIndex('ultra')).toBe(3);
  });

  it('treats an unknown or missing plan as the cheapest', () => {
    expect(planTierIndex('enterprise')).toBe(0);
    expect(planTierIndex(null)).toBe(0);
  });
});

describe('tierModelForPlan', () => {
  it('clamps a plan past the end of the list to the last tier', () => {
    vi.stubEnv('DARSAK_MODEL_TIERS', 'openrouter:cheap,openrouter:best');
    expect(tierModelForPlan('ultra')).toBe('openrouter:best');
    expect(tierModelForPlan('free')).toBe('openrouter:cheap');
  });

  it('answers null when no tier list is configured', () => {
    vi.stubEnv('DARSAK_MODEL_TIERS', '');
    vi.stubEnv('OPENROUTER_MODELS', '');
    expect(tierModelForPlan('free')).toBeNull();
  });
});

describe('planTierModelFor', () => {
  it('answers the tier of the plan it could read', async () => {
    vi.mocked(planForOwner).mockResolvedValue('basic');

    expect(await planTierModelFor('user:user_1')).toBe('openrouter:mid');
  });

  it('answers null when the plan cannot be read — never a silent downgrade', async () => {
    vi.mocked(planForOwner).mockResolvedValue(null);

    expect(await planTierModelFor('user:user_1')).toBeNull();
  });
});

describe('applyPlanTier', () => {
  it('swaps the resolved model for the plan’s tier', async () => {
    vi.mocked(planForOwner).mockResolvedValue('free');

    const tier = await applyPlanTier('user:user_1', resolvedWith('openrouter:mid'));

    expect(tier?.modelString).toBe('openrouter:cheap');
    expect(tier?.providerId).toBe('openrouter');
    expect(tier?.modelId).toBe('cheap');
    // What the configuration resolved is otherwise untouched, while the tier
    // rides the server's own credential for its provider.
    expect(tier?.apiKey).toBe('sk-test');
    expect(tier?.serverManaged).toBe(true);
  });

  it('leaves the model alone when the plan already runs its tier', async () => {
    vi.mocked(planForOwner).mockResolvedValue('ultra');

    expect(await applyPlanTier('user:user_1', resolvedWith('openrouter:best'))).toBeNull();
  });

  it('leaves the model alone when the plan cannot be read', async () => {
    vi.mocked(planForOwner).mockResolvedValue(null);

    expect(await applyPlanTier('user:user_1', resolvedWith('openrouter:best'))).toBeNull();
  });

  it('leaves the model alone when the tier names an unknown provider', async () => {
    vi.mocked(planForOwner).mockResolvedValue('free');
    vi.stubEnv('DARSAK_MODEL_TIERS', 'nope:model-x');

    expect(await applyPlanTier('user:user_1', resolvedWith('openrouter:mid'))).toBeNull();
  });

  it('leaves the model alone when no tier list is configured', async () => {
    vi.stubEnv('DARSAK_MODEL_TIERS', '');
    vi.stubEnv('OPENROUTER_MODELS', '');
    vi.mocked(planForOwner).mockResolvedValue('free');

    expect(await applyPlanTier('user:user_1', resolvedWith('openrouter:mid'))).toBeNull();
    expect(planForOwner).not.toHaveBeenCalled();
  });
});
