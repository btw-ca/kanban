import type { RuntimeAgentCatalogEntry } from "@runtime-agent-catalog";

import {
	formatClineReasoningEffortLabel,
	formatClineSelectedModelButtonText,
	resolveClineModelDisplayName,
} from "@/components/detail-panels/cline-model-picker-options";
import type { RuntimeAgentId, RuntimeTaskClineSettings } from "@/runtime/types";
import type { BoardCard } from "@/types";

export type TaskAgentModelLabelMode = "card" | "detail";

export type NonClineRuntimeAgentId = Exclude<RuntimeAgentId, "cline">;

export type AgentModelDefaultsMap = Partial<Record<NonClineRuntimeAgentId, string>>;

export interface TaskAgentModelLabelInput {
	card: Pick<BoardCard, "agentId" | "clineSettings" | "model">;
	defaultClineModelId: string | null | undefined;
	agentModelDefaults: AgentModelDefaultsMap | null | undefined;
	selectedAgentId: RuntimeAgentId | null | undefined;
	runtimeAgentCatalog: ReadonlyArray<Pick<RuntimeAgentCatalogEntry, "id">>;
	mode: TaskAgentModelLabelMode;
}

export interface TaskAgentModelLabelResult {
	label: string | null;
	fullModelId: string | null;
}

function isNonClineRuntimeAgentId(id: RuntimeAgentId): id is NonClineRuntimeAgentId {
	return id !== "cline";
}

export function buildTaskAgentModelLabel(input: TaskAgentModelLabelInput): TaskAgentModelLabelResult {
	const { card, defaultClineModelId, agentModelDefaults, selectedAgentId, runtimeAgentCatalog, mode } = input;

	const effectiveAgentId = card.agentId ?? selectedAgentId ?? null;
	const isInCatalog = effectiveAgentId !== null && runtimeAgentCatalog.some((entry) => entry.id === effectiveAgentId);
	// Treat unknown / unset agent as Cline (historic default) so the resolver never
	// silently emits a non-Cline label for a card whose agent isn't in the catalog.
	if (effectiveAgentId === null || !isInCatalog || !isNonClineRuntimeAgentId(effectiveAgentId)) {
		return resolveClineLabel(card.clineSettings, defaultClineModelId, mode);
	}

	const value = card.model ?? agentModelDefaults?.[effectiveAgentId] ?? null;
	return { label: value, fullModelId: value };
}

function resolveClineLabel(
	clineSettings: RuntimeTaskClineSettings | undefined,
	defaultClineModelId: string | null | undefined,
	mode: TaskAgentModelLabelMode,
): TaskAgentModelLabelResult {
	if (clineSettings === undefined) {
		// "card" mode preserves existing board-card.tsx behavior: no provider-default
		// fallback at the kanban-board surface when the user hasn't opened the picker.
		if (mode === "card") {
			return { label: null, fullModelId: null };
		}
		const resolved = defaultClineModelId ?? null;
		return {
			label: resolved ? resolveClineModelDisplayName(resolved) : null,
			fullModelId: resolved,
		};
	}

	const explicitReasoningLabel = clineSettings.reasoningEffort
		? formatClineReasoningEffortLabel(clineSettings.reasoningEffort)
		: !clineSettings.providerId && !clineSettings.modelId
			? "Default"
			: null;

	if (clineSettings.providerId && !clineSettings.modelId) {
		const providerLabel = `Provider: ${clineSettings.providerId}`;
		const label = explicitReasoningLabel ? `${providerLabel} (${explicitReasoningLabel})` : providerLabel;
		return { label, fullModelId: defaultClineModelId ?? null };
	}

	const effectiveModelId = clineSettings.modelId ?? defaultClineModelId ?? null;
	if (!effectiveModelId) {
		return {
			label: explicitReasoningLabel ? `Default model (${explicitReasoningLabel})` : null,
			fullModelId: null,
		};
	}

	const modelName = resolveClineModelDisplayName(effectiveModelId);
	const label = explicitReasoningLabel
		? `${modelName} (${explicitReasoningLabel})`
		: formatClineSelectedModelButtonText({
				modelName,
				reasoningEffort: "",
				showReasoningEffort: false,
			});
	return { label, fullModelId: effectiveModelId };
}
