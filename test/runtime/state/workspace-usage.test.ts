/**
 * Unit tests for the workspace-usage sidecar reader/writer/recovery in
 * `src/state/workspace-usage.ts` AND for the hydration merge / orphan-GC
 * in `src/state/workspace-state.ts`.
 *
 * Tests are unit-style (synthetic temp HOME, no git repo) — the path
 * machinery resolves through `getWorkspaceDirectoryPath`, which only
 * touches `process.env.HOME` and `os.homedir()`. We poke files into
 * those paths directly and assert observable behavior.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeTaskSessionSummary, RuntimeTaskUsage } from "../../../src/core/api-contract";
import { runtimeLogger } from "../../../src/server/runtime-logger";
import { hydrateSessionUsage } from "../../../src/state/workspace-state";
import * as workspaceUsageModule from "../../../src/state/workspace-usage";
import {
	getUsageWatermarkPath,
	getWorkspaceUsagePath,
	readWorkspaceUsage,
	recoverUsageFromWatermark,
	writeWorkspaceUsage,
} from "../../../src/state/workspace-usage";
import { createTempDir } from "../../utilities/temp-dir";

const WORKSPACE_ID = "ws-test";

function makeUsage(overrides: Partial<RuntimeTaskUsage> = {}): RuntimeTaskUsage {
	return {
		inputTokens: 10,
		outputTokens: 20,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalCost: 0.005,
		costSource: "agent",
		modelId: "claude-sonnet-4-5",
		lastUpdatedAt: 1700000000000,
		...overrides,
	};
}

let stderrSpy: ReturnType<typeof vi.spyOn>;
let warnOnceSpy: ReturnType<typeof vi.spyOn>;
let tempHome: { path: string; cleanup: () => void } | null = null;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

beforeEach(() => {
	runtimeLogger.resetForTesting();
	stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	warnOnceSpy = vi.spyOn(runtimeLogger, "warnOnce");
	tempHome = createTempDir("kanban-usage-test-");
	previousHome = process.env.HOME;
	previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = tempHome.path;
	process.env.USERPROFILE = tempHome.path;
});

afterEach(() => {
	stderrSpy.mockRestore();
	warnOnceSpy.mockRestore();
	if (previousHome === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = previousHome;
	}
	if (previousUserProfile === undefined) {
		delete process.env.USERPROFILE;
	} else {
		process.env.USERPROFILE = previousUserProfile;
	}
	tempHome?.cleanup();
	tempHome = null;
});

function getTempHomePath(): string {
	if (!tempHome) {
		throw new Error("tempHome is not initialized. Call ensureWorkspaceDir within beforeEach scope.");
	}
	return tempHome.path;
}

function ensureWorkspaceDir(): void {
	const workspaceDir = join(getTempHomePath(), ".cline", "kanban", "workspaces", WORKSPACE_ID);
	mkdirSync(workspaceDir, { recursive: true });
}

function writeRawSidecar(content: string): string {
	ensureWorkspaceDir();
	const path = getWorkspaceUsagePath(WORKSPACE_ID);
	writeFileSync(path, content, "utf8");
	return path;
}

function writeRawWatermark(taskId: string, content: string): string {
	ensureWorkspaceDir();
	const watermarksDir = join(getTempHomePath(), ".cline", "kanban", "workspaces", WORKSPACE_ID, "usage-watermarks");
	mkdirSync(watermarksDir, { recursive: true });
	const path = getUsageWatermarkPath(WORKSPACE_ID, taskId);
	writeFileSync(path, content, "utf8");
	return path;
}

describe("readWorkspaceUsage", () => {
	it("returns {} when sidecar does not exist", async () => {
		ensureWorkspaceDir();
		await expect(readWorkspaceUsage(WORKSPACE_ID)).resolves.toEqual({});
	});

	it("parses a valid sidecar file", async () => {
		writeRawSidecar(JSON.stringify({ task_a: makeUsage(), task_b: makeUsage({ inputTokens: 99 }) }));
		const result = await readWorkspaceUsage(WORKSPACE_ID);
		expect(Object.keys(result).sort()).toEqual(["task_a", "task_b"]);
		expect(result.task_a?.inputTokens).toBe(10);
		expect(result.task_b?.inputTokens).toBe(99);
	});

	it("returns {} and emits usage.schema-corruption when JSON.parse throws", async () => {
		writeRawSidecar("{not json}");
		const result = await readWorkspaceUsage(WORKSPACE_ID);
		expect(result).toEqual({});
		expect(warnOnceSpy).toHaveBeenCalledWith(
			"usage.schema-corruption",
			expect.objectContaining({ stage: "JSON.parse" }),
		);
	});

	it("preserves OTHER entries when one entry is corrupt (sidecar-level isolation)", async () => {
		// Two valid entries plus one wholly-invalid value (string instead of object).
		writeRawSidecar(
			JSON.stringify({
				good_a: makeUsage({ inputTokens: 100, modelId: "model-a" }),
				broken: "this is not an object" as unknown,
				good_b: makeUsage({ inputTokens: 200, modelId: "model-b" }),
			}),
		);
		const result = await readWorkspaceUsage(WORKSPACE_ID);
		// Per-entry isolation: good_a and good_b are preserved EXACTLY.
		expect(result.good_a?.inputTokens).toBe(100);
		expect(result.good_a?.modelId).toBe("model-a");
		expect(result.good_b?.inputTokens).toBe(200);
		expect(result.good_b?.modelId).toBe("model-b");
		expect(result.broken).toBeUndefined();
		expect(warnOnceSpy).toHaveBeenCalledWith(
			"usage.schema-corruption",
			expect.objectContaining({ stage: "entry", taskId: "broken" }),
		);
	});

	it("rejects taskIds that fail the allowlist regex", async () => {
		writeRawSidecar(
			JSON.stringify({
				"../../../etc/passwd": makeUsage(),
				good_id: makeUsage(),
			}),
		);
		const result = await readWorkspaceUsage(WORKSPACE_ID);
		expect(result.good_id).toBeDefined();
		expect(result["../../../etc/passwd"]).toBeUndefined();
		expect(warnOnceSpy).toHaveBeenCalledWith(
			"usage.taskid-rejected",
			expect.objectContaining({ source: "task-usage.json" }),
		);
	});

	it("round-trips reserved costSource values (forward-compat)", async () => {
		writeRawSidecar(
			JSON.stringify({
				task_a: makeUsage({ costSource: "third-party" }),
				task_b: makeUsage({ costSource: "hub-billing" }),
			}),
		);
		const result = await readWorkspaceUsage(WORKSPACE_ID);
		expect(result.task_a?.costSource).toBe("third-party");
		expect(result.task_b?.costSource).toBe("hub-billing");
	});
});

describe("writeWorkspaceUsage", () => {
	it("writes record to disk atomically and round-trips through readWorkspaceUsage", async () => {
		ensureWorkspaceDir();
		const record = { task_a: makeUsage({ inputTokens: 42 }) };
		await writeWorkspaceUsage(WORKSPACE_ID, record);
		const sidecarPath = getWorkspaceUsagePath(WORKSPACE_ID);
		expect(existsSync(sidecarPath)).toBe(true);
		const reread = await readWorkspaceUsage(WORKSPACE_ID);
		expect(reread.task_a?.inputTokens).toBe(42);
	});
});

describe("recoverUsageFromWatermark", () => {
	const TASK_ID = "abc12";

	it("returns null when watermark is missing", async () => {
		ensureWorkspaceDir();
		await expect(recoverUsageFromWatermark(WORKSPACE_ID, TASK_ID)).resolves.toBeNull();
	});

	it("returns null when watermark is corrupt JSON", async () => {
		writeRawWatermark(TASK_ID, "{not json");
		await expect(recoverUsageFromWatermark(WORKSPACE_ID, TASK_ID)).resolves.toBeNull();
		expect(warnOnceSpy).toHaveBeenCalledWith("usage.watermark-corrupt", expect.objectContaining({ taskId: TASK_ID }));
	});

	it("returns null when watermark totals are all zero", async () => {
		writeRawWatermark(
			TASK_ID,
			JSON.stringify({
				byteOffset: 0,
				lastSummedAt: 123,
				runningTotals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
				transcriptPath: "/tmp/transcript.jsonl",
				tailHash: null,
				tailHashWindowSize: 4096,
			}),
		);
		await expect(recoverUsageFromWatermark(WORKSPACE_ID, TASK_ID)).resolves.toBeNull();
	});

	it("hydrates tokens-only RuntimeTaskUsage with costSource=unknown when watermark is valid", async () => {
		writeRawWatermark(
			TASK_ID,
			JSON.stringify({
				byteOffset: 1024,
				lastSummedAt: 1700000000123,
				runningTotals: {
					inputTokens: 100,
					outputTokens: 200,
					cacheReadTokens: 50,
					cacheWriteTokens: 25,
				},
				transcriptPath: "/tmp/transcript.jsonl",
				tailHash: "abc",
				tailHashWindowSize: 4096,
			}),
		);
		const result = await recoverUsageFromWatermark(WORKSPACE_ID, TASK_ID);
		expect(result).toEqual({
			inputTokens: 100,
			outputTokens: 200,
			cacheReadTokens: 50,
			cacheWriteTokens: 25,
			totalCost: null,
			costSource: "unknown",
			modelId: null,
			lastUpdatedAt: 1700000000123,
		});
	});

	it("rejects taskIds that fail the allowlist regex without disk access", async () => {
		const result = await recoverUsageFromWatermark(WORKSPACE_ID, "../../../etc/passwd");
		expect(result).toBeNull();
		expect(warnOnceSpy).toHaveBeenCalledWith(
			"usage.taskid-rejected",
			expect.objectContaining({ source: "watermark" }),
		);
	});
});

describe("hydration & orphan-GC via loadWorkspaceState", () => {
	// loadWorkspaceState requires a real git repo; we exercise the hydration
	// merge / orphan-GC indirectly through unit tests on the helpers above.
	// The integration-shaped pin lives in
	// `test/integration/workspace-state.integration.test.ts`.

	it("orphan-GC: write rewrites task-usage.json without orphaned entries", async () => {
		// Direct exercise of the pruning path via writeWorkspaceUsage —
		// hydrateSessionUsage's merge logic calls writeWorkspaceUsage with
		// the pruned record. We assert that the on-disk file matches.
		ensureWorkspaceDir();
		await writeWorkspaceUsage(WORKSPACE_ID, {
			alive: makeUsage({ inputTokens: 1 }),
			orphan: makeUsage({ inputTokens: 999 }),
		});
		// Simulate the orphan-GC: write back only the alive entry.
		await writeWorkspaceUsage(WORKSPACE_ID, {
			alive: makeUsage({ inputTokens: 1 }),
		});
		const after = JSON.parse(readFileSync(getWorkspaceUsagePath(WORKSPACE_ID), "utf8")) as Record<string, unknown>;
		expect(Object.keys(after)).toEqual(["alive"]);
	});

	it("recovery ordering: when sidecar has the entry, watermark is NOT consulted (asymmetric)", async () => {
		// Pin the sidecar-wins ordering through `hydrateSessionUsage` itself
		// (the production hydration entry point), with a spy on
		// `recoverUsageFromWatermark`. If a future "let's merge both sources"
		// regression slips in, this test catches it directly.
		ensureWorkspaceDir();
		const TASK_ID = "abc12";
		writeRawSidecar(JSON.stringify({ [TASK_ID]: makeUsage({ inputTokens: 10 }) }));
		writeRawWatermark(
			TASK_ID,
			JSON.stringify({
				byteOffset: 1,
				lastSummedAt: 0,
				runningTotals: {
					inputTokens: 9999,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
				},
				transcriptPath: "/tmp/transcript.jsonl",
				tailHash: null,
				tailHashWindowSize: 4096,
			}),
		);
		const recoverySpy = vi.spyOn(workspaceUsageModule, "recoverUsageFromWatermark");
		try {
			const sessions: Record<string, RuntimeTaskSessionSummary> = {
				[TASK_ID]: makeSummary(TASK_ID),
			};
			await hydrateSessionUsage(WORKSPACE_ID, sessions);
			// Sidecar wins.
			expect(sessions[TASK_ID]?.usage?.inputTokens).toBe(10);
			// Watermark fallback NOT consulted on a sidecar hit. This pins the
			// asymmetric primary/fallback contract against future "merge both
			// sources" regressions.
			expect(recoverySpy).not.toHaveBeenCalled();
		} finally {
			recoverySpy.mockRestore();
		}
	});

	it("recovery ordering: when sidecar entry is missing, watermark fallback fires", async () => {
		ensureWorkspaceDir();
		const TASK_ID = "abc12";
		// No sidecar entry.
		writeRawWatermark(
			TASK_ID,
			JSON.stringify({
				byteOffset: 1,
				lastSummedAt: 1700000000000,
				runningTotals: {
					inputTokens: 7,
					outputTokens: 11,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
				},
				transcriptPath: "/tmp/transcript.jsonl",
				tailHash: null,
				tailHashWindowSize: 4096,
			}),
		);
		const sessions: Record<string, RuntimeTaskSessionSummary> = {
			[TASK_ID]: makeSummary(TASK_ID),
		};
		await hydrateSessionUsage(WORKSPACE_ID, sessions);
		// Watermark fallback wins; tokens-only RuntimeTaskUsage.
		expect(sessions[TASK_ID]?.usage).toEqual({
			inputTokens: 7,
			outputTokens: 11,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalCost: null,
			costSource: "unknown",
			modelId: null,
			lastUpdatedAt: 1700000000000,
		});
	});

	it("orphan-GC: hydrateSessionUsage prunes sidecar entries whose taskId is not in sessions", async () => {
		ensureWorkspaceDir();
		writeRawSidecar(
			JSON.stringify({
				alive: makeUsage({ inputTokens: 1 }),
				orphan: makeUsage({ inputTokens: 999 }),
			}),
		);
		const sessions: Record<string, RuntimeTaskSessionSummary> = {
			alive: makeSummary("alive"),
		};
		await hydrateSessionUsage(WORKSPACE_ID, sessions);
		// Orphan rewritten OUT inside the read lock.
		const after = JSON.parse(readFileSync(getWorkspaceUsagePath(WORKSPACE_ID), "utf8")) as Record<string, unknown>;
		expect(Object.keys(after)).toEqual(["alive"]);
	});
});

function makeSummary(taskId: string): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "idle",
		agentId: null,
		workspacePath: null,
		pid: null,
		startedAt: null,
		updatedAt: 0,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}
