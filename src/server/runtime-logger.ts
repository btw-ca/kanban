/**
 * Silent-degrade observability for the per-task usage / cost feature.
 *
 * Several failure modes (`task-usage.json` corruption, transcript-shape drift,
 * Codex spawn failure, sidecar persistence rejection, …) surface in the UI as
 * "no badge appears" with no diagnostic trail. {@link runtimeLogger.warnOnce}
 * fires once per process (or once per Kanban version per workspace, for CLI
 * subprocess categories) and routes the warning through the existing
 * file-based logger (gated on `CLINE_LOG_ENABLED`) AND `process.stderr`.
 *
 * The `<C extends UsageWarnCategory>` generic on `warnOnce` makes a typo at
 * the call site a compile error; use {@link UsageWarnCategory} as the source
 * of truth for category strings.
 *
 * See the cost-feature design doc §"One-time warnings for silent-degrade
 * categories" for the full design.
 */

import { closeSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

import packageJson from "../../package.json" with { type: "json" };
import { createKanbanClineLogger } from "../cline-sdk/cline-runtime-logger";

const KANBAN_VERSION = typeof packageJson.version === "string" ? packageJson.version : "0.1.0";

/**
 * Closed set of silent-degrade categories that the cost/usage feature can hit.
 *
 * Add new entries here AND assign them in {@link CATEGORY_BACKEND} below —
 * the `Record<UsageWarnCategory, …>` index-signature exhaustiveness makes
 * unclassified members a compile error.
 */
export type UsageWarnCategory =
	| "usage.catalog-miss"
	| "usage.schema-corruption"
	| "usage.anthropic-shape-changed"
	| "usage.codex-shape-changed"
	| "usage.codex-spawn-failed"
	| "usage.regress"
	| "usage.taskid-rejected"
	| "usage.workspaceid-rejected"
	| "usage.persistence-failed"
	| "usage.watermark-corrupt"
	| "usage.lock-timeout"
	| "usage.stdin-overflow";

type WarnBackendKind = "in-memory" | "marker";

/**
 * Per-category backend assignment. Modeled as an exhaustive record so adding
 * a new {@link UsageWarnCategory} member without classifying it produces a
 * compile error (TS index-signature exhaustiveness), rather than silently
 * defaulting to one backend at runtime.
 *
 *  - `"in-memory"` — fires from in-process runtime code paths. Per-process
 *    dedup is sufficient; restarting Kanban gives a fresh `Set`.
 *  - `"marker"` — fires from short-lived CLI subprocesses (the `kanban
 *    codex-wrapper` child, the Claude/Codex Stop-hook child) that can't
 *    share an in-memory `Set` with the runtime. Deduped via marker files
 *    at `<ws>/.usage-warnings/<category>.<version>`; version-scoped so a
 *    Kanban upgrade re-warns if shapes regress.
 */
const CATEGORY_BACKEND: Record<UsageWarnCategory, WarnBackendKind> = {
	"usage.catalog-miss": "in-memory",
	"usage.schema-corruption": "in-memory",
	"usage.regress": "in-memory",
	"usage.taskid-rejected": "in-memory",
	"usage.workspaceid-rejected": "in-memory",
	"usage.persistence-failed": "in-memory",
	"usage.watermark-corrupt": "in-memory",
	"usage.lock-timeout": "in-memory",
	"usage.anthropic-shape-changed": "marker",
	"usage.codex-shape-changed": "marker",
	"usage.codex-spawn-failed": "marker",
	"usage.stdin-overflow": "marker",
};

const MARKER_CATEGORIES: readonly UsageWarnCategory[] = (Object.keys(CATEGORY_BACKEND) as UsageWarnCategory[]).filter(
	(category) => CATEGORY_BACKEND[category] === "marker",
);

/**
 * Single-call atomic test-and-set primitive used by both backends.
 *
 * Returns `true` exactly once per (backend, key) — first call wins. Subsequent
 * calls return `false`. Single-method shape avoids TOCTOU double-warn that a
 * `has` + `add` split would introduce on the marker-file backend.
 */
export interface WarnOnceBackend {
	tryMarkWarned(key: string, payload?: Record<string, unknown>): boolean;
}

class InMemoryWarnOnceBackend implements WarnOnceBackend {
	private readonly seen = new Set<string>();

	tryMarkWarned(key: string): boolean {
		if (this.seen.has(key)) {
			return false;
		}
		this.seen.add(key);
		return true;
	}

	/** Snapshot of already-emitted keys, used to seed a marker backend that's
	 * registered after some warnings have already fired in this process. */
	snapshot(): IterableIterator<string> {
		return this.seen.values();
	}

	/** Test-only: reset state so unit tests don't leak across cases. */
	reset(): void {
		this.seen.clear();
	}
}

export interface MarkerFileBackendOptions {
	warningsDir: string;
	version?: string;
}

class MarkerFileWarnOnceBackend implements WarnOnceBackend {
	private readonly warningsDir: string;
	private readonly version: string;
	/**
	 * Per-process in-memory shadow. Two purposes:
	 *  1. Skip the disk syscall once the on-disk marker is known to exist.
	 *  2. Provide a coherent fallback when the marker write itself fails
	 *     (EACCES, ENOSPC, read-only FS) so we don't spam stderr forever.
	 */
	private readonly shadow = new Set<string>();

	constructor(options: MarkerFileBackendOptions) {
		this.warningsDir = options.warningsDir;
		this.version = options.version ?? KANBAN_VERSION;
	}

	tryMarkWarned(key: string, payload?: Record<string, unknown>): boolean {
		if (this.shadow.has(key)) {
			return false;
		}
		const markerPath = join(this.warningsDir, `${key}.${this.version}`);
		let fd: number | null = null;
		try {
			mkdirSync(this.warningsDir, { recursive: true });
			// O_EXCL: fails atomically if file already exists.
			fd = openSync(markerPath, "wx");
			const body = JSON.stringify({
				timestamp: new Date().toISOString(),
				version: this.version,
				ctx: payload ?? null,
			});
			writeSync(fd, body);
			closeSync(fd);
			fd = null;
			this.shadow.add(key);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null)?.code;
			if (fd !== null) {
				// open succeeded but write/close threw — release the fd and
				// remove the partial marker so a subsequent process doesn't
				// treat an aborted write as "already warned" via EEXIST.
				try {
					closeSync(fd);
				} catch {
					// fd already invalid; nothing actionable.
				}
				try {
					rmSync(markerPath, { force: true });
				} catch {
					// best-effort
				}
			}
			if (code === "EEXIST") {
				// Some other process already wrote the marker.
				this.shadow.add(key);
				return false;
			}
			// Disk-full / EACCES / read-only FS: fall back to in-memory dedup
			// so the warning still fires once per process even if it can't
			// be persisted across processes. (The early-return at the top of
			// the method already guards against re-entry on the same key.)
			this.shadow.add(key);
			return true;
		}
	}

	/**
	 * Seed the shadow with keys that have already been emitted in this process
	 * via a different backend, so registering this backend mid-process does
	 * not produce a second emit for the same category. See call site.
	 */
	seedShadow(keys: Iterable<string>): void {
		for (const key of keys) {
			this.shadow.add(key);
		}
	}
}

