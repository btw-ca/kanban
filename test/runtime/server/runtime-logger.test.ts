/**
 * Unit tests for the silent-degrade observability layer in
 * src/server/runtime-logger.ts. Covers:
 *   - in-memory backend: first call fires, subsequent do not (per process)
 *   - marker-file backend: first call across "processes" fires, others do not
 *   - startup GC removes stale-version markers
 *   - generic typo-safety at the call site (compile-time check)
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runtimeLogger, trackedCatch, type UsageWarnCategory } from "../../../src/server/runtime-logger";
import { createTempDir } from "../../utilities/temp-dir";

let stderrSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	runtimeLogger.resetForTesting();
	stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
	stderrSpy.mockRestore();
});

describe("runtimeLogger.warnOnce — in-memory backend", () => {
	it("fires exactly once per category in a single process", () => {
		runtimeLogger.warnOnce("usage.catalog-miss", { modelId: "ollama/llama3" });
		runtimeLogger.warnOnce("usage.catalog-miss", { modelId: "ollama/llama3" });
		runtimeLogger.warnOnce("usage.catalog-miss", { modelId: "different-model" });

		expect(stderrSpy).toHaveBeenCalledTimes(1);
		const firstLine = stderrSpy.mock.calls[0]?.[0];
		expect(typeof firstLine === "string" ? firstLine : "").toContain("usage.catalog-miss");
		expect(typeof firstLine === "string" ? firstLine : "").toContain("ollama/llama3");
	});

	it("dedupes each category independently", () => {
		runtimeLogger.warnOnce("usage.catalog-miss", { fieldPath: "a" });
		runtimeLogger.warnOnce("usage.regress", { taskId: "abc" });
		runtimeLogger.warnOnce("usage.catalog-miss", { fieldPath: "b" });
		runtimeLogger.warnOnce("usage.regress", { taskId: "abc" });

		expect(stderrSpy).toHaveBeenCalledTimes(2);
	});

	it("clears state on resetForTesting", () => {
		runtimeLogger.warnOnce("usage.catalog-miss", {});
		expect(stderrSpy).toHaveBeenCalledTimes(1);

		runtimeLogger.resetForTesting();
		runtimeLogger.warnOnce("usage.catalog-miss", {});
		expect(stderrSpy).toHaveBeenCalledTimes(2);
	});
});

describe("runtimeLogger.warnOnce — marker-file backend", () => {
	it("dedupes a marker-file category across simulated processes (same warningsDir)", () => {
		const tempDir = createTempDir("kanban-runtime-logger-");
		try {
			const warningsDir = join(tempDir.path, ".usage-warnings");

			// First "process" — configure a marker backend and fire.
			runtimeLogger.configureMarkerBackend({ warningsDir, version: "9.9.9" });
			runtimeLogger.warnOnce("usage.codex-shape-changed", { reason: "missing token_count" });

			expect(stderrSpy).toHaveBeenCalledTimes(1);
			expect(existsSync(join(warningsDir, "usage.codex-shape-changed.9.9.9"))).toBe(true);

			// Second "process" — fresh runtime state, same on-disk markers.
			runtimeLogger.resetForTesting();
			runtimeLogger.configureMarkerBackend({ warningsDir, version: "9.9.9" });
			runtimeLogger.warnOnce("usage.codex-shape-changed", { reason: "missing token_count" });

			// stderrSpy still has the original 1 call — second process should not fire.
			expect(stderrSpy).toHaveBeenCalledTimes(1);
		} finally {
			tempDir.cleanup();
		}
	});

	it("re-warns under a different version (so a Kanban upgrade re-surfaces shape regressions)", () => {
		const tempDir = createTempDir("kanban-runtime-logger-");
		try {
			const warningsDir = join(tempDir.path, ".usage-warnings");

			runtimeLogger.configureMarkerBackend({ warningsDir, version: "1.0.0" });
			runtimeLogger.warnOnce("usage.codex-shape-changed", { hint: "v1" });

			runtimeLogger.resetForTesting();
			runtimeLogger.configureMarkerBackend({ warningsDir, version: "1.0.1" });
			runtimeLogger.warnOnce("usage.codex-shape-changed", { hint: "v2" });

			expect(stderrSpy).toHaveBeenCalledTimes(2);
			expect(existsSync(join(warningsDir, "usage.codex-shape-changed.1.0.0"))).toBe(true);
			expect(existsSync(join(warningsDir, "usage.codex-shape-changed.1.0.1"))).toBe(true);
		} finally {
			tempDir.cleanup();
		}
	});

	it("writes {timestamp, version, ctx} JSON into the marker file for after-the-fact recovery", () => {
		const tempDir = createTempDir("kanban-runtime-logger-");
		try {
			const warningsDir = join(tempDir.path, ".usage-warnings");
			runtimeLogger.configureMarkerBackend({ warningsDir, version: "0.1.64" });
			runtimeLogger.warnOnce("usage.anthropic-shape-changed", { fieldPath: "message.usage" });

			const markerPath = join(warningsDir, "usage.anthropic-shape-changed.0.1.64");
			const body = JSON.parse(readFileSync(markerPath, "utf8")) as {
				timestamp: string;
				version: string;
				ctx: Record<string, unknown> | null;
			};
			expect(body.version).toBe("0.1.64");
			expect(body.ctx).toEqual({ fieldPath: "message.usage" });
			expect(typeof body.timestamp).toBe("string");
			// ISO 8601-ish — Z suffix, contains a 'T'.
			expect(body.timestamp).toMatch(/T.*Z$/);
		} finally {
			tempDir.cleanup();
		}
	});

	it("falls back to in-memory dedup when no marker backend has been configured", () => {
		// Marker categories without configureMarkerBackend should still dedupe
		// per process so stderr doesn't get spammed in unconfigured contexts.
		runtimeLogger.warnOnce("usage.codex-spawn-failed", { error: "ENOENT" });
		runtimeLogger.warnOnce("usage.codex-spawn-failed", { error: "ENOENT" });

		expect(stderrSpy).toHaveBeenCalledTimes(1);
	});
});

describe("runtimeLogger.pruneStaleMarkers", () => {
	it("deletes markers whose .<version> suffix doesn't match the current version", () => {
		const tempDir = createTempDir("kanban-runtime-logger-");
		try {
			const warningsDir = join(tempDir.path, ".usage-warnings");
			mkdirSync(warningsDir, { recursive: true });
			writeFileSync(join(warningsDir, "usage.codex-shape-changed.0.1.60"), "{}");
			writeFileSync(join(warningsDir, "usage.codex-shape-changed.0.1.64"), "{}");
			writeFileSync(join(warningsDir, "usage.anthropic-shape-changed.0.1.50"), "{}");

			runtimeLogger.pruneStaleMarkers(warningsDir, "0.1.64");

			const remaining = readdirSync(warningsDir).sort();
			expect(remaining).toEqual(["usage.codex-shape-changed.0.1.64"]);
		} finally {
			tempDir.cleanup();
		}
	});

	it("is a no-op when the warnings directory does not exist", () => {
		const tempDir = createTempDir("kanban-runtime-logger-");
		try {
			const missing = join(tempDir.path, "does-not-exist");
			expect(() => runtimeLogger.pruneStaleMarkers(missing, "0.1.64")).not.toThrow();
		} finally {
			tempDir.cleanup();
		}
	});

	it("ignores files whose prefix does not match a known marker category (defensive)", () => {
		const tempDir = createTempDir("kanban-runtime-logger-");
		try {
			const warningsDir = join(tempDir.path, ".usage-warnings");
			mkdirSync(warningsDir, { recursive: true });
			writeFileSync(join(warningsDir, "no-extension"), "{}");
			writeFileSync(join(warningsDir, "trailing-dot."), "{}");
			writeFileSync(join(warningsDir, "totally.unrelated.0.1.64"), "{}");

			runtimeLogger.pruneStaleMarkers(warningsDir, "0.1.64");

			expect(readdirSync(warningsDir).sort()).toEqual(["no-extension", "totally.unrelated.0.1.64", "trailing-dot."]);
		} finally {
			tempDir.cleanup();
		}
	});

	it("deletes a known-category marker with empty version suffix", () => {
		// `usage.codex-shape-changed.` matches the prefix of a known
		// marker category but has version=="", which can never equal
		// `currentVersion` and so should be cleaned up as malformed.
		const tempDir = createTempDir("kanban-runtime-logger-");
		try {
			const warningsDir = join(tempDir.path, ".usage-warnings");
			mkdirSync(warningsDir, { recursive: true });
			writeFileSync(join(warningsDir, "usage.codex-shape-changed."), "{}");

			runtimeLogger.pruneStaleMarkers(warningsDir, "0.1.64");

			expect(readdirSync(warningsDir)).toEqual([]);
		} finally {
			tempDir.cleanup();
		}
	});
});

describe("runtimeLogger — late marker-backend configuration", () => {
	it("does not double-emit when configureMarkerBackend is called after a marker-category warning fires", () => {
		const tempDir = createTempDir("kanban-runtime-logger-");
		try {
			const warningsDir = join(tempDir.path, ".usage-warnings");

			// Marker category fires before configureMarkerBackend → handled
			// by the in-memory fallback, emits once.
			runtimeLogger.warnOnce("usage.codex-spawn-failed", { error: "ENOENT" });
			expect(stderrSpy).toHaveBeenCalledTimes(1);

			// Mid-process configuration. Subsequent firings of the same
			// category must NOT emit again — even though the marker file on
			// disk doesn't exist yet.
			runtimeLogger.configureMarkerBackend({ warningsDir, version: "0.1.64" });
			runtimeLogger.warnOnce("usage.codex-spawn-failed", { error: "ENOENT" });
			expect(stderrSpy).toHaveBeenCalledTimes(1);
		} finally {
			tempDir.cleanup();
		}
	});
});

describe("trackedCatch", () => {
	it("returns the fallback and fires warnOnce when invoked", () => {
		const handler = trackedCatch("usage.schema-corruption", "totalCost", null);

		const result = handler({ error: { message: "Expected number, received string" }, input: "oops" });

		expect(result).toBeNull();
		expect(stderrSpy).toHaveBeenCalledTimes(1);
		const line = stderrSpy.mock.calls[0]?.[0];
		expect(typeof line === "string" ? line : "").toContain("usage.schema-corruption");
		expect(typeof line === "string" ? line : "").toContain("totalCost");
	});

	it("dedupes via the underlying warnOnce — second invocation is silent", () => {
		const handler = trackedCatch("usage.schema-corruption", "totalCost", null);

		handler({ error: { message: "first" }, input: 1 });
		handler({ error: { message: "second" }, input: 2 });

		expect(stderrSpy).toHaveBeenCalledTimes(1);
	});
});

describe("UsageWarnCategory typo-safety (compile-time)", () => {
	it("rejects unknown category strings at the call site", () => {
		// The closure is constructed but NEVER invoked — `@ts-expect-error`
		// runs at typecheck time, not at runtime. If the generic narrowing
		// on `warnOnce<C extends UsageWarnCategory>` ever weakens, the
		// `@ts-expect-error` directives become unused → tsc errors → build
		// breaks. That's the assertion.
		const _typoSafetyTypeCheck = (): void => {
			// @ts-expect-error: 'usage.does-not-exist' is not a UsageWarnCategory member.
			runtimeLogger.warnOnce("usage.does-not-exist", {});
			// @ts-expect-error: bare strings are rejected — even if they look usage-shaped.
			runtimeLogger.warnOnce("usage.typo", { foo: 1 });
			// @ts-expect-error: trackedCatch shares the same union for category.
			trackedCatch("usage.totally-made-up", "fieldPath", null);
		};
		expect(typeof _typoSafetyTypeCheck).toBe("function");

		// Real exhaustiveness check: a `Record<UsageWarnCategory, true>`
		// literal forces tsc to complain on any union member that isn't
		// listed. Adding a 13th category to the union without updating this
		// map is a compile error, not a tautological runtime length check.
		const _exhaustive: Record<UsageWarnCategory, true> = {
			"usage.catalog-miss": true,
			"usage.schema-corruption": true,
			"usage.anthropic-shape-changed": true,
			"usage.codex-shape-changed": true,
			"usage.codex-spawn-failed": true,
			"usage.regress": true,
			"usage.taskid-rejected": true,
			"usage.workspaceid-rejected": true,
			"usage.persistence-failed": true,
			"usage.watermark-corrupt": true,
			"usage.lock-timeout": true,
			"usage.stdin-overflow": true,
		};
		expect(Object.keys(_exhaustive)).toHaveLength(12);
	});
});
