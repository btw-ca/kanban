import { describe, expect, it } from "vitest";
import { applyClineSessionEvent, createClineSessionEventAdapter } from "../../../src/cline-sdk/cline-event-adapter";
import type { ClineTaskMessage, ClineTaskSessionEntry } from "../../../src/cline-sdk/cline-session-state";
import {
	accumulateClineSdkUsageTotals,
	type ClineSdkAccumulatedUsage,
	createInitialClineSdkAccumulatedUsage,
} from "../../../src/cline-sdk/sdk-runtime-boundary";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { createDefaultSummary } from "../../../src/core/runtime-task-session-summary";

function createEntry(taskId: string, options: { modelId?: string | null } = {}): ClineTaskSessionEntry {
	return {
		summary: createDefaultSummary({ taskId, agentId: "cline" }),
		messages: [],
		activeAssistantMessageId: null,
		activeReasoningMessageId: null,
		toolMessageIdByToolCallId: new Map<string, string>(),
		toolInputByToolCallId: new Map<string, unknown>(),
		modelId: options.modelId ?? null,
	};
}

function applyEvent(input: {
	taskId?: string;
	entry?: ClineTaskSessionEntry;
	event: unknown;
	pendingTurnCancelTaskIds?: Set<string>;
	isClineProvider?: boolean;
}) {
	const taskId = input.taskId ?? "task-1";
	const entry = input.entry ?? createEntry(taskId);
	const summaries: RuntimeTaskSessionSummary[] = [];
	const messages: ClineTaskMessage[] = [];
	const pendingTurnCancelTaskIds = input.pendingTurnCancelTaskIds ?? new Set<string>();

	applyClineSessionEvent(
		{
			event: input.event,
			taskId,
			entry,
			pendingTurnCancelTaskIds,
			isClineProvider: input.isClineProvider ?? true,
			emitSummary: (summary) => {
				summaries.push(summary);
			},
			emitMessage: (_taskId, message) => {
				messages.push(message);
			},
		},
		new Map<string, ClineSdkAccumulatedUsage>(),
	);

	return {
		entry,
		summaries,
		messages,
		pendingTurnCancelTaskIds,
	};
}

