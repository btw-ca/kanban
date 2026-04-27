// Single source of truth for task-session summary construction and the
// per-task usage cumulative-replace contract.
//
// The cumulative-replace contract has TWO physical sites by necessity:
//   - SHAPE site: `buildRuntimeTaskUsageFromAccumulator` — owns the
//     field-by-field mapping from accumulator/route-input to schema, plus
//     the `totalCost > 0 ? totalCost : null` decision. Every
//     `RuntimeTaskUsage` produced anywhere in the codebase passes through
//     this function.
//   - MUTATION site: `replaceTaskUsage` — used by the Codex/Claude paths
//     (via `TerminalSessionManager.applyTaskUsage`) to swap the new usage
//     into the summary. The Cline emit-summary path uses `updateSummary`'s
//     spread instead, which still wholesale-replaces the top-level `usage`
//     field; the SHAPE site is what pins the contract there.
//
// Never accumulate or field-by-field merge into existing `summary.usage`.
// That breaks watcher-restart re-emission, dual-parser overlap, and
// out-of-order Codex deliveries — all of which depend on cumulative-replace
// being safe by construction.
import type { ClineSdkSessionAccumulatedUsage } from "../cline-sdk/sdk-runtime-boundary";
import type { RuntimeAgentId, RuntimeTaskSessionSummary, RuntimeTaskUsage } from "./api-contract";

/**
 * Construct a default `RuntimeTaskSessionSummary`. Single source of truth —
 * the `{ taskId, agentId }` object signature is load-bearing: any caller
 * missed during a future rename surfaces at typecheck time.
 *
 * `mode` and `usage` are always `null` here. Callers that need to set
 * `agentId` to `"cline"` (or any other non-null value) pass it via the
 * `agentId` field; pass `null` if unknown at construction time.
 */
export function createDefaultSummary({
	taskId,
	agentId,
}: {
	taskId: string;
	agentId: RuntimeAgentId | null;
}): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "idle",
		mode: null,
		agentId,
		workspacePath: null,
		pid: null,
		startedAt: null,
		updatedAt: Date.now(),
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		usage: null,
	};
}

/**
 * SHAPE site (single physical site for the cumulative-totals → schema
 * mapping). Every `RuntimeTaskUsage` produced anywhere in the codebase
 * passes through this function. Owns field-by-field mapping from
 * accumulator/route-input to schema, including the
 * `acc.totalCost > 0 ? acc.totalCost : null` decision for the Cline path
 * (`> 0`, not `!= null`: `SessionAccumulatedUsage.totalCost` is statically
 * `number`, so `!= null` is dead code; `> 0` correctly distinguishes
 * "agent reported actual cost" from "agent reported zero, fall back to
 * tokens-only badge").
 *
 * The cumulative-replace contract begins here — values you build with this
 * helper represent the cumulative absolute totals at the moment of call,
 * not deltas.
 */
export function buildRuntimeTaskUsageFromAccumulator(
	acc: ClineSdkSessionAccumulatedUsage,
	modelId: string | null,
	costSource: RuntimeTaskUsage["costSource"],
): RuntimeTaskUsage {
	return {
		inputTokens: acc.inputTokens,
		outputTokens: acc.outputTokens,
		cacheReadTokens: acc.cacheReadTokens,
		cacheWriteTokens: acc.cacheWriteTokens,
		totalCost: acc.totalCost > 0 ? acc.totalCost : null,
		costSource,
		modelId,
		lastUpdatedAt: Date.now(),
	};
}

/**
 * MUTATION site (used by `applyTaskUsage` on the Codex / Claude paths).
 * Cumulative-replace contract: callers pass cumulative absolute totals;
 * this helper REPLACES `summary.usage` wholesale — never accumulates or
 * merges field-by-field. This is what makes watcher-restart re-emission,
 * dual-parser overlap, and out-of-order Codex deliveries safe by
 * construction. If you find yourself merging field-by-field, you're
 * breaking the contract — stop.
 *
 * The `usage` argument is shallow-cloned defensively so callers cannot
 * corrupt the stored summary by mutating their input afterwards. The
 * `RuntimeTaskUsage` shape only contains primitives, so a one-level
 * spread is sufficient.
 */
export function replaceTaskUsage(
	summary: RuntimeTaskSessionSummary,
	usage: RuntimeTaskUsage,
): RuntimeTaskSessionSummary {
	return { ...summary, usage: { ...usage }, updatedAt: Date.now() };
}