/**
 * Module-level runtime logger. Lazily configured: if no marker-file backend
 * has been registered (e.g. during early CLI bootstrap, in unit tests, or in a
 * non-workspace context), marker-file categories transparently degrade to
 * in-memory deduplication so warnings still appear in `process.stderr`.
 */
class RuntimeLogger {
	private readonly inMemoryBackend = new InMemoryWarnOnceBackend();
	private markerBackend: MarkerFileWarnOnceBackend | null = null;
	private readonly fileLogger = createKanbanClineLogger({ component: "runtime-logger" });

	/**
	 * Register the marker-file backend for a given workspace's
	 * `<ws>/.usage-warnings` directory. Idempotent — re-registering for the
	 * same directory is safe (the new instance shares the on-disk markers).
	 *
	 * Call once per workspace at load time, AFTER {@link pruneStaleMarkers}.
	 *
	 * If a marker-category warning fired earlier in the process (when the
	 * marker backend wasn't yet configured), the in-memory fallback already
	 * emitted it once. Seed the new marker backend's shadow with those keys
	 * so registration mid-process can't produce a second emit on the same
	 * category.
	 */
	configureMarkerBackend(options: MarkerFileBackendOptions): void {
		const backend = new MarkerFileWarnOnceBackend(options);
		backend.seedShadow(this.inMemoryBackend.snapshot());
		this.markerBackend = backend;
	}