describe("applyClineSessionEvent", () => {
	it("streams assistant text deltas into the active assistant message", () => {
		const entry = createEntry("task-1");

		const firstPass = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "Hello",
						accumulated: "Hello",
					},
				},
			},
		});

		const secondPass = applyEvent({
			entry,
			event: {
				type: "chunk",
				payload: {
					sessionId: "session-1",
					stream: "agent",
					chunk: " world",
				},
			},
		});

		expect(firstPass.messages).toHaveLength(1);
		expect(secondPass.messages).toHaveLength(1);
		expect(entry.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
		expect(entry.messages[0]?.content).toBe("Hello world");
		expect(secondPass.summaries.at(-1)?.state).toBe("running");
		expect(secondPass.summaries.at(-1)?.latestHookActivity?.hookEventName).toBe("assistant_delta");
		expect(secondPass.summaries.at(-1)?.latestHookActivity?.finalMessage).toBe("world");
	});

	it("keeps the full streamed assistant message in summary metadata", () => {
		const entry = createEntry("task-1");
		const longText = `${"Detailed handoff sentence ".repeat(12)}tail`;

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "text",
						text: longText,
						accumulated: longText,
					},
				},
			},
		});

		const latestHookActivity = result.summaries.at(-1)?.latestHookActivity;
		expect(latestHookActivity?.finalMessage).toBe(longText.trim());
		expect(latestHookActivity?.activityText?.length ?? 0).toBeLessThan(latestHookActivity?.finalMessage?.length ?? 0);
		expect(latestHookActivity?.activityText).toContain("…");
	});

	it("transitions into and back out of awaiting review around user-attention tools", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const toolStart = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolCallId: "tool-1",
						toolName: "ask_followup_question",
						input: { question: "Need approval?" },
					},
				},
			},
		});

		expect(toolStart.entry.summary.state).toBe("awaiting_review");
		expect(toolStart.entry.summary.reviewReason).toBe("hook");
		expect(toolStart.messages[0]?.role).toBe("tool");
		expect(toolStart.summaries.at(-1)?.latestHookActivity?.activityText).toBe(
			"Using ask_followup_question(Need approval?)",
		);
		expect(toolStart.summaries.at(-1)?.latestHookActivity?.toolInputSummary).toBe("Need approval?");

		const toolEnd = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_end",
						contentType: "tool",
						toolCallId: "tool-1",
						toolName: "ask_followup_question",
						output: { ok: true },
					},
				},
			},
		});

		expect(toolEnd.entry.summary.state).toBe("running");
		expect(toolEnd.entry.summary.reviewReason).toBeNull();
		expect(toolEnd.messages[0]?.meta?.hookEventName).toBe("tool_call_end");
		expect(toolEnd.summaries.at(-1)?.latestHookActivity?.activityText).toBe(
			"Completed ask_followup_question(Need approval?)",
		);
	});

	it("retains the last tool label while assistant text streams after a tool call", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolCallId: "tool-1",
						toolName: "Read",
						input: { file_path: "src/index.ts" },
					},
				},
			},
		});

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "text",
						text: "Looking at the file now",
						accumulated: "Looking at the file now",
					},
				},
			},
		});

		expect(result.summaries.at(-1)?.latestHookActivity?.hookEventName).toBe("assistant_delta");
		expect(result.summaries.at(-1)?.latestHookActivity?.toolName).toBe("Read");
		expect(result.summaries.at(-1)?.latestHookActivity?.toolInputSummary).toBe("src/index.ts");
	});

	it("summarizes read_files tool calls from the SDK files payload", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "content_start",
						contentType: "tool",
						toolCallId: "tool-1",
						toolName: "read_files",
						input: {
							files: [{ path: "src/index.ts", start_line: 3, end_line: 8 }, { path: "src/app.ts" }],
						},
					},
				},
			},
		});

		expect(result.summaries.at(-1)?.latestHookActivity?.activityText).toBe(
			"Using read_files(src/index.ts:3-8, src/app.ts)",
		);
		expect(result.summaries.at(-1)?.latestHookActivity?.toolInputSummary).toBe("src/index.ts:3-8, src/app.ts");
	});

	it("converts aborted done events with pending cancel state back to idle", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";
		const pendingTurnCancelTaskIds = new Set<string>(["task-1"]);

		const result = applyEvent({
			entry,
			pendingTurnCancelTaskIds,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "done",
						reason: "aborted",
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("idle");
		expect(result.entry.summary.reviewReason).toBeNull();
		expect(result.pendingTurnCancelTaskIds.has("task-1")).toBe(false);
		expect(result.summaries.at(-1)?.latestHookActivity?.hookEventName).toBe("turn_canceled");
	});

	it("moves completed done events into awaiting review with the final message attached", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "done",
						reason: "completed",
						text: "Done. Added the comment.",
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("hook");
		expect(result.entry.summary.latestHookActivity?.finalMessage).toBe("Done. Added the comment.");
		expect(result.messages[0]?.role).toBe("assistant");
		expect(result.messages[0]?.content).toBe("Done. Added the comment.");
	});

	it("keeps the previous preview when done events have no final text", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";
		entry.summary.latestHookActivity = {
			activityText: "Reviewing the final diff",
			toolName: "Read",
			toolInputSummary: "src/index.ts",
			finalMessage: "Reviewing the final diff",
			hookEventName: "assistant_delta",
			notificationType: null,
			source: "cline-sdk",
		};

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "done",
						reason: "completed",
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("hook");
		expect(result.entry.summary.latestHookActivity?.activityText).toBe("Reviewing the final diff");
		expect(result.entry.summary.latestHookActivity?.toolName).toBe("Read");
		expect(result.entry.summary.latestHookActivity?.toolInputSummary).toBe("src/index.ts");
		expect(result.entry.summary.latestHookActivity?.hookEventName).toBe("agent_end");
	});

	it("keeps awaiting-review sessions in review when a stale running status event arrives", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "awaiting_review";
		entry.summary.reviewReason = "attention";

		const result = applyEvent({
			entry,
			event: {
				type: "status",
				payload: {
					sessionId: "session-1",
					status: "running",
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("attention");
		expect(result.summaries.at(-1)?.state).toBe("awaiting_review");
	});

	it("surfaces recoverable agent errors in the summary without failing the task", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error('Missing API key for provider "cline".'),
						recoverable: true,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("running");
		expect(result.entry.summary.reviewReason).toBeNull();
		expect(result.entry.summary.latestHookActivity?.hookEventName).toBe("agent_error");
		expect(result.entry.summary.latestHookActivity?.activityText).toContain("Retrying after error");
		expect(result.messages).toHaveLength(1);
		expect(result.messages[0]?.role).toBe("system");
		expect(result.messages[0]?.content).toContain("Retrying:");
		expect(result.messages[0]?.content).toContain("Missing API key");
	});

	it("sets credit_limit notificationType and suppresses warningMessage for insufficient-balance errors from SDK", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error("402 Insufficient balance. Your Cline Credits balance is $0.00"),
						recoverable: false,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("error");
		expect(result.entry.summary.warningMessage).toBeNull();
		expect(result.entry.summary.latestHookActivity?.notificationType).toBe("credit_limit");
		expect(result.messages).toHaveLength(0);
	});

	it("preserves credit-limit metadata when a later done event closes the turn", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "awaiting_review";
		entry.summary.reviewReason = "error";
		entry.summary.latestHookActivity = {
			activityText: "Agent error: 402 Insufficient balance",
			toolName: null,
			toolInputSummary: null,
			finalMessage: "402 Insufficient balance. Your Cline Credits balance is $0.00",
			hookEventName: "agent_error",
			notificationType: "credit_limit",
			source: "cline-sdk",
		};

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "done",
						reason: "aborted",
					},
				},
			},
		});

		expect(result.entry.summary.latestHookActivity?.hookEventName).toBe("agent_end");
		expect(result.entry.summary.latestHookActivity?.notificationType).toBe("credit_limit");
	});

	it("forces credit-limit errors to non-recoverable even when SDK marks them recoverable", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error("402 Insufficient balance. Your Cline Credits balance is $0.00"),
						recoverable: true,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("error");
		expect(result.entry.summary.warningMessage).toBeNull();
		expect(result.entry.summary.latestHookActivity?.notificationType).toBe("credit_limit");
		expect(result.messages).toHaveLength(0);
	});

	it("suppresses recovery notices containing credit-limit text", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "notice",
						message:
							"The previous turn failed with 402 Insufficient balance. Retry and continue from the latest state",
						displayRole: "system",
						reason: "recovery",
					},
				},
			},
		});

		expect(result.messages).toHaveLength(0);
		expect(result.summaries).toHaveLength(0);
	});

	it("passes through credit-limit notices when reason is absent", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "notice",
						message: "402 Insufficient balance. Your Cline Credits balance is $0.00",
						displayRole: "system",
					},
				},
			},
		});

		expect(result.messages).toHaveLength(1);
		expect(result.messages[0]?.role).toBe("system");
	});

	it("passes through non-recovery notices even when they contain credit-limit text", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "notice",
						message: "402 Insufficient balance. Your Cline Credits balance is $0.00",
						displayRole: "system",
						reason: "info",
					},
				},
			},
		});

		expect(result.messages).toHaveLength(1);
		expect(result.messages[0]?.role).toBe("system");
	});

	it("detects credit-limit from agentEvent.message when error is absent", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: undefined,
						message: "402 Insufficient balance for this request",
						recoverable: true,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.latestHookActivity?.notificationType).toBe("credit_limit");
		expect(result.entry.summary.warningMessage).toBeNull();
	});

	it("does not detect credit-limit errors for non-Cline providers", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";

		const result = applyEvent({
			entry,
			isClineProvider: false,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error("402 Insufficient balance. Your Cline Credits balance is $0.00"),
						recoverable: false,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.latestHookActivity?.notificationType).toBeNull();
		expect(result.entry.summary.warningMessage).toBe("402 Insufficient balance. Your Cline Credits balance is $0.00");
	});

	it("keeps unrecoverable agent errors resumable", () => {
		const entry = createEntry("task-1");
		entry.summary.state = "running";
		entry.activeAssistantMessageId = "assistant-1";

		const result = applyEvent({
			entry,
			event: {
				type: "agent_event",
				payload: {
					sessionId: "session-1",
					event: {
						type: "error",
						error: new Error("Unauthorized"),
						recoverable: false,
						iteration: 1,
					},
				},
			},
		});

		expect(result.entry.summary.state).toBe("awaiting_review");
		expect(result.entry.summary.reviewReason).toBe("error");
		expect(result.entry.summary.warningMessage).toBe("Unauthorized");
		expect(result.entry.summary.latestHookActivity?.finalMessage).toBe("Unauthorized");
		expect(result.entry.activeAssistantMessageId).toBeNull();
	});
});

