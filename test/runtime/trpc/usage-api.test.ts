import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import type { RuntimeTaskSessionSummary, RuntimeTaskUsage } from "../../../src/core/api-contract";
import { usageIngestRequestSchema } from "../../../src/core/api-contract";
import { runtimeLogger } from "../../../src/server/runtime-logger";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { createUsageApi } from "../../../src/trpc/usage-api";

function createSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "running",
		agentId: "codex",
		workspacePath: "/tmp/worktree",
		pid: 1234,
		startedAt: Date.now(),
		updatedAt: Date.now(),
		lastOutputAt: Date.now(),
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		usage: null,
		...overrides,
	};
}

function createUsage(overrides: Partial<RuntimeTaskUsage> = {}): RuntimeTaskUsage {
	return {
		inputTokens: 100,
		outputTokens: 50,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalCost: 0.001,
		costSource: "catalog",
		modelId: "gpt-5",
		lastUpdatedAt: 1_000,
		...overrides,
	};
}

describe("createUsageApi.ingest", () => {
	beforeEach(() => {
		runtimeLogger.resetForTesting();
	});

	it("returns ok and merges usage into the session summary on first emit", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary()),
			applyTaskUsage: vi.fn(() => createSummary({ usage: createUsage() })),
		} as unknown as TerminalSessionManager;

		const api = createUsageApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			source: "codex",
			modelId: "fake-unknown-model",
			inputTokens: 100,
			outputTokens: 50,
		});

		expect(response).toEqual({ ok: true });
		expect(manager.applyTaskUsage).toHaveBeenCalledTimes(1);
		const calledWith = (manager.applyTaskUsage as ReturnType<typeof vi.fn>).mock.calls[0];
		expect(calledWith[0]).toBe("task-1");
		expect(calledWith[1]).toMatchObject({
			inputTokens: 100,
			outputTokens: 50,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			modelId: "fake-unknown-model",
			// Catalog miss → totalCost=null, costSource="unknown".
			totalCost: null,
			costSource: "unknown",
		});
	});

	it("returns ok=false when the workspace cannot be resolved", async () => {
		const api = createUsageApi({
			getWorkspacePathById: vi.fn(() => null),
			ensureTerminalManagerForWorkspace: vi.fn(async () => {
				throw new Error("should not be called");
			}),
		});

		// loadWorkspaceContextById returns null for unknown workspaces in test env.
		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "missing-workspace",
			source: "codex",
			modelId: null,
			inputTokens: 1,
			outputTokens: 1,
		});

		expect(response.ok).toBe(false);
		expect(response.error).toMatch(/missing-workspace/);
	});

	it("returns ok=false when the task is not found in the workspace", async () => {
		const manager = {
			getSummary: vi.fn(() => null),
			applyTaskUsage: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createUsageApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
		});

		const response = await api.ingest({
			taskId: "missing-task",
			workspaceId: "workspace-1",
			source: "codex",
			modelId: null,
			inputTokens: 1,
			outputTokens: 1,
		});

		expect(response.ok).toBe(false);
		expect(response.error).toMatch(/missing-task/);
		expect(manager.applyTaskUsage).not.toHaveBeenCalled();
	});
});

describe("usageIngestRequestSchema (route input refinement)", () => {
	it("rejects reserved costSource values: 'third-party'", () => {
		const result = usageIngestRequestSchema.safeParse({
			taskId: "task-1",
			workspaceId: "workspace-1",
			source: "codex",
			modelId: "gpt-5",
			inputTokens: 100,
			outputTokens: 50,
			costSource: "third-party",
		});
		expect(result.success).toBe(false);
	});

	it("rejects reserved costSource values: 'hub-billing'", () => {
		const result = usageIngestRequestSchema.safeParse({
			taskId: "task-1",
			workspaceId: "workspace-1",
			source: "codex",
			modelId: null,
			inputTokens: 100,
			outputTokens: 50,
			costSource: "hub-billing",
		});
		expect(result.success).toBe(false);
	});

	it("rejects path-traversal taskId values", () => {
		const result = usageIngestRequestSchema.safeParse({
			taskId: "../../../etc/passwd",
			workspaceId: "workspace-1",
			source: "codex",
			modelId: null,
			inputTokens: 1,
			outputTokens: 1,
		});
		expect(result.success).toBe(false);
	});

	it("rejects path-traversal workspaceId values", () => {
		const result = usageIngestRequestSchema.safeParse({
			taskId: "task-1",
			workspaceId: "../../../etc/passwd",
			source: "codex",
			modelId: null,
			inputTokens: 1,
			outputTokens: 1,
		});
		expect(result.success).toBe(false);
	});

	it("accepts the minimal valid payload", () => {
		const result = usageIngestRequestSchema.safeParse({
			taskId: "task-1",
			workspaceId: "workspace-1",
			source: "codex",
			modelId: null,
			inputTokens: 1,
			outputTokens: 1,
		});
		expect(result.success).toBe(true);
	});
});

