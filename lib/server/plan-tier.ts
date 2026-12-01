import { attachedModelFallback, attachModelFallback } from '@/lib/ai/model-fallbacks';
import { getModel, getProvider, isProviderKeyRequired, parseModelString } from '@/lib/ai/providers';
import { fetchWithRedirectValidation } from '@/lib/server/fetch-with-redirect-validation';
import { planForOwner } from '@/lib/server/darsak-quota';
import type { ResolvedModel } from '@/lib/server/resolve-model';
import { resolveApiKey, resolveBaseUrl, resolveProxy } from '@/lib/server/provider-config';
import { createLogger } from '@/lib/logger';

/**
 * The model tier the student's plan unlocks.
 *
 * Every plan runs its own model: free→0, basic→1, pro→2, ultra→3 along
 * `DARSAK_MODEL_TIERS` (cheapest first; `OPENROUTER_MODELS` when that is not
 * set — the same ordered list the Darsak API routes with). The engine stays
 * provider-neutral: this is the host's own policy, applied to a run's models
 * after the ordinary slot resolution (`lib/server/generation/run/services.ts`
 * `stageModel`), never inside a shared layer.
 *
 * Every failure keeps the model the configuration resolved — an unknown plan,
 * an unreachable quota API, a tier model this deployment cannot build. Quota
 * has already refused a start it may not take, so a tier that cannot be read
 * costs at most the configured model, never a lecture.
 */

const log = createLogger('PlanTier');

/** Swaps already logged, so a run's scenes do not repeat one line each. */
const loggedSwaps = new Set<string>();

/** Plans cheapest first; the index along the list is the tier. */
const PLAN_ORDER = ['free', 'basic', 'pro', 'ultra'] as const;

/** Default provider for entries written as a bare model id. */
const DEFAULT_TIER_PROVIDER = 'openrouter';

function splitList(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * The tier models, cheapest first. `DARSAK_MODEL_TIERS` names them
 * (`provider:model`, or a bare id for `openrouter`); `OPENROUTER_MODELS` is
 * the fallback so this deployment needs no new variable.
 */
export function planTierModels(): string[] {
  const raw = process.env.DARSAK_MODEL_TIERS || process.env.OPENROUTER_MODELS || '';
  return splitList(raw).map((entry) =>
    entry.includes(':') ? entry : `${DEFAULT_TIER_PROVIDER}:${entry}`,
  );
}

/** Which tier a plan gets: unknown plans are the cheapest (free). */
export function planTierIndex(planCode: string | null): number {
  const index = planCode ? PLAN_ORDER.indexOf(planCode as (typeof PLAN_ORDER)[number]) : -1;
  return index < 0 ? 0 : index;
}

/** The model string a known plan runs, or null when no tier list is configured. */
export function tierModelForPlan(planCode: string): string | null {
  const tiers = planTierModels();
  if (tiers.length === 0) return null;
  return tiers[Math.min(planTierIndex(planCode), tiers.length - 1)];
}

/**
 * The model string `ownerId`'s plan runs, or null when there is no tier list
 * or the plan cannot be read — a plan nobody could verify changes nothing.
 */
export async function planTierModelFor(ownerId: string): Promise<string | null> {
  if (planTierModels().length === 0) return null;
  const plan = await planForOwner(ownerId);
  return plan ? tierModelForPlan(plan) : null;
}

/**
 * The resolved model swapped for the plan's tier model, or null when the tier
 * does not apply (no list, no plan, the same model, or a tier this
 * deployment cannot build — logged once per distinct reason).
 */
export async function applyPlanTier(
  ownerId: string,
  resolved: ResolvedModel,
): Promise<ResolvedModel | null> {
  const tier = await planTierModelFor(ownerId);
  if (!tier || tier === resolved.modelString) return null;

  const { providerId, modelId } = parseModelString(tier);
  if (!getProvider(providerId)) {
    log.warn(`Plan tier ${tier} names an unknown provider; keeping ${resolved.modelString}`);
    return null;
  }
  const apiKey = resolveApiKey(providerId);
  if (!apiKey && isProviderKeyRequired(providerId)) {
    log.warn(`Plan tier ${tier} has no server key; keeping ${resolved.modelString}`);
    return null;
  }

  try {
    const { model, modelInfo } = getModel({
      providerId,
      modelId,
      apiKey,
      baseUrl: resolveBaseUrl(providerId),
      proxy: resolveProxy(providerId),
      fetchImpl: fetchWithRedirectValidation,
    });
    // The slot's retry model belongs to the run either way.
    const fallback = attachedModelFallback(resolved.model);
    if (fallback) attachModelFallback(model, fallback);
    const swap = `${resolved.modelString} → ${tier}`;
    if (!loggedSwaps.has(swap)) {
      if (loggedSwaps.size > 1_000) loggedSwaps.clear();
      loggedSwaps.add(swap);
      log.info(`Plan tier: ${swap}`);
    }
    return {
      ...resolved,
      model,
      modelInfo,
      modelString: tier,
      providerId,
      modelId,
      // The tier runs on the server's own credential and endpoint for its
      // provider, whatever the configuration resolved for the stage.
      apiKey,
      baseUrl: resolveBaseUrl(providerId),
    };
  } catch (error) {
    log.warn(`Plan tier ${tier} could not be built; keeping ${resolved.modelString}:`, error);
    return null;
  }
}
