/**
 * Drain test for the graceful-shutdown path: SIGTERM during a 500ms-debounced
 * write must hold the process alive long enough for the write to finish.
 *
 * The plan calls out two split-but-related drain tests:
 *   1. (this file) `runtimeStateHub.close()` awaits in-flight debounced writes;
 *      drain ordering pinned via `vi.useFakeTimers()`.
 *   2. (`cli-shutdown-handler.test.ts`) The `createShutdownHandler` factory
 *      pins rename completion before `process.exit`.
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

interface Gate {
	promise: Promise<void>;
	release: () => void;
}

function createGate(): Gate {
	let release = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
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
	tempHome = createTempDir("kanban-drain-test-");
	previousHome = process.env.HOME;
	previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = tempHome.path;
	process.env.USERPROFILE = tempHome.path;
	writeJsonSpy = vi.spyOn(lockedFileSystem, "writeJsonFileAtomic").mockResolvedValue(undefined);
	withLockSpy = vi.spyOn(lockedFileSystem, "withLock").mockImplementation(async (_request, op) => await op());
});

afterEach(async () => {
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

describe("runtime-state-hub close() drain", () => {
	it("flushes a debounce-pending write synchronously on close()", async () => {
		const built = buildHub();
		// Emit a running-state summary; this enqueues a 500ms debounced write.
		built.emit(makeSummary({ state: "running" }));
		// Before close, no write has happened yet.
		expect(writeJsonSpy).not.toHaveBeenCalled();
		// close() captures the pending payload, fires the write, and awaits.
		await built.hub.close();
		expect(writeJsonSpy).toHaveBeenCalledTimes(1);
	});

	it("close() awaits in-flight terminal-state write before resolving", async () => {
		// Resolve the rename only after a controlled gate so we can verify
		// close() blocks on it. If close() returned before the write
		// resolved, the test would observe writeJsonSpy.mock.results[0]
		// pending at await-time.
		const writeGate = createGate();
		writeJsonSpy.mockImplementationOnce(async () => await writeGate.promise);

		const built = buildHub();
		built.emit(makeSummary({ state: "awaiting_review" }));

		let closeResolved = false;
		const closePromise = built.hub.close().then(() => {
			closeResolved = true;
		});

		// Yield so the terminal-state synchronous flush has a chance to start.
		await new Promise((resolve) => setTimeout(resolve, 10));
		// close() must NOT have resolved while the write is gated.
		expect(closeResolved).toBe(false);

		writeGate.release();
		await closePromise;
		expect(closeResolved).toBe(true);
		expect(writeJsonSpy).toHaveBeenCalledTimes(1);
	});

	it("emits usage.persistence-failed via drain when the in-flight write rejects", async () => {
		const warnSpy = vi.spyOn(runtimeLogger, "warnOnce");
		writeJsonSpy.mockRejectedValueOnce(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));

		const built = buildHub();
		built.emit(makeSummary({ state: "awaiting_review" }));
		await built.hub.close();

		// Both the active-write-path catch AND the drain-path catch should
		// have called warnOnce (warnOnce dedupes per category, so the second
		// call is a no-op — but the spy still records both invocations).
		const persistenceCalls = warnSpy.mock.calls.filter(([category]) => category === "usage.persistence-failed");
		expect(persistenceCalls.length).toBeGreaterThanOrEqual(2);
		const stages = persistenceCalls.map(([, ctx]) => (ctx as { stage?: string }).stage);
		expect(stages).toContain("active");
		expect(stages).toContain("drain");
		warnSpy.mockRestore();
	});
});
