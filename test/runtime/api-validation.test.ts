import { describe, expect, it } from "vitest";

import {
	parseHookIngestRequest,
	parseTaskSessionStartRequest,
	parseUsageIngestRequest,
	parseWorkspaceFileSearchRequest,
} from "../../src/core/api-validation";

describe("parseWorkspaceFileSearchRequest", () => {
	it("parses q and limit", () => {
		const parsed = parseWorkspaceFileSearchRequest(new URLSearchParams({ q: "  src/runtime ", limit: "25" }));
		expect(parsed).toEqual({
			query: "src/runtime",
			limit: 25,
		});
	});

	it("treats missing q as empty query", () => {
		const parsed = parseWorkspaceFileSearchRequest(new URLSearchParams({ limit: "10" }));
		expect(parsed).toEqual({
			query: "",
		});
	});

	it("does not accept legacy query alias", () => {
		const parsed = parseWorkspaceFileSearchRequest(new URLSearchParams({ query: "legacy" }));
		expect(parsed).toEqual({
			query: "",
		});
	});

	it("throws when limit is invalid", () => {
		expect(() => {
			parseWorkspaceFileSearchRequest(new URLSearchParams({ q: "board", limit: "0" }));
		}).toThrow("Invalid file search limit parameter.");
	});
});

describe("parseHookIngestRequest", () => {
	it("parses and trims task and workspace identifiers", () => {
		const parsed = parseHookIngestRequest({
			taskId: "  task-123  ",
			workspaceId: "  workspace-456  ",
			event: "to_review",
			metadata: {
				source: " claude ",
				activityText: " Using Read ",
			},
		});
		expect(parsed).toEqual({
			taskId: "task-123",
			workspaceId: "workspace-456",
			event: "to_review",
			metadata: {
				source: "claude",
				activityText: "Using Read",
				hookEventName: undefined,
				toolName: undefined,
				finalMessage: undefined,
				notificationType: undefined,
			},
		});
	});

	it("throws when workspaceId is missing", () => {
		expect(() => {
			parseHookIngestRequest({
				taskId: "task-1",
				workspaceId: "   ",
				event: "to_review",
			});
		}).toThrow("Missing workspaceId");
	});
});

describe("parseTaskSessionStartRequest", () => {
	it("parses resumeFromTrash and trims task identifiers", () => {
		const parsed = parseTaskSessionStartRequest({
			taskId: "  task-1  ",
			prompt: "",
			baseRef: "  main  ",
			resumeFromTrash: true,
		});
		expect(parsed).toEqual({
			taskId: "task-1",
			prompt: "",
			baseRef: "main",
			resumeFromTrash: true,
		});
	});
});

describe("parseUsageIngestRequest", () => {
	it("parses and trims task and workspace identifiers", () => {
		const parsed = parseUsageIngestRequest({
			taskId: "  task-123  ",
			workspaceId: "  workspace-456  ",
			source: "claude",
			modelId: "claude-sonnet-4-5",
			inputTokens: 100,
			outputTokens: 50,
		});
		expect(parsed).toEqual({
			taskId: "task-123",
			workspaceId: "workspace-456",
			source: "claude",
			modelId: "claude-sonnet-4-5",
			inputTokens: 100,
			outputTokens: 50,
		});
	});

	it("rejects taskId with path-traversal segments", () => {
		expect(() => {
			parseUsageIngestRequest({
				taskId: "../../etc/passwd",
				workspaceId: "workspace-1",
				source: "claude",
				modelId: null,
				inputTokens: 1,
				outputTokens: 1,
			});
		}).toThrow(/must match/);
	});

	it("rejects workspaceId with disallowed characters", () => {
		expect(() => {
			parseUsageIngestRequest({
				taskId: "task-1",
				workspaceId: "foo bar",
				source: "claude",
				modelId: null,
				inputTokens: 1,
				outputTokens: 1,
			});
		}).toThrow(/must match/);
	});

	it("rejects synthetic home-agent ids (colon-bearing) — out of scope for v1", () => {
		expect(() => {
			parseUsageIngestRequest({
				taskId: "__home_agent__:workspace:claude",
				workspaceId: "workspace-1",
				source: "claude",
				modelId: null,
				inputTokens: 1,
				outputTokens: 1,
			});
		}).toThrow(/must match/);
	});

	it("rejects reserved costSource 'third-party' on write", () => {
		expect(() => {
			parseUsageIngestRequest({
				taskId: "task-1",
				workspaceId: "workspace-1",
				source: "claude",
				modelId: "some-model",
				inputTokens: 100,
				outputTokens: 50,
				costSource: "third-party",
			});
		}).toThrow("reserved costSource");
	});

	it("rejects reserved costSource 'hub-billing' on write", () => {
		expect(() => {
			parseUsageIngestRequest({
				taskId: "task-1",
				workspaceId: "workspace-1",
				source: "claude",
				modelId: "some-model",
				inputTokens: 100,
				outputTokens: 50,
				costSource: "hub-billing",
			});
		}).toThrow("reserved costSource");
	});

	it("accepts non-reserved costSource values", () => {
		const parsed = parseUsageIngestRequest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			source: "codex",
			modelId: "gpt-5",
			inputTokens: 100,
			outputTokens: 50,
			costSource: "catalog",
		});
		expect(parsed.costSource).toBe("catalog");
	});

	it("rejects negative token counts at the route boundary", () => {
		expect(() => {
			parseUsageIngestRequest({
				taskId: "task-1",
				workspaceId: "workspace-1",
				source: "claude",
				modelId: null,
				inputTokens: -1,
				outputTokens: 0,
			});
		}).toThrow();
	});
});