	/**
	 * Delete marker files whose `.<version>` suffix doesn't match the current
	 * Kanban version. Cheap housekeeping at workspace load (~64B × N versions
	 * × N categories × N workspaces is sub-MB lifetime). Best-effort: any IO
	 * failure is swallowed.
	 */
	pruneStaleMarkers(warningsDir: string, currentVersion: string = KANBAN_VERSION): void {
		let entries: string[];
		try {
			entries = readdirSync(warningsDir);
		} catch (error) {
			// Directory doesn't exist yet → nothing to prune. Any other error
			// is best-effort skip; we'll try again next workspace load.
			if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
				this.fileLogger.log("runtime-logger.prune-failed", {
					severity: "warn",
					warningsDir,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		for (const entry of entries) {
			if (!isStaleMarker(entry, currentVersion)) {
				continue;
			}
			try {
				rmSync(join(warningsDir, entry), { force: true });
			} catch {
				// best-effort
			}
		}
	}

	/**
	 * Fire `category` exactly once per (backend, category). The
	 * `<C extends UsageWarnCategory>` literal-narrowing guarantees a
	 * mistyped string at the call site is a compile error.
	 */
	warnOnce<C extends UsageWarnCategory>(category: C, ctx: Record<string, unknown>): void {
		const backend = this.selectBackend(category);
		if (!backend.tryMarkWarned(category, ctx)) {
			return;
		}
		this.emit(category, ctx);
	}

	private selectBackend(category: UsageWarnCategory): WarnOnceBackend {
		const kind = CATEGORY_BACKEND[category];
		if (kind === "in-memory") {
			return this.inMemoryBackend;
		}
		// kind === "marker"; if the workspace hasn't been registered yet,
		// fall back to in-memory dedup (better to warn once than not at all).
		return this.markerBackend ?? this.inMemoryBackend;
	}

	private emit(category: UsageWarnCategory, ctx: Record<string, unknown>): void {
		// Sink 1: existing file-based logger, gated on CLINE_LOG_ENABLED.
		// `error` is optional on BasicLogger; route through `log` with
		// severity:"warn" so hosts that don't implement `error` still see it.
		this.fileLogger.log(`warnOnce.${category}`, { severity: "warn", ...ctx });
		// Sink 2: stderr, unconditionally — unconfigured users still need to
		// see "no badge appears" warnings during initial rollout.
		const line = `[kanban warnOnce] ${category} ${safeStringify(ctx)}\n`;
		try {
			process.stderr.write(line);
		} catch {
			// stderr write rejection is unrecoverable from a logger; swallow.
		}
	}

	/** Test-only: reset both backends so unit tests don't leak across cases. */
	resetForTesting(): void {
		this.inMemoryBackend.reset();
		this.markerBackend = null;
	}
}

/**
 * Returns true if a marker filename belongs to a known marker-file category
 * AND its version suffix differs from `currentVersion`. Files whose prefix
 * doesn't match any known {@link MARKER_CATEGORIES} entry are left alone
 * (defensive: future marker-format additions or unrelated files).
 *
 * Categories must be matched explicitly because both the category string
 * (e.g. `usage.codex-shape-changed`) and the version (e.g. `0.1.64`) contain
 * dots, so a naive `lastIndexOf(".")` split picks the wrong boundary.
 */
function isStaleMarker(entry: string, currentVersion: string): boolean {
	for (const category of MARKER_CATEGORIES) {
		const prefix = `${category}.`;
		if (!entry.startsWith(prefix)) {
			continue;
		}
		const version = entry.slice(prefix.length);
		return version !== currentVersion;
	}
	return false;
}

function safeStringify(value: unknown): string {
	try {
		return JSON.stringify(value);
	} catch {
		return "<unserializable>";
	}
}

export const runtimeLogger = new RuntimeLogger();

/**
 * Build a Zod `.catch` handler that fires {@link runtimeLogger.warnOnce}
 * exactly when the catch is invoked (i.e. on a real parse failure — Zod's
 * `.default(…)`/strip behavior does NOT trigger `.catch`, so this avoids the
 * false-positive class that a `safeParse + compare` strategy would produce).
 *
 * **DORMANT — needs Zod 4 ctx shape.** This helper's parameter type
 * (`{ error: { message: string }; input: unknown }`) was speced for Zod v3.
 * The project upgraded to Zod v4 (`zod: ^4.3.6`), where the `.catch`
 * callback receives `{ input: unknown; issues: $ZodIssue[] }` — no
 * `error` field. Wiring this helper to a real `.catch(...)` site emits
 * a TS error. Update the parameter type and `.message` access to walk
 * `ctx.issues` before re-enabling. See `src/core/api-contract.ts:274-281`
 * for the planned wire-up site (currently using plain `.catch(value)`
 * defaults until this helper is fixed).
 */
export function trackedCatch<T>(
	category: UsageWarnCategory,
	fieldPath: string,
	fallback: T,
): (ctx: { error: { message: string }; input: unknown }) => T {
	return (ctx) => {
		runtimeLogger.warnOnce(category, { fieldPath, error: ctx.error.message });
		return fallback;
	};
}