interface UsageEventPayload {
	type: "usage";
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	cost?: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCost?: number;
}

function makeUsageEvent(overrides: Partial<UsageEventPayload> = {}): unknown {
	const inputTokens = overrides.inputTokens ?? 0;
	const outputTokens = overrides.outputTokens ?? 0;
	return {
		type: "agent_event",
		payload: {
			sessionId: "session-1",
			event: {
				type: "usage",
				inputTokens,
				outputTokens,
				cacheReadTokens: overrides.cacheReadTokens ?? 0,
				cacheWriteTokens: overrides.cacheWriteTokens ?? 0,
				cost: overrides.cost ?? 0,
				totalInputTokens: overrides.totalInputTokens ?? inputTokens,
				totalOutputTokens: overrides.totalOutputTokens ?? outputTokens,
				...(overrides.totalCost !== undefined ? { totalCost: overrides.totalCost } : {}),
			} satisfies UsageEventPayload,
		},
	};
}

function makeDoneEvent(input: {
	reason?: "completed" | "aborted" | "error";
	text?: string;
	usage?: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens?: number;
		cacheWriteTokens?: number;
		cost?: number;
	};
}): unknown {
	return {
		type: "agent_event",
		payload: {
			sessionId: "session-1",
			event: {
				type: "done",
				reason: input.reason ?? "completed",
				text: input.text ?? "",
				iterations: 1,
				...(input.usage ? { usage: input.usage } : {}),
			},
		},
	};
}

