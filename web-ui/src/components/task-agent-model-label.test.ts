import { describe, expect, it } from "vitest";

import {
	type AgentModelDefaultsMap,
	buildTaskAgentModelLabel,
	type TaskAgentModelLabelInput,
	type TaskAgentModelLabelMode,
} from "@/components/task-agent-model-label";
import type { RuntimeAgentId, RuntimeTaskClineSettings } from "@/runtime/types";
import type { BoardCard } from "@/types";

const TEST_AGENT_CATALOG: ReadonlyArray<{ id: RuntimeAgentId }> = [
	{ id: "claude" },
	{ id: "codex" },
	{ id: "cline" },
	{ id: "opencode" },
	{ id: "droid" },
	{ id: "kiro" },
	{ id: "gemini" },
];

const DEFAULT_CLINE_MODEL_ID = "openai/gpt-5.4";

interface CardOverrides {
	agentId?: RuntimeAgentId;
	clineSettings?: RuntimeTaskClineSettings;
	model?: string;
}

function buildCard(overrides: CardOverrides = {}): Pick<BoardCard, "agentId" | "clineSettings" | "model"> {
	return {
		...(overrides.agentId !== undefined ? { agentId: overrides.agentId } : {}),
		...(overrides.clineSettings !== undefined ? { clineSettings: overrides.clineSettings } : {}),
		...(overrides.model !== undefined ? { model: overrides.model } : {}),
	};
}

function buildInput(overrides: {
	card: Pick<BoardCard, "agentId" | "clineSettings" | "model">;
	mode: TaskAgentModelLabelMode;
	defaultClineModelId?: string | null;
	agentModelDefaults?: AgentModelDefaultsMap | null;
	selectedAgentId?: RuntimeAgentId | null;
}): TaskAgentModelLabelInput {
	return {
		card: overrides.card,
		mode: overrides.mode,
		defaultClineModelId: "defaultClineModelId" in overrides ? overrides.defaultClineModelId : DEFAULT_CLINE_MODEL_ID,
		agentModelDefaults: overrides.agentModelDefaults ?? undefined,
		selectedAgentId: "selectedAgentId" in overrides ? overrides.selectedAgentId : "cline",
		runtimeAgentCatalog: TEST_AGENT_CATALOG,
	};
}

describe("buildTaskAgentModelLabel — mode-policy (test 14b-bis)", () => {
	describe("Cline branch", () => {
		it("mode 'card' returns {null, null} when card has no clineSettings and no card.model", () => {
			const result = buildTaskAgentModelLabel(buildInput({ card: buildCard({ agentId: "cline" }), mode: "card" }));
			expect(result).toEqual({ label: null, fullModelId: null });
		});

		it("mode 'card' returns 'Provider: X' label when clineSettings.providerId is set without modelId", () => {
			const result = buildTaskAgentModelLabel(
				buildInput({
					card: buildCard({
						agentId: "cline",
						clineSettings: { providerId: "anthropic" },
					}),
					mode: "card",
				}),
			);
			expect(result.label).toBe("Provider: anthropic");
		});

		it("mode 'detail' returns the provider's resolved default for fullModelId when card has no override", () => {
			const result = buildTaskAgentModelLabel(buildInput({ card: buildCard({ agentId: "cline" }), mode: "detail" }));
			expect(result.fullModelId).toBe(DEFAULT_CLINE_MODEL_ID);
		});

		it("mode 'detail' returns null fullModelId when neither clineSettings nor defaultClineModelId is set", () => {
			const result = buildTaskAgentModelLabel(
				buildInput({
					card: buildCard({ agentId: "cline" }),
					defaultClineModelId: null,
					mode: "detail",
				}),
			);
			expect(result).toEqual({ label: null, fullModelId: null });
		});

		it("uses clineSettings.modelId for fullModelId when set (both modes)", () => {
			for (const mode of ["card", "detail"] as const) {
				const result = buildTaskAgentModelLabel(
					buildInput({
						card: buildCard({
							agentId: "cline",
							clineSettings: { modelId: "anthropic/claude-opus-4.6" },
						}),
						mode,
					}),
				);
				expect(result.fullModelId).toBe("anthropic/claude-opus-4.6");
				expect(result.label).toBe("Claude Opus 4.6");
			}
		});

		it("appends explicit reasoning effort to the model label", () => {
			const result = buildTaskAgentModelLabel(
				buildInput({
					card: buildCard({
						agentId: "cline",
						clineSettings: { modelId: "anthropic/claude-opus-4.6", reasoningEffort: "high" },
					}),
					mode: "card",
				}),
			);
			expect(result.label).toBe("Claude Opus 4.6 (High)");
		});

		it("returns 'Default model (<reasoning>)' when only reasoningEffort is set and no default model resolves", () => {
			const result = buildTaskAgentModelLabel(
				buildInput({
					card: buildCard({
						agentId: "cline",
						clineSettings: { reasoningEffort: "high" },
					}),
					defaultClineModelId: null,
					mode: "card",
				}),
			);
			expect(result).toEqual({ label: "Default model (High)", fullModelId: null });
		});
	});

	describe("non-Cline branch", () => {
		it("returns card.model when both card.model and agentModelDefaults are set (card wins, no badge)", () => {
			for (const mode of ["card", "detail"] as const) {
				const result = buildTaskAgentModelLabel(
					buildInput({
						card: buildCard({ agentId: "codex", model: "x" }),
						agentModelDefaults: { codex: "y" },
						selectedAgentId: "codex",
						mode,
					}),
				);
				expect(result).toEqual({ label: "x", fullModelId: "x" });
			}
		});

		it("returns the agent default when card.model is unset (default-only branch)", () => {
			for (const mode of ["card", "detail"] as const) {
				const result = buildTaskAgentModelLabel(
					buildInput({
						card: buildCard({ agentId: "codex" }),
						agentModelDefaults: { codex: "y" },
						selectedAgentId: "codex",
						mode,
					}),
				);
				expect(result).toEqual({ label: "y", fullModelId: "y" });
			}
		});

		it("returns {null, null} when both card.model and the agent default are unset", () => {
			for (const mode of ["card", "detail"] as const) {
				const result = buildTaskAgentModelLabel(
					buildInput({
						card: buildCard({ agentId: "codex" }),
						agentModelDefaults: undefined,
						selectedAgentId: "codex",
						mode,
					}),
				);
				expect(result).toEqual({ label: null, fullModelId: null });
			}
		});

		it("falls back to selectedAgentId when card.agentId is unset", () => {
			const result = buildTaskAgentModelLabel(
				buildInput({
					card: buildCard({ model: "from-card" }),
					selectedAgentId: "codex",
					mode: "card",
				}),
			);
			expect(result).toEqual({ label: "from-card", fullModelId: "from-card" });
		});

		it("routes through Cline when the effective agent id is missing from the runtime catalog", () => {
			const result = buildTaskAgentModelLabel({
				card: buildCard({ agentId: "codex", model: "from-card" }),
				defaultClineModelId: DEFAULT_CLINE_MODEL_ID,
				agentModelDefaults: { codex: "from-default" },
				selectedAgentId: "codex",
				runtimeAgentCatalog: [{ id: "cline" }],
				mode: "card",
			});
			expect(result).toEqual({ label: null, fullModelId: null });
		});
	});
});