describe("TerminalSessionManager.applyTaskUsage", () => {
	beforeEach(() => {
		runtimeLogger.resetForTesting();
	});

	function setupManager(taskId = "task-1") {
		const manager = new TerminalSessionManager();
		// Hydrate a known summary so applyTaskUsage has a concrete entry to mutate.
		manager.hydrateFromRecord({
			[taskId]: createSummary({ taskId, state: "running" }),
		});
		const broadcastSpy = vi.fn();
		manager.onSummary(broadcastSpy);
		return { manager, broadcastSpy };
	}

	it("returns null for an unknown taskId (no entry)", () => {
		const manager = new TerminalSessionManager();
		const result = manager.applyTaskUsage("missing", createUsage());
		expect(result).toBeNull();
	});

	it("emits exactly once for two back-to-back identical totals (no-op short-circuit)", async () => {
		const { manager, broadcastSpy } = setupManager();
		const usage = createUsage();

		await Promise.all([
			Promise.resolve().then(() => manager.applyTaskUsage("task-1", usage)),
			Promise.resolve().then(() => manager.applyTaskUsage("task-1", usage)),
		]);

		expect(broadcastSpy).toHaveBeenCalledTimes(1);
	});

	it("returns the existing summary (NOT null/undefined) on no-op identical re-emission", () => {
		const { manager } = setupManager();
		const usage = createUsage();
		manager.applyTaskUsage("task-1", usage);

		const result = manager.applyTaskUsage("task-1", usage);

		expect(result).not.toBeNull();
		expect(result).not.toBeUndefined();
		expect(result?.usage).toEqual(usage);
	});

	it("does NOT emit when only lastUpdatedAt changes (excluded from didChange)", () => {
		const { manager, broadcastSpy } = setupManager();
		const baseUsage = createUsage({ lastUpdatedAt: 1_000 });
		manager.applyTaskUsage("task-1", baseUsage);
		broadcastSpy.mockClear();

		manager.applyTaskUsage("task-1", { ...baseUsage, lastUpdatedAt: 2_000 });

		expect(broadcastSpy).not.toHaveBeenCalled();
	});

	it("emits when only modelId changes (tooltip text changes)", () => {
		const { manager, broadcastSpy } = setupManager();
		const baseUsage = createUsage({ modelId: "gpt-5" });
		manager.applyTaskUsage("task-1", baseUsage);
		broadcastSpy.mockClear();

		manager.applyTaskUsage("task-1", { ...baseUsage, modelId: "gpt-5-mini" });

		expect(broadcastSpy).toHaveBeenCalledTimes(1);
	});

	it("emits when costSource transitions 'unknown' → 'catalog' with identical tokens", () => {
		const { manager, broadcastSpy } = setupManager();
		const baseUsage = createUsage({ costSource: "unknown", totalCost: null });
		manager.applyTaskUsage("task-1", baseUsage);
		broadcastSpy.mockClear();

		manager.applyTaskUsage("task-1", { ...baseUsage, costSource: "catalog", totalCost: 0.05 });

		expect(broadcastSpy).toHaveBeenCalledTimes(1);
	});

	it("emits when costSource regresses 'catalog' → 'unknown' (no cost regression)", () => {
		// Defensive test: catalog support deleted between emits, but cost stays equal
		// (both null). Without the equal-cost constraint the monotonic-skip guard
		// would correctly suppress a 0.05 → null transition; this test pins the
		// no-op short-circuit's costSource sensitivity instead.
		const { manager, broadcastSpy } = setupManager();
		const baseUsage = createUsage({ costSource: "catalog", totalCost: null });
		manager.applyTaskUsage("task-1", baseUsage);
		broadcastSpy.mockClear();

		manager.applyTaskUsage("task-1", { ...baseUsage, costSource: "unknown" });

		expect(broadcastSpy).toHaveBeenCalledTimes(1);
	});

	it("no-signal entry guard: all-zero tokens + null cost is a no-op", () => {
		const { manager, broadcastSpy } = setupManager();

		const result = manager.applyTaskUsage(
			"task-1",
			createUsage({
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalCost: null,
			}),
		);

		expect(result).not.toBeNull();
		expect(result?.usage).toBeNull();
		expect(broadcastSpy).not.toHaveBeenCalled();
	});

	it("no-signal entry guard: all-zero tokens + zero cost is a no-op", () => {
		const { manager, broadcastSpy } = setupManager();

		manager.applyTaskUsage(
			"task-1",
			createUsage({
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalCost: 0,
			}),
		);

		expect(broadcastSpy).not.toHaveBeenCalled();
	});

	it("monotonic-skip guard: Codex regression keeps previous + emits warnOnce('usage.regress')", () => {
		const { manager, broadcastSpy } = setupManager();
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const previousUsage = createUsage({ totalCost: 0.5 });
		manager.applyTaskUsage("task-1", previousUsage);
		broadcastSpy.mockClear();
		stderrSpy.mockClear();

		const result = manager.applyTaskUsage("task-1", createUsage({ totalCost: 0.3 }));

		// Existing summary's usage is preserved (cumulative-replace contract).
		expect(result?.usage?.totalCost).toBe(0.5);
		expect(broadcastSpy).not.toHaveBeenCalled();
		// warnOnce fires (sink: stderr).
		expect(stderrSpy).toHaveBeenCalledTimes(1);
		expect(stderrSpy.mock.calls[0][0]).toMatch(/usage\.regress/);
		stderrSpy.mockRestore();
	});

	it("monotonic-skip guard: null → 0 totalCost is NOT a regression (?? 0 normalization)", () => {
		const { manager, broadcastSpy } = setupManager();
		const previousUsage = createUsage({ totalCost: null });
		manager.applyTaskUsage("task-1", previousUsage);
		broadcastSpy.mockClear();

		// Emits because totalCost null → 0 differs under strict ===, but is NOT a regression.
		const result = manager.applyTaskUsage("task-1", createUsage({ totalCost: 0 }));

		expect(result?.usage?.totalCost).toBe(0);
		expect(broadcastSpy).toHaveBeenCalledTimes(1);
	});

	it("type-level: applyTaskUsage return is NOT a Promise (synchronous-only invariant)", () => {
		expectTypeOf<ReturnType<TerminalSessionManager["applyTaskUsage"]>>().not.toMatchTypeOf<Promise<unknown>>();
	});
});
