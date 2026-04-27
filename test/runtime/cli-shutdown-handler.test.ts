/**
 * Wiring test for `createShutdownHandler` factory in `src/cli.ts`.
 *
 * The factory exists so this test can instantiate the handler with mocks
 * and invoke directly — the inline-lambda shape that lived previously in
 * `runMainCommand` could not be exercised without booting the full CLI.
 *
 * This test is the SECOND of two split drain tests (the first lives at
 * `test/runtime/server/runtime-shutdown-drain.test.ts` and pins
 * `runtimeStateHub.close()` ordering directly). This file pins the cli
 * wiring: the `runtimeShutdown` mock, when it eventually invokes
 * `lockedFileSystem.writeJsonFileAtomic` (rename completion), MUST resolve
 * BEFORE a simulated `process.exit` fires.
 *
 * Per the plan: "DO NOT rely on `closeSpy.toHaveBeenCalledBefore(exitSpy)`
 * alone — that pins call ordering but passes when someone calls
 * `hub.close()` without `await`. Pinning rename completion catches the
 * missing-`await` regression directly."
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createShutdownHandler } from "../../src/cli";

describe("createShutdownHandler factory", () => {
	let exitSpy: (code: number) => void;
	let renameCompletionTime: number | null;
	let exitCalledTime: number | null;

	beforeEach(() => {
		renameCompletionTime = null;
		exitCalledTime = null;
		exitSpy = vi.fn((_code: number) => {
			exitCalledTime = Date.now();
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("awaits runtimeShutdown rename completion BEFORE returning (exit ordering)", async () => {
		// Simulate `lockedFileSystem.writeJsonFileAtomic` completing at a
		// detectable time. The handler must NOT resolve until this fires;
		// the wrapping caller (SIGTERM handler) calls process.exit() after
		// the handler resolves.
		const writeJsonAtomicMock = vi.fn(async () => {
			await new Promise((resolve) => setTimeout(resolve, 25));
			renameCompletionTime = Date.now();
		});
		const runtimeShutdown = vi.fn(async () => {
			// In production this awaits runtimeServer.close() which awaits
			// runtimeStateHub.close() — modeled here as the rename mock.
			await writeJsonAtomicMock();
		});
		const handler = createShutdownHandler({
			runtimeShutdown,
			disposeCliTelemetryService: async () => {},
			runPendingAutoUpdateOnShutdown: () => {},
			skipShutdownCleanup: false,
			warn: () => {},
		});

		await handler();
		exitSpy(0);

		expect(writeJsonAtomicMock).toHaveBeenCalledTimes(1);
		expect(renameCompletionTime).not.toBeNull();
		expect(exitCalledTime).not.toBeNull();
		// Pin rename completion BEFORE exit. This catches the missing-`await`
		// regression directly: if `await deps.runtimeShutdown(...)` is
		// dropped to `void deps.runtimeShutdown(...)`, exit fires first.
		expect((renameCompletionTime as number) <= (exitCalledTime as number)).toBe(true);
	});

	it("is idempotent: second invocation no-ops", async () => {
		const runtimeShutdown = vi.fn(async () => {});
		const handler = createShutdownHandler({
			runtimeShutdown,
			disposeCliTelemetryService: async () => {},
			runPendingAutoUpdateOnShutdown: () => {},
			skipShutdownCleanup: false,
			warn: () => {},
		});
		await handler();
		await handler();
		expect(runtimeShutdown).toHaveBeenCalledTimes(1);
	});

	it("forwards skipShutdownCleanup to runtimeShutdown and warns", async () => {
		const runtimeShutdown = vi.fn(async () => {});
		const warn = vi.fn();
		const handler = createShutdownHandler({
			runtimeShutdown,
			disposeCliTelemetryService: async () => {},
			runPendingAutoUpdateOnShutdown: () => {},
			skipShutdownCleanup: true,
			warn,
		});
		await handler();
		expect(runtimeShutdown).toHaveBeenCalledWith({ skipSessionCleanup: true });
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("Skipping shutdown task cleanup"));
	});

	it("swallows disposeCliTelemetryService rejections", async () => {
		const runtimeShutdown = vi.fn(async () => {});
		const handler = createShutdownHandler({
			runtimeShutdown,
			disposeCliTelemetryService: async () => {
				throw new Error("telemetry shutdown failed");
			},
			runPendingAutoUpdateOnShutdown: () => {},
			skipShutdownCleanup: false,
			warn: () => {},
		});
		await expect(handler()).resolves.toBeUndefined();
	});
});