function applyEventWithCumulator(
	perTaskUsage: Map<string, ClineSdkAccumulatedUsage>,
	input: {
		taskId?: string;
		entry?: ClineTaskSessionEntry;
		event: unknown;
		pendingTurnCancelTaskIds?: Set<string>;
		isClineProvider?: boolean;
	},
) {
	const taskId = input.taskId ?? "task-1";
	const entry = input.entry ?? createEntry(taskId);
	const summaries: RuntimeTaskSessionSummary[] = [];
	const messages: ClineTaskMessage[] = [];
	const pendingTurnCancelTaskIds = input.pendingTurnCancelTaskIds ?? new Set<string>();
	applyClineSessionEvent(
		{
			event: input.event,
			taskId,
			entry,
			pendingTurnCancelTaskIds,
			isClineProvider: input.isClineProvider ?? true,
			emitSummary: (summary) => {
				summaries.push(summary);
			},
			emitMessage: (_taskId, message) => {
				messages.push(message);
			},
		},
		perTaskUsage,
	);
	return { entry, summaries, messages };
}

describe("applyClineSessionEvent — usage handling", () => {
	it("emits a summary patch with cumulative totals on a single usage event", () => {
		const cumulator = new Map<string, ClineSdkAccumulatedUsage>();
		const entry = createEntry("task-1", { modelId: "claude-sonnet-4-5" });
		const result = applyEventWithCumulator(cumulator, {
			entry,
			event: makeUsageEvent({
				inputTokens: 1000,
				outputTokens: 500,
				cacheReadTokens: 200,
				cacheWriteTokens: 100,
				cost: 0.12,
				totalInputTokens: 1000,
				totalOutputTokens: 500,
				totalCost: 0.12,
			}),
		});
		expect(result.summaries).toHaveLength(1);
		const usage = result.summaries[0]?.usage;
		expect(usage).toMatchObject({
			inputTokens: 1000,
			outputTokens: 500,
			cacheReadTokens: 200,
			cacheWriteTokens: 100,
			totalCost: 0.12,
			costSource: "agent",
			modelId: "claude-sonnet-4-5",
		});
		expect(usage?.lastUpdatedAt).toEqual(expect.any(Number));
		expect(cumulator.get("task-1")).toEqual({
			inputTokens: 1000,
			outputTokens: 500,
			cacheReadTokens: 200,
			cacheWriteTokens: 100,
			totalCost: 0.12,
		});
	});

	it("cumulates cache-token deltas across two usage events", () => {
		const cumulator = new Map<string, ClineSdkAccumulatedUsage>();
		const entry = createEntry("task-1");
		applyEventWithCumulator(cumulator, {
			entry,
			event: makeUsageEvent({
				inputTokens: 100,
				outputTokens: 50,
				cacheReadTokens: 30,
				cacheWriteTokens: 10,
			}),
		});
		const second = applyEventWithCumulator(cumulator, {
			entry,
			event: makeUsageEvent({
				inputTokens: 200,
				outputTokens: 80,
				cacheReadTokens: 40,
				cacheWriteTokens: 20,
			}),
		});
		const latest = second.summaries[second.summaries.length - 1]?.usage;
		expect(latest?.inputTokens).toBe(300);
		expect(latest?.outputTokens).toBe(130);
		expect(latest?.cacheReadTokens).toBe(70);
		expect(latest?.cacheWriteTokens).toBe(30);
	});

	it("emits costSource: 'unknown' when totalCost is zero", () => {
		const cumulator = new Map<string, ClineSdkAccumulatedUsage>();
		const result = applyEventWithCumulator(cumulator, {
			event: makeUsageEvent({ inputTokens: 100, outputTokens: 50, cost: 0 }),
		});
		expect(result.summaries[0]?.usage?.costSource).toBe("unknown");
		expect(result.summaries[0]?.usage?.totalCost).toBeNull();
	});

	it("does NOT emit usage.regress on decreasing totalCost (no monotonic-skip guard at this layer)", () => {
		const cumulator = new Map<string, ClineSdkAccumulatedUsage>();
		const entry = createEntry("task-1");
		applyEventWithCumulator(cumulator, {
			entry,
			event: makeUsageEvent({ inputTokens: 100, cost: 0.5 }),
		});
		// Second event has lower per-event cost — accumulator just sums; no warn fires.
		const second = applyEventWithCumulator(cumulator, {
			entry,
			event: makeUsageEvent({ inputTokens: 100, cost: 0.1 }),
		});
		expect(second.summaries[second.summaries.length - 1]?.usage?.totalCost).toBeCloseTo(0.6);
	});

	it("done.usage normal-turn ordering: usage event then done with same totals stays at X (no double-count)", () => {
		const cumulator = new Map<string, ClineSdkAccumulatedUsage>();
		const entry = createEntry("task-1");
		applyEventWithCumulator(cumulator, {
			entry,
			event: makeUsageEvent({ inputTokens: 1000, outputTokens: 500, cost: 0.12 }),
		});
		const totalsAfterUsage = { ...cumulator.get("task-1") };
		const doneResult = applyEventWithCumulator(cumulator, {
			entry,
			event: makeDoneEvent({
				reason: "completed",
				usage: { inputTokens: 1000, outputTokens: 500, cost: 0.12 },
			}),
		});
		expect(cumulator.get("task-1")).toEqual(totalsAfterUsage);
		// done emit-summary path does NOT carry usage (cumulator non-empty means fallback skipped).
		const doneSummary = doneResult.summaries[doneResult.summaries.length - 1];
		expect(doneSummary?.usage?.inputTokens).toBe(1000);
		expect(doneSummary?.usage?.outputTokens).toBe(500);
	});

	it("done.usage first-turn abort: empty cumulator triggers fallback emit", () => {
		const cumulator = new Map<string, ClineSdkAccumulatedUsage>();
		const entry = createEntry("task-1", { modelId: "claude-sonnet-4-5" });
		const result = applyEventWithCumulator(cumulator, {
			entry,
			event: makeDoneEvent({
				reason: "aborted",
				usage: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 50, cost: 0.05 },
			}),
		});
		expect(cumulator.has("task-1")).toBe(true);
		const summary = result.summaries[result.summaries.length - 1];
		expect(summary?.usage?.inputTokens).toBe(200);
		expect(summary?.usage?.outputTokens).toBe(100);
		expect(summary?.usage?.cacheReadTokens).toBe(50);
		expect(summary?.usage?.totalCost).toBeCloseTo(0.05);
		expect(summary?.usage?.costSource).toBe("agent");
		expect(summary?.usage?.modelId).toBe("claude-sonnet-4-5");
	});

	it("done.usage multi-turn abort: cumulator non-empty so fallback does NOT fire (no double-count)", () => {
		const cumulator = new Map<string, ClineSdkAccumulatedUsage>();
		const entry = createEntry("task-1");
		applyEventWithCumulator(cumulator, {
			entry,
			event: makeUsageEvent({ inputTokens: 1000, outputTokens: 500, cost: 0.12 }),
		});
		const totalsBeforeDone = { ...cumulator.get("task-1") };
		const doneResult = applyEventWithCumulator(cumulator, {
			entry,
			event: makeDoneEvent({
				reason: "aborted",
				usage: { inputTokens: 9999, outputTokens: 9999, cost: 99 },
			}),
		});
		expect(cumulator.get("task-1")).toEqual(totalsBeforeDone);
		const summary = doneResult.summaries[doneResult.summaries.length - 1];
		expect(summary?.usage?.inputTokens).toBe(1000);
		expect(summary?.usage?.outputTokens).toBe(500);
	});

	it("session_cleared agent event drops the cumulator entry for that taskId only", () => {
		const cumulator = new Map<string, ClineSdkAccumulatedUsage>();
		applyEventWithCumulator(cumulator, {
			taskId: "task-1",
			event: makeUsageEvent({ inputTokens: 100 }),
		});
		applyEventWithCumulator(cumulator, {
			taskId: "task-2",
			event: makeUsageEvent({ inputTokens: 200 }),
		});
		expect(cumulator.size).toBe(2);
		applyEventWithCumulator(cumulator, {
			taskId: "task-1",
			event: {
				type: "agent_event",
				payload: { sessionId: "session-1", event: { type: "session_cleared" } },
			},
		});
		expect(cumulator.has("task-1")).toBe(false);
		expect(cumulator.has("task-2")).toBe(true);
	});

	it("long-running task: 100 usage events on a single taskId leave the map at size 1", () => {
		const cumulator = new Map<string, ClineSdkAccumulatedUsage>();
		const entry = createEntry("task-1");
		for (let index = 0; index < 100; index += 1) {
			applyEventWithCumulator(cumulator, {
				entry,
				event: makeUsageEvent({ inputTokens: 10, outputTokens: 5, cost: 0.001 }),
			});
		}
		expect(cumulator.size).toBe(1);
		expect(cumulator.get("task-1")?.inputTokens).toBe(1000);
		expect(cumulator.get("task-1")?.outputTokens).toBe(500);
		expect(cumulator.get("task-1")?.totalCost).toBeCloseTo(0.1);
	});

	it("SDK-equivalence: SDK accumulator matches a hand-rolled naive sum across a 20-event fixture", () => {
		// Drives the SDK's `accumulateClineSdkUsageTotals` against a hand-rolled naive
		// accumulator that simply sums each field per event. This pins the SDK's
		// per-event arithmetic against an independent reference rather than against
		// itself — so a regression in the SDK function (e.g. dropping `cacheReadTokens`,
		// double-adding `totalCost`) would be caught.
		// Do NOT promote to a real-SDK integration test.
		// SEE .plan/docs/node22-ci-hanging-tests-investigation.md
		const events = [
			{ inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0.01 },
			{ inputTokens: 200, outputTokens: 80, cacheReadTokens: 40, cacheWriteTokens: 0, totalCost: 0.02 },
			{ inputTokens: 50, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 10, totalCost: 0.005 },
			{ inputTokens: 150, outputTokens: 70, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0.015 },
			{ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0 },
			{ inputTokens: 80, outputTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 0, totalCost: 0.008 },
			{ inputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0.03 },
			{ inputTokens: 90, outputTokens: 45, cacheReadTokens: 0, cacheWriteTokens: 5, totalCost: 0.009 },
			{ inputTokens: 120, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0.012 },
			{ inputTokens: 250, outputTokens: 110, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0.025 },
			{ inputTokens: 60, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 0, totalCost: 0.006 },
			{ inputTokens: 200, outputTokens: 90, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0.02 },
			{ inputTokens: 70, outputTokens: 35, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0.007 },
			{ inputTokens: 180, outputTokens: 80, cacheReadTokens: 30, cacheWriteTokens: 5, totalCost: 0.018 },
			{ inputTokens: 40, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0.004 },
			{ inputTokens: 160, outputTokens: 70, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0.016 },
			{ inputTokens: 110, outputTokens: 55, cacheReadTokens: 15, cacheWriteTokens: 0, totalCost: 0.011 },
			{ inputTokens: 220, outputTokens: 95, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0.022 },
			{ inputTokens: 130, outputTokens: 65, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0.013 },
			{ inputTokens: 175, outputTokens: 85, cacheReadTokens: 25, cacheWriteTokens: 10, totalCost: 0.0175 },
		];
		let sdkAccumulated = createInitialClineSdkAccumulatedUsage();
		const naive = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0 };
		for (const event of events) {
			sdkAccumulated = accumulateClineSdkUsageTotals(sdkAccumulated, event);
			naive.inputTokens += event.inputTokens;
			naive.outputTokens += event.outputTokens;
			naive.cacheReadTokens += event.cacheReadTokens;
			naive.cacheWriteTokens += event.cacheWriteTokens;
			naive.totalCost += event.totalCost;
		}
		expect(sdkAccumulated.inputTokens).toBe(naive.inputTokens);
		expect(sdkAccumulated.outputTokens).toBe(naive.outputTokens);
		expect(sdkAccumulated.cacheReadTokens).toBe(naive.cacheReadTokens);
		expect(sdkAccumulated.cacheWriteTokens).toBe(naive.cacheWriteTokens);
		expect(sdkAccumulated.totalCost).toBeCloseTo(naive.totalCost);
		expect(Object.keys(sdkAccumulated).sort()).toEqual([
			"cacheReadTokens",
			"cacheWriteTokens",
			"inputTokens",
			"outputTokens",
			"totalCost",
		]);
	});

	it("ASSUMPTION CANARY: re-using a stale baseline diverges from sequentially advancing it", () => {
		// Documents the SDK assumption that ≤1 usage event fires per turn (the SDK's
		// internal `turnUsageBaseline` is reset at turn boundaries). Our local
		// cumulator advances baseline sequentially; if the SDK is ever observed to
		// emit 2+ usage events under the same baseline, results diverge — the cache
		// portion of the badge would silently double-count.
		//
		// This is a math-level demonstration: it pins that `accumulateClineSdkUsageTotals`
		// is NOT idempotent w.r.t. baseline reuse, so the per-event-baseline contract
		// is meaningful. A real lifecycle-level canary would require booting the SDK,
		// which we do NOT do per .plan/docs/node22-ci-hanging-tests-investigation.md.
		let local = createInitialClineSdkAccumulatedUsage();
		const staleBaseline = createInitialClineSdkAccumulatedUsage();
		const e1 = { inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0 };
		const e2 = { inputTokens: 80, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalCost: 0 };
		local = accumulateClineSdkUsageTotals(local, e1);
		local = accumulateClineSdkUsageTotals(local, e2);
		let sdkSession = accumulateClineSdkUsageTotals(staleBaseline, e1);
		sdkSession = accumulateClineSdkUsageTotals(staleBaseline, e2);
		expect(local).not.toEqual(sdkSession);
		expect(local.inputTokens).toBe(180);
		expect(sdkSession.inputTokens).toBe(80);
	});
});

