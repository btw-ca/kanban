/**
 * Tests for the server-side debounced sidecar persistence side-effect added
 * in `runtime-state-hub`. Covers:
 *   - 500ms debounce while `state === "running"`
 *   - terminal-state synchronous flush (`awaiting_review` / `interrupted` / `failed`)
 *   - per-key always-latest-wins payload (a second emit during the window
 *     replaces the in-flight payload)
 *
 * Persistence is exercised by spying on `lockedFileSystem.writeJsonFileAtomic`
 * (the on-disk rename point that the graceful-shutdown drain pins).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
	RuntimeProjectSummary,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../../../src/core/api-contract";
import { lockedFileSystem } from "../../../src/fs/locked-file-system";
import { runtimeLogger } from "../../../src/server/runtime-logger";
import { createRuntimeStateHub, type RuntimeStateHub } from "../../../src/server/runtime-state-hub";
import type { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { createTempDir } from "../../utilities/temp-dir";

const WORKSPACE_ID = "ws-test";
const WORKSPACE_PATH = "/tmp/test-workspace";

let tempHome: { path: string; cleanup: () => void } | null = null;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let writeJsonSpy: ReturnType<typeof vi.spyOn>;
let withLockSpy: ReturnType<typeof vi.spyOn>;
let hub: RuntimeStateHub | null = null;

interface ManagerStub {
	emit: (summary: RuntimeTaskSessionSummary) => void;
	manager: TerminalSessionManager;
}

function createManagerStub(): ManagerStub {
	let listener: ((summary: RuntimeTaskSessionSummary) => void) | null = null;
	const stub = {
		onSummary: (cb: (summary: RuntimeTaskSessionSummary) => void) => {
			listener = cb;
			return () => {
				listener = null;
			};
		},
		listSummaries: () => [],
		onMessage: () => () => {},
	} as unknown as TerminalSessionManager;
	return {
		manager: stub,
		emit: (summary) => {
			listener?.(summary);
		},
	};
}

function makeSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task_1",
		state: "running",
		agentId: "claude",
		workspacePath: WORKSPACE_PATH,
		pid: 1234,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 2,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		usage: {
			inputTokens: 100,
			outputTokens: 200,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalCost: 0.001,
			costSource: "agent",
			modelId: "claude-sonnet-4-5",
			lastUpdatedAt: 1700000000000,
		},
		...overrides,
	};
}

function buildHub(): { hub: RuntimeStateHub; emit: (summary: RuntimeTaskSessionSummary) => void } {
	const stub = createManagerStub();
	const stateHub = createRuntimeStateHub({
		workspaceRegistry: {
			resolveWorkspaceForStream: async () => ({
				workspaceId: WORKSPACE_ID,
				workspacePath: WORKSPACE_PATH,
				removedRequestedWorkspacePath: null,
				didPruneProjects: false,
			}),
			buildProjectsPayload: async () => ({
				currentProjectId: WORKSPACE_ID,
				projects: [] as RuntimeProjectSummary[],
			}),
			buildWorkspaceStateSnapshot: async () => ({}) as RuntimeWorkspaceStateResponse,
		},
	});
	stateHub.trackTerminalManager(WORKSPACE_ID, WORKSPACE_PATH, stub.manager);
	return { hub: stateHub, emit: stub.emit };
}

beforeEach(() => {
	runtimeLogger.resetForTesting();
	stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	tempHome = createTempDir("kanban-hub-test-");
	previousHome = process.env.HOME;
	previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = tempHome.path;
	process.env.USERPROFILE = tempHome.path;
	writeJsonSpy = vi.spyOn(lockedFileSystem, "writeJsonFileAtomic").mockResolvedValue(undefined);
	// Bypass disk-resident lockfile creation; just run the operation.
	withLockSpy = vi.spyOn(lockedFileSystem, "withLock").mockImplementation(async (_request, op) => await op());
});

afterEach(async () => {
	if (hub) {
		await hub.close().catch(() => {});
		hub = null;
	}
	writeJsonSpy.mockRestore();
	withLockSpy.mockRestore();
	stderrSpy.mockRestore();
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

describe("runtime-state-hub usage persistence", () => {
	it("debounces running-state writes by 500ms per key", async () => {
		// Real timers — fake-timer microtask flushes interact poorly with the
		// `void performUsageWrite(...)` async chain inside the timer callback
		// (which awaits `lockedFileSystem.withLock` + `readWorkspaceUsage`'s
		// I/O). This was reproducible only when other test files ran in the
		// same worker — fake timers leaked behavior across the boundary. The
		// 500ms wall-time wait is acceptable for a single test.
		const built = buildHub();
		hub = built.hub;
		built.emit(makeSummary({ state: "running" }));
		// Before debounce elapses, no write has happened.
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(writeJsonSpy).not.toHaveBeenCalled();
		// Wait past the 500ms debounce + a margin for the async write chain.
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(writeJsonSpy).toHaveBeenCalledTimes(1);
	});

	it("flushes synchronously on terminal state (awaiting_review)", async () => {
		const built = buildHub();
		hub = built.hub;
		built.emit(makeSummary({ state: "awaiting_review" }));
		// Allow the microtask queue to drain so the write completes.
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(writeJsonSpy).toHaveBeenCalledTimes(1);
	});

	it("per-key always-latest-wins: second emit during window replaces payload", async () => {
		// Real timers — fake-timer microtask flushes interact poorly with the
		// `void performUsageWrite(...)` async chain inside the timer callback,
		// which itself awaits readWorkspaceUsage's I/O. The semantic under test
		// (latest payload wins) only needs ~50ms wall time.
		const built = buildHub();
		hub = built.hub;
		const u1 = makeSummary({
			state: "running",
			usage: {
				inputTokens: 1,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalCost: null,
				costSource: "unknown",
				modelId: null,
				lastUpdatedAt: 0,
			},
		});
		const u2 = makeSummary({
			state: "running",
			usage: {
				inputTokens: 2,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalCost: null,
				costSource: "unknown",
				modelId: null,
				lastUpdatedAt: 0,
			},
		});
		built.emit(u1);
		await new Promise((resolve) => setTimeout(resolve, 50));
		built.emit(u2);
		// Wait past the 500ms debounce + a margin for the async write chain.
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(writeJsonSpy).toHaveBeenCalledTimes(1);
		const payload = writeJsonSpy.mock.calls[0]?.[1] as Record<string, { inputTokens: number }>;
		expect(payload.task_1?.inputTokens).toBe(2);
	});

	it("does not persist when summary.usage is null", async () => {
		const built = buildHub();
		hub = built.hub;
		built.emit(makeSummary({ state: "running", usage: null }));
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(writeJsonSpy).not.toHaveBeenCalled();
	});

	it("emits usage.persistence-failed warn when writeJsonFileAtomic rejects", async () => {
		const warnSpy = vi.spyOn(runtimeLogger, "warnOnce");
		writeJsonSpy.mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }));
		const built = buildHub();
		hub = built.hub;
		built.emit(makeSummary({ state: "awaiting_review" }));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(warnSpy).toHaveBeenCalledWith("usage.persistence-failed", expect.objectContaining({ stage: "active" }));
		warnSpy.mockRestore();
	});
});
