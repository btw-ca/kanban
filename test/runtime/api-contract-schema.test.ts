import { describe, expect, it } from "vitest";

import {
	runtimeBoardCardSchema,
	runtimeConfigResponseSchema,
	runtimeConfigSaveRequestSchema,
	runtimeTaskSessionStartRequestSchema,
} from "../../src/core/api-contract";

describe("runtimeBoardCardSchema model field (optionalNonEmptyString)", () => {
	const baseCard = {
		id: "task-1",
		prompt: "do something",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 2,
	};

	it("round-trips a valid model id", () => {
		const parsed = runtimeBoardCardSchema.parse({ ...baseCard, model: "gpt-5-codex" });
		expect(parsed.model).toBe("gpt-5-codex");
	});

	it("collapses whitespace-only input to undefined", () => {
		const parsed = runtimeBoardCardSchema.parse({ ...baseCard, model: "   " });
		expect(parsed.model).toBeUndefined();
	});

	it("trims surrounding whitespace from a value", () => {
		const parsed = runtimeBoardCardSchema.parse({ ...baseCard, model: "  gpt-5-codex  " });
		expect(parsed.model).toBe("gpt-5-codex");
	});

	it("treats omitted model as undefined (pre-feature card JSON parses cleanly)", () => {
		const parsed = runtimeBoardCardSchema.parse(baseCard);
		expect(parsed.model).toBeUndefined();
	});

	it("accepts a 200-character model id (inclusive max boundary)", () => {
		const value = "a".repeat(200);
		const parsed = runtimeBoardCardSchema.parse({ ...baseCard, model: value });
		expect(parsed.model).toBe(value);
	});

	it("rejects a 201-character model id", () => {
		const value = "a".repeat(201);
		expect(() => runtimeBoardCardSchema.parse({ ...baseCard, model: value })).toThrow();
	});
});

describe("runtimeTaskSessionStartRequestSchema model field (optionalNonEmptyString)", () => {
	const baseRequest = {
		taskId: "task-1",
		prompt: "go",
		baseRef: "main",
	};

	it("round-trips a valid model id", () => {
		const parsed = runtimeTaskSessionStartRequestSchema.parse({ ...baseRequest, model: "claude-sonnet-4-6" });
		expect(parsed.model).toBe("claude-sonnet-4-6");
	});

	it("collapses whitespace-only input to undefined", () => {
		const parsed = runtimeTaskSessionStartRequestSchema.parse({ ...baseRequest, model: "   " });
		expect(parsed.model).toBeUndefined();
	});

	it("accepts a 200-character model id (inclusive max boundary)", () => {
		const value = "a".repeat(200);
		const parsed = runtimeTaskSessionStartRequestSchema.parse({ ...baseRequest, model: value });
		expect(parsed.model).toBe(value);
	});

	it("rejects a 201-character model id", () => {
		const value = "a".repeat(201);
		expect(() => runtimeTaskSessionStartRequestSchema.parse({ ...baseRequest, model: value })).toThrow();
	});
});

describe("agentModelDefaults closed strict shape", () => {
	const baseResponse = {
		selectedAgentId: "codex" as const,
		selectedShortcutLabel: null,
		agentAutonomousModeEnabled: false,
		effectiveCommand: null,
		globalConfigPath: "/tmp/config.json",
		projectConfigPath: null,
		readyForReviewNotificationsEnabled: false,
		detectedCommands: [],
		agents: [],
		shortcuts: [],
		clineProviderSettings: {
			providerId: null,
			modelId: null,
			baseUrl: null,
			apiKeyConfigured: false,
			oauthProvider: null,
			oauthAccessTokenConfigured: false,
			oauthRefreshTokenConfigured: false,
			oauthAccountId: null,
			oauthExpiresAt: null,
		},
		commitPromptTemplate: "",
		openPrPromptTemplate: "",
		commitPromptTemplateDefault: "",
		openPrPromptTemplateDefault: "",
	};

	it("runtimeConfigResponseSchema accepts a valid agentModelDefaults map", () => {
		const parsed = runtimeConfigResponseSchema.parse({
			...baseResponse,
			agentModelDefaults: { codex: "gpt-5-codex", claude: "sonnet" },
		});
		expect(parsed.agentModelDefaults).toEqual({ codex: "gpt-5-codex", claude: "sonnet" });
	});

	it("runtimeConfigResponseSchema rejects agentModelDefaults containing 'cline' key", () => {
		expect(() =>
			runtimeConfigResponseSchema.parse({
				...baseResponse,
				agentModelDefaults: { cline: "x" },
			}),
		).toThrow();
	});

	it("runtimeConfigSaveRequestSchema rejects agentModelDefaults containing 'cline' key", () => {
		expect(() =>
			runtimeConfigSaveRequestSchema.parse({
				agentModelDefaults: { cline: "x" },
			}),
		).toThrow();
	});

	it("runtimeConfigSaveRequestSchema accepts a valid agentModelDefaults map", () => {
		const parsed = runtimeConfigSaveRequestSchema.parse({
			agentModelDefaults: { codex: "gpt-5-codex" },
		});
		expect(parsed.agentModelDefaults).toEqual({ codex: "gpt-5-codex" });
	});

	it("runtimeConfigSaveRequestSchema rejects unknown agent ids in agentModelDefaults", () => {
		expect(() =>
			runtimeConfigSaveRequestSchema.parse({
				agentModelDefaults: { someFutureAgent: "x" } as Record<string, string>,
			}),
		).toThrow();
	});
});
