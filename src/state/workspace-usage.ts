/**
 * Sidecar `task-usage.json` and per-task `usage-watermarks/<task>.json`
 * persistence helpers.
 *
 * Per-task cost data lives in a sidecar `~/.cline/kanban/workspaces/<ws>/task-usage.json`,
 * NOT inside `sessions.json`. Failure-domain isolation: a corrupted
 * `task-usage.json` takes out badges; the board itself is unaffected.
 * Lock-domain isolation: usage writes don't bump `meta.revision`, so they
 * don't race against active task-title editing in web-ui.
 *
 * Asymmetric primary/fallback recovery:
 *  - `task-usage.json` is the **primary** source (carries `modelId`,
 *    `costSource`, resolved cost).
 *  - `usage-watermarks/<task>.json` `runningTotals` is the **fallback**
 *    (`recoverUsageFromWatermark` builds a tokens-only `RuntimeTaskUsage`
 *    when the sidecar entry is missing or fails Zod parse). The watermark
 *    file's `runningTotals` field is also load-bearing on the Stop-hook hot
 *    path (see file-level comment in `commands/hooks.ts`).
 *
 * Lock factories (`getWorkspaceUsageLockRequest`, `getUsageWatermarkLockRequest`)
 * are co-located here — two factory functions don't justify a separate file.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { type RuntimeTaskUsage, runtimeTaskUsageSchema } from "../core/api-contract";
import { type LockRequest, lockedFileSystem } from "../fs/locked-file-system";
import { runtimeLogger } from "../server/runtime-logger";
import { getWorkspaceDirectoryPath } from "./workspace-state";

const TASK_USAGE_FILENAME = "task-usage.json";
const USAGE_WATERMARKS_DIR = "usage-watermarks";

/**
 * Allowlist regex for `taskId` and `workspaceId` values that flow into disk
 * paths (e.g. `~/.cline/kanban/workspaces/<ws>/usage-watermarks/<task>.json`).
 * Matches `src/core/task-id.ts`'s lowercase-hex generator AND the broader
 * `[A-Za-z0-9_-]+` allowed by `task-board-mutations.ts`'s explicit-id path.
 */
const TASK_ID_ALLOWLIST = /^[A-Za-z0-9_-]+$/;

export function isAllowedTaskId(taskId: string): boolean {
	return TASK_ID_ALLOWLIST.test(taskId);
}

export function getWorkspaceUsagePath(workspaceId: string): string {
	return join(getWorkspaceDirectoryPath(workspaceId), TASK_USAGE_FILENAME);
}

export function getUsageWatermarksDir(workspaceId: string): string {
	return join(getWorkspaceDirectoryPath(workspaceId), USAGE_WATERMARKS_DIR);
}

export function getUsageWatermarkPath(workspaceId: string, taskId: string): string {
	return join(getUsageWatermarksDir(workspaceId), `${taskId}.json`);
}

/**
 * File-level lock for the workspace's `task-usage.json` sidecar. Co-located
 * here because the sidecar lock domain is independent from `sessions.json`'s
 * `meta.revision` lock; co-location with the only callers (this module and
 * runtime-state-hub's debounced persistence) keeps the lock-key contract
 * obvious.
 */
export function getWorkspaceUsageLockRequest(workspaceId: string): LockRequest {
	return {
		path: getWorkspaceUsagePath(workspaceId),
		type: "file",
	};
}

/**
 * Per-task watermark lock. Modeled on `getWorkspaceDirectoryLockRequest` —
 * a file-typed lock with an explicit lockfile path so concurrent Stop hooks
 * for different tasks don't serialize on a single lockfile.
 */
export function getUsageWatermarkLockRequest(workspaceId: string, taskId: string): LockRequest {
	return {
		path: getUsageWatermarkPath(workspaceId, taskId),
		type: "file",
	};
}

/**
 * Top-level shape of `task-usage.json`. We intentionally do NOT compose
 * `runtimeTaskUsageSchema` directly into a `z.record(...)` here — a record
 * value-parse failure (e.g. an entry whose value is a string, not an
 * object) would, with `.catch({})`, flip the WHOLE record to `{}` and take
 * out every badge in the workspace. Per-entry isolation requires per-entry
 * `safeParse`. The shape parser only validates that the file is an object
 * keyed by strings; entry parsing happens in {@link readWorkspaceUsage}.
 */
const workspaceUsageFileShapeSchema = z.record(z.string(), z.unknown());

/**
 * Watermark schema. Only the fields needed by `recoverUsageFromWatermark`
 * are typed strictly; other fields (`tailHash`, `tailHashWindowSize`,
 * `transcriptPath`) are accepted lenient-default-on-error so a Stop hook
 * written by a future Kanban version can extend the format without
 * tripping `recoverUsageFromWatermark`. Strict shape lives with the Stop
 * hook owner (`commands/hooks.ts:hooks usage --source claude`).
 */
const usageWatermarkRunningTotalsSchema = z.object({
	inputTokens: z.number().int().nonnegative().default(0).catch(0),
	outputTokens: z.number().int().nonnegative().default(0).catch(0),
	cacheReadTokens: z.number().int().nonnegative().default(0).catch(0),
	cacheWriteTokens: z.number().int().nonnegative().default(0).catch(0),
});

const usageWatermarkSchema = z.object({
	byteOffset: z.number().int().nonnegative().default(0).catch(0),
	lastSummedAt: z.number().nullable().default(null).catch(null),
	runningTotals: usageWatermarkRunningTotalsSchema,
	transcriptPath: z.string().nullable().default(null).catch(null),
	tailHash: z.string().nullable().default(null).catch(null),
	tailHashWindowSize: z.number().int().nonnegative().default(4096).catch(4096),
});