describe("createClineSessionEventAdapter", () => {
	it("clearTaskUsage drops the per-task cumulator entry", () => {
		const adapter = createClineSessionEventAdapter();
		const entry = createEntry("task-1");
		adapter.applyEvent({
			event: makeUsageEvent({ inputTokens: 100 }),
			taskId: "task-1",
			entry,
			pendingTurnCancelTaskIds: new Set<string>(),
			isClineProvider: true,
			emitSummary: () => {},
			emitMessage: () => {},
		});
		expect(adapter.taskUsageSize()).toBe(1);
		expect(adapter.peekTaskUsage("task-1")?.inputTokens).toBe(100);
		adapter.clearTaskUsage("task-1");
		expect(adapter.taskUsageSize()).toBe(0);
		expect(adapter.peekTaskUsage("task-1")).toBeNull();
	});

	it("session_cleared agent event has the same effect as clearTaskUsage", () => {
		const adapter = createClineSessionEventAdapter();
		const entry = createEntry("task-1");
		adapter.applyEvent({
			event: makeUsageEvent({ inputTokens: 100 }),
			taskId: "task-1",
			entry,
			pendingTurnCancelTaskIds: new Set<string>(),
			isClineProvider: true,
			emitSummary: () => {},
			emitMessage: () => {},
		});
		adapter.applyEvent({
			event: {
				type: "agent_event",
				payload: { sessionId: "session-1", event: { type: "session_cleared" } },
			},
			taskId: "task-1",
			entry,
			pendingTurnCancelTaskIds: new Set<string>(),
			isClineProvider: true,
			emitSummary: () => {},
			emitMessage: () => {},
		});
		expect(adapter.taskUsageSize()).toBe(0);
	});

	it("regression: session restart for the same taskId requires clearTaskUsage to avoid stale-totals leak", () => {
		// Pins the invariant that `cline-task-session-service.ts` MUST call
		// `clearTaskUsage` at every `setTaskEntry` site (startTaskSession,
		// rebindPersistedTaskSession, clearTaskSession). Without the clear,
		// the next `usage` event in the second session accumulates ON TOP of
		// the first session's totals → over-reported badge.
		const adapter = createClineSessionEventAdapter();
		const firstSessionEntry = createEntry("task-1", { modelId: "claude-sonnet-4-5" });
		adapter.applyEvent({
			event: makeUsageEvent({ inputTokens: 1000, outputTokens: 500, cost: 0.12 }),
			taskId: "task-1",
			entry: firstSessionEntry,
			pendingTurnCancelTaskIds: new Set<string>(),
			isClineProvider: true,
			emitSummary: () => {},
			emitMessage: () => {},
		});
		expect(adapter.peekTaskUsage("task-1")?.inputTokens).toBe(1000);

		// Service's startTaskSession / rebindPersistedTaskSession contract: drop the
		// per-task cumulator BEFORE the new session emits its first `usage` event.
		adapter.clearTaskUsage("task-1");

		const secondSessionEntry = createEntry("task-1", { modelId: "claude-sonnet-4-5" });
		const summaries: RuntimeTaskSessionSummary[] = [];
		adapter.applyEvent({
			event: makeUsageEvent({ inputTokens: 50, outputTokens: 25, cost: 0.005 }),
			taskId: "task-1",
			entry: secondSessionEntry,
			pendingTurnCancelTaskIds: new Set<string>(),
			isClineProvider: true,
			emitSummary: (summary) => {
				summaries.push(summary);
			},
			emitMessage: () => {},
		});
		expect(summaries.at(-1)?.usage?.inputTokens).toBe(50);
		expect(summaries.at(-1)?.usage?.outputTokens).toBe(25);
		expect(summaries.at(-1)?.usage?.totalCost).toBeCloseTo(0.005);
	});

	it("two adapter instances do not share state", () => {
		const adapterA = createClineSessionEventAdapter();
		const adapterB = createClineSessionEventAdapter();
		const entry = createEntry("task-1");
		adapterA.applyEvent({
			event: makeUsageEvent({ inputTokens: 100 }),
			taskId: "task-1",
			entry,
			pendingTurnCancelTaskIds: new Set<string>(),
			isClineProvider: true,
			emitSummary: () => {},
			emitMessage: () => {},
		});
		expect(adapterA.taskUsageSize()).toBe(1);
		expect(adapterB.taskUsageSize()).toBe(0);
	});
});
