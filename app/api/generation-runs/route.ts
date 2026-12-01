/**
 * Server-side course generation runs (RFC #1754 §E).
 *
 *   POST /api/generation-runs
 *     Start a run: `{ requirement, materialIds?, interactive?, taskEngine?,
 *     agents?, learnerProfile?, outlineReview?, voice? }`. No keys and no
 *     models: the owner's capability slots decide. 202 with the run's
 *     snapshot; 429 `ACTIVE_RUN_LIMIT` when the owner already has the
 *     configured number of runs in progress, or of runs waiting for their
 *     outline to be confirmed. `outlineReview` is `wait` (the default: the
 *     run waits for `confirm-outline`), `countdown` (the run confirms its
 *     outline itself after a short pause, unless `hold-outline` turned it
 *     into a `wait` run first) or `auto` (the outline is confirmed at once).
 *     A host's `authorizeStart` hook may refuse the start last, with its own
 *     status and code (`lib/server/generation-run-hooks`).
 *
 *     The plan's monthly lecture quota is checked first, before the run is
 *     created (`lib/server/darsak-quota`): 429 `MONTHLY_QUOTA_EXCEEDED` at
 *     the plan's limit (1/10/25/50 lectures a month), 429 `RATE_LIMITED` with
 *     a `Retry-After` past the fair-use burst, fail-closed 503
 *     `QUOTA_UNAVAILABLE` when the Darsak API cannot be reached, 403
 *     `PLAN_REQUIRED` for an owner that is no Darsak account while
 *     `REQUIRE_REGISTERED_USER` is on.
 *
 *   GET /api/generation-runs?active=1
 *     The owner's active runs (every state but completed and ended), for
 *     course cards, and the owner's `limits` (`maxActive` runs preparing,
 *     outlining or generating; `maxWaiting` runs waiting for confirmation),
 *     so a client can tell before uploading materials that a start would be
 *     refused.
 */
import type { NextRequest } from 'next/server';

import { apiSuccess } from '@/lib/server/api-response';
import { ownerApiError, withOwnerResponseHeaders } from '@/lib/server/agent-runtime/route-response';
import {
  MAX_START_BODY_BYTES,
  parseRunInput,
  readJsonBody,
} from '@/lib/server/generation/run/input';
import { generationRunConfig } from '@/lib/server/generation/run/config';
import { startGenerationRun, startRefusal } from '@/lib/server/generation/run/start';
import { listActiveGenerationRuns, runSnapshot } from '@/lib/server/generation/run/store';
import { admitClassStart, settleClassStart } from '@/lib/server/darsak-quota';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { createLogger } from '@/lib/logger';

const log = createLogger('GenerationRuns API');

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  return withRequestOwner(req, async (principal, responseHeaders) => {
    const { ownerId } = principal;
    const body = await readJsonBody(req, MAX_START_BODY_BYTES);
    if (!body.ok) {
      return ownerApiError('INVALID_REQUEST', body.status, body.message, responseHeaders);
    }
    const parsed = parseRunInput(body.value);
    if (!parsed.ok) return ownerApiError('INVALID_REQUEST', 400, parsed.message, responseHeaders);

    // Monthly lecture quota (1/10/25/50 by plan): hold a slot before the run
    // exists, settle it once it starts. Refusals are the Darsak API's answer
    // relayed — 429 `MONTHLY_QUOTA_EXCEEDED` at the plan's limit, 429
    // `RATE_LIMITED` with Retry-After past the burst, fail-closed 503.
    const admission = await admitClassStart(ownerId);
    if (!admission.allowed) {
      const response = ownerApiError(
        admission.refusal.code,
        admission.refusal.status,
        admission.refusal.message,
        responseHeaders,
      );
      for (const [key, value] of admission.refusal.headers ?? []) {
        response.headers.append(key, value);
      }
      return response;
    }

    try {
      const run = await startGenerationRun(ownerId, parsed.value, {
        principal,
        request: req,
        origin: 'generation-runs',
      });
      settleClassStart(admission.grant, 'consume');
      return withOwnerResponseHeaders(apiSuccess({ run: runSnapshot(run) }, 202), responseHeaders);
    } catch (error) {
      // The run never started: give the held slot back (best-effort).
      settleClassStart(admission.grant, 'release');
      const refusal = startRefusal(error);
      if (refusal) {
        const response = ownerApiError(
          refusal.code,
          refusal.status,
          refusal.message,
          responseHeaders,
        );
        for (const [key, value] of refusal.headers ?? []) response.headers.append(key, value);
        return response;
      }
      log.error('Generation run creation failed:', error);
      return ownerApiError(
        'INTERNAL_ERROR',
        500,
        'Failed to start the generation run',
        responseHeaders,
      );
    }
  });
}

export async function GET(req: NextRequest) {
  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    if (new URL(req.url).searchParams.get('active') !== '1') {
      return ownerApiError(
        'INVALID_REQUEST',
        400,
        'Only the active runs are listed: pass active=1',
        responseHeaders,
      );
    }
    const runs = await listActiveGenerationRuns(ownerId);
    const config = generationRunConfig();
    return withOwnerResponseHeaders(
      apiSuccess({
        runs: runs.map(runSnapshot),
        limits: {
          maxActive: config.maxActiveRunsPerOwner,
          maxWaiting: config.maxWaitingRunsPerOwner,
        },
      }),
      responseHeaders,
    );
  });
}
