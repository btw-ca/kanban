// tRPC route for ingesting per-task usage / cost from out-of-process agents
// (Codex rollouts, Claude Code transcripts). Sibling to `hooks.ingest`:
// same callers (hook subprocesses), same auth/timeout pattern, same
// client-construction reuse.
//
// Cline reports usage in-process via the SDK event stream and bypasses this
// route entirely (`cline-event-adapter.ts` calls `emitSummary` directly).

import { computeUsdFromTokens, resolveCatalogPricing } from "../cline-sdk/usage-pricing";
import type { RuntimeTaskSessionSummary, RuntimeUsageIngestResponse } from "../core/api-contract";
import { parseUsageIngestRequest } from "../core/api-validation";
import { buildRuntimeTaskUsageFromAccumulator } from "../core/runtime-task-session-summary";
import { runtimeLogger } from "../server/runtime-logger";
import { loadWorkspaceContextById } from "../state/workspace-state";
import type { TerminalSessionManager } from "../terminal/session-manager";
import type { RuntimeTrpcContext } from "./app-router";

export interface CreateUsageApiDependencies {
	getWorkspacePathById: (workspaceId: string) => string | null;
	ensureTerminalManagerForWorkspace: (workspaceId: string, repoPath: string) => Promise<TerminalSessionManager>;
}

export function createUsageApi(deps: CreateUsageApiDependencies): RuntimeTrpcContext["usageApi"] {
	return {
		ingest: async (input) => {
			try {
				// Zod input has already validated taskId / workspaceId allowlist and
				// rejected reserved costSource values; parseUsageIngestRequest is a
				// belt-and-suspenders re-validation for callers that bypass tRPC.
				const body = parseUsageIngestRequest(input);
				const { taskId, workspaceId, source, modelId } = body;
				const cacheReadTokens = body.cacheReadTokens ?? 0;
				const cacheWriteTokens = body.cacheWriteTokens ?? 0;

				const knownWorkspacePath = deps.getWorkspacePathById(workspaceId);
				const workspaceContext = knownWorkspacePath ? null : await loadWorkspaceContextById(workspaceId);
				const workspacePath = knownWorkspacePath ?? workspaceContext?.repoPath ?? null;
				if (!workspacePath) {
					return {
						ok: false,
						error: `Workspace "${workspaceId}" not found`,
					} satisfies RuntimeUsageIngestResponse;
				}

				const manager = await deps.ensureTerminalManagerForWorkspace(workspaceId, workspacePath);
				const summary = manager.getSummary(taskId);
				if (!summary) {
					return {
						ok: false,
						error: `Task "${taskId}" not found in workspace "${workspaceId}"`,
					} satisfies RuntimeUsageIngestResponse;
				}

				// Pricing resolution lives HERE (in the async route handler), NOT
				// inside `applyTaskUsage` — that method is synchronous-only by design.
				const pricing = modelId ? resolveCatalogPricing(source, modelId) : null;
				const totalCost = computeUsdFromTokens(pricing, {
					inputTokens: body.inputTokens,
					outputTokens: body.outputTokens,
					cacheReadTokens,
					cacheWriteTokens,
				});

				if (modelId && pricing == null) {
					runtimeLogger.warnOnce("usage.catalog-miss", { source, modelId });
				}

				// costSource: 'catalog' iff pricing resolved AND non-zero cost.
				// 'unknown' otherwise — caller-provided 'agent' is for the Cline
				// in-process path which doesn't traverse this route. Reserved
				// values are rejected at the schema boundary upstream.
				const costSource: "catalog" | "unknown" =
					pricing != null && totalCost != null && totalCost > 0 ? "catalog" : "unknown";

				const usage = buildRuntimeTaskUsageFromAccumulator(
					{
						inputTokens: body.inputTokens,
						outputTokens: body.outputTokens,
						cacheReadTokens,
						cacheWriteTokens,
						// `buildRuntimeTaskUsageFromAccumulator` decides null-vs-value via
						// `> 0`, so passing `null` as 0 is structurally equivalent.
						totalCost: totalCost ?? 0,
					},
					modelId,
					costSource,
				);

				const updated: RuntimeTaskSessionSummary | null = manager.applyTaskUsage(taskId, usage);
				if (!updated) {
					return {
						ok: false,
						error: `Task "${taskId}" not found in workspace "${workspaceId}"`,
					} satisfies RuntimeUsageIngestResponse;
				}

				return { ok: true } satisfies RuntimeUsageIngestResponse;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, error: message } satisfies RuntimeUsageIngestResponse;
			}
		},
	};
}