type UsageWatermark = z.infer<typeof usageWatermarkSchema>;

function isNodeErrorWithCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

/**
 * Read the workspace's `task-usage.json` and parse it. Two distinct failure
 * domains:
 *  - Invalid JSON at file level (`JSON.parse` throws): emit
 *    `usage.schema-corruption` warn and return `{}`. Zod's `.catch` cannot
 *    intercept a `JSON.parse` throw, so the explicit try/catch is required.
 *  - Per-entry parse failure: `runtimeTaskUsageSchema`'s field-level
 *    `.catch(...)` defaults already handle field-level corruption.
 *    Whole-entry corruption falls through to a per-entry `safeParse`,
 *    so a single bad row drops only that row (sidecar-level failure-domain
 *    isolation) — see the test "preserves OTHER entries when one entry is
 *    corrupt".
 *
 * Caller is expected to hold {@link getWorkspaceUsageLockRequest} when
 * performing a read-then-write (e.g. orphan-GC, debounced merge); this
 * function does NOT acquire the lock itself so callers can compose the
 * read with their write under a single lock acquisition.
 */
export async function readWorkspaceUsage(workspaceId: string): Promise<Record<string, RuntimeTaskUsage>> {
	const path = getWorkspaceUsagePath(workspaceId);
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (isNodeErrorWithCode(error, "ENOENT")) {
			return {};
		}
		runtimeLogger.warnOnce("usage.schema-corruption", {
			path,
			stage: "readFile",
			error: error instanceof Error ? error.message : String(error),
		});
		return {};
	}
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(raw) as unknown;
	} catch (error) {
		runtimeLogger.warnOnce("usage.schema-corruption", {
			path,
			stage: "JSON.parse",
			error: error instanceof Error ? error.message : String(error),
		});
		return {};
	}
	const shape = workspaceUsageFileShapeSchema.safeParse(parsedJson);
	if (!shape.success) {
		runtimeLogger.warnOnce("usage.schema-corruption", {
			path,
			stage: "shape",
			error: shape.error.message,
		});
		return {};
	}
	const result: Record<string, RuntimeTaskUsage> = {};
	for (const [taskId, rawEntry] of Object.entries(shape.data)) {
		if (!isAllowedTaskId(taskId)) {
			runtimeLogger.warnOnce("usage.taskid-rejected", { taskId, source: "task-usage.json" });
			continue;
		}
		const entry = runtimeTaskUsageSchema.safeParse(rawEntry);
		if (!entry.success) {
			runtimeLogger.warnOnce("usage.schema-corruption", {
				path,
				taskId,
				stage: "entry",
				error: entry.error.message,
			});
			continue;
		}
		result[taskId] = entry.data;
	}
	return result;
}

/**
 * Atomic JSON-file write of the workspace's `task-usage.json`. Caller is
 * expected to hold {@link getWorkspaceUsageLockRequest} (typically via
 * `lockedFileSystem.withLock`) when reading-then-writing; passing
 * `lock: null` here suppresses `writeTextFileAtomic`'s default
 * file-derived lock to avoid deadlocking against the caller's lock.
 */
export async function writeWorkspaceUsage(
	workspaceId: string,
	record: Record<string, RuntimeTaskUsage>,
): Promise<void> {
	const path = getWorkspaceUsagePath(workspaceId);
	await lockedFileSystem.writeJsonFileAtomic(path, record, { lock: null });
}

async function tryReadWatermark(workspaceId: string, taskId: string): Promise<UsageWatermark | null> {
	if (!isAllowedTaskId(taskId)) {
		runtimeLogger.warnOnce("usage.taskid-rejected", { taskId, source: "watermark" });
		return null;
	}
	const path = getUsageWatermarkPath(workspaceId, taskId);
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (isNodeErrorWithCode(error, "ENOENT")) {
			return null;
		}
		runtimeLogger.warnOnce("usage.watermark-corrupt", {
			taskId,
			path,
			stage: "readFile",
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(raw) as unknown;
	} catch (error) {
		runtimeLogger.warnOnce("usage.watermark-corrupt", {
			taskId,
			path,
			stage: "JSON.parse",
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
	const parsed = usageWatermarkSchema.safeParse(parsedJson);
	if (!parsed.success) {
		runtimeLogger.warnOnce("usage.watermark-corrupt", {
			taskId,
			path,
			stage: "schema",
			error: parsed.error.message,
		});
		return null;
	}
	return parsed.data;
}

/**
 * Hydrate a tokens-only `RuntimeTaskUsage` from the watermark when the
 * sidecar entry is missing or corrupt. Returns `null` when the watermark is
 * also missing, corrupt, or carries all-zero totals (no signal to display).
 *
 * Asymmetric: `costSource: "unknown"`, `modelId: null`, `totalCost: null`.
 * The watermark carries no transcript context at hydration so the badge
 * shows tokens-only at boot and upgrades to full sidecar shape after the
 * next Stop. Pin in JSDoc so a future reviewer doesn't read `runningTotals`
 * as Job-2-only and propose deleting it as "write-only overhead."
 */
export async function recoverUsageFromWatermark(workspaceId: string, taskId: string): Promise<RuntimeTaskUsage | null> {
	const watermark = await tryReadWatermark(workspaceId, taskId);
	if (!watermark) {
		return null;
	}
	const t = watermark.runningTotals;
	if (t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens === 0) {
		return null;
	}
	return {
		inputTokens: t.inputTokens,
		outputTokens: t.outputTokens,
		cacheReadTokens: t.cacheReadTokens,
		cacheWriteTokens: t.cacheWriteTokens,
		totalCost: null,
		costSource: "unknown",
		modelId: null,
		lastUpdatedAt: watermark.lastSummedAt,
	};
}
