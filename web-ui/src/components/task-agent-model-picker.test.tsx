import { act, type ReactNode, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UseTaskAgentModelPickerResult } from "@/components/task-agent-model-picker";
import type {
	RuntimeAgentId,
	RuntimeClineProviderCatalogItem,
	RuntimeClineProviderModel,
	RuntimeTaskClineSettings,
} from "@/runtime/types";

const fetchClineProviderCatalogMock = vi.hoisted(() => vi.fn());
const fetchClineProviderModelsMock = vi.hoisted(() => vi.fn());

vi.mock("@runtime-agent-catalog", () => ({
	getRuntimeLaunchSupportedAgentCatalog: vi.fn(() => [
		{ id: "cline", label: "Cline", binary: "cline" },
		{ id: "claude", label: "Claude Code", binary: "claude" },
	]),
}));

vi.mock("@/runtime/runtime-config-query", () => ({
	fetchClineProviderCatalog: fetchClineProviderCatalogMock,
	fetchClineProviderModels: fetchClineProviderModelsMock,
}));

vi.mock("@/components/ui/tooltip", () => ({
	Tooltip: ({ content, children }: { content?: ReactNode; children: ReactNode }) => (
		<span data-testid="tooltip" data-tooltip-content={typeof content === "string" ? content : ""}>
			{children}
		</span>
	),
	TooltipProvider: ({ children }: { children: ReactNode }) => children,
}));

function createProvider(
	id: string,
	name: string,
	enabled: boolean,
	defaultModelId: string | null = null,
): RuntimeClineProviderCatalogItem {
	return { id, name, oauthSupported: false, enabled, defaultModelId, baseUrl: null, supportsBaseUrl: false };
}

function createTaskClineSettings(settings?: RuntimeTaskClineSettings): RuntimeTaskClineSettings | undefined {
	return settings;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.restoreAllMocks();
});

describe("useTaskAgentModelPicker – clineProviderOptions", () => {
	it("shows all providers except the default, regardless of enabled flag", async () => {
		const catalog: RuntimeClineProviderCatalogItem[] = [
			createProvider("cline", "Cline", true),
			createProvider("openrouter", "OpenRouter", false),
			createProvider("anthropic", "Anthropic", false),
		];
		fetchClineProviderCatalogMock.mockResolvedValue(catalog);
		fetchClineProviderModelsMock.mockResolvedValue([]);

		let snapshot: UseTaskAgentModelPickerResult | null = null;
		const { useTaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		function Harness() {
			const result = useTaskAgentModelPicker({
				active: true,
				workspaceId: null,
				agentId: "cline",
				clineSettings: undefined,
				defaultAgentId: "cline",
				defaultProviderId: "cline",
				defaultModelId: null,
			});
			useEffect(() => {
				snapshot = result;
			});
			return null;
		}

		await act(async () => root.render(<Harness />));
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(snapshot).not.toBeNull();
		const options = snapshot!.clineProviderOptions;
		expect(options[0]).toEqual({ value: "", label: "Cline" });
		const nonDefault = options.slice(1);
		expect(nonDefault).toEqual([
			{ value: "openrouter", label: "OpenRouter" },
			{ value: "anthropic", label: "Anthropic" },
		]);
	});
	it("excludes the default provider from the explicit list", async () => {
		const catalog: RuntimeClineProviderCatalogItem[] = [
			createProvider("cline", "Cline", true),
			createProvider("anthropic", "Anthropic", true),
		];
		fetchClineProviderCatalogMock.mockResolvedValue(catalog);
		fetchClineProviderModelsMock.mockResolvedValue([]);

		let snapshot: UseTaskAgentModelPickerResult | null = null;
		const { useTaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		function Harness() {
			const result = useTaskAgentModelPicker({
				active: true,
				workspaceId: null,
				agentId: "cline",
				clineSettings: undefined,
				defaultAgentId: "cline",
				defaultProviderId: "anthropic",
				defaultModelId: null,
			});
			useEffect(() => {
				snapshot = result;
			});
			return null;
		}

		await act(async () => root.render(<Harness />));
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(snapshot).not.toBeNull();
		const options = snapshot!.clineProviderOptions;
		expect(options[0]).toEqual({ value: "", label: "Anthropic" });
		const values = options.slice(1).map((o) => o.value);
		expect(values).toContain("cline");
		expect(values).not.toContain("anthropic");
	});

	it("returns only the default option when catalog is empty", async () => {
		fetchClineProviderCatalogMock.mockResolvedValue([]);
		fetchClineProviderModelsMock.mockResolvedValue([]);

		let snapshot: UseTaskAgentModelPickerResult | null = null;
		const { useTaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		function Harness() {
			const result = useTaskAgentModelPicker({
				active: true,
				workspaceId: null,
				agentId: "cline",
				clineSettings: undefined,
				defaultAgentId: "cline",
				defaultProviderId: "cline",
				defaultModelId: null,
			});
			useEffect(() => {
				snapshot = result;
			});
			return null;
		}

		await act(async () => root.render(<Harness />));
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(snapshot).not.toBeNull();
		expect(snapshot!.clineProviderOptions).toEqual([{ value: "", label: "cline" }]);
	});
});

describe("useTaskAgentModelPicker – providerDefaultModels", () => {
	it("returns a map of provider ID → default model ID", async () => {
		const catalog: RuntimeClineProviderCatalogItem[] = [
			createProvider("anthropic", "Anthropic", true, "claude-opus-4-20250514"),
			createProvider("groq", "Groq", true, "llama-3.3-70b-versatile"),
			createProvider("openrouter", "OpenRouter", true), // no default model
		];
		fetchClineProviderCatalogMock.mockResolvedValue(catalog);
		fetchClineProviderModelsMock.mockResolvedValue([]);

		let snapshot: UseTaskAgentModelPickerResult | null = null;
		const { useTaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		function Harness() {
			const result = useTaskAgentModelPicker({
				active: true,
				workspaceId: null,
				agentId: "cline",
				clineSettings: undefined,
				defaultAgentId: "cline",
				defaultProviderId: "anthropic",
				defaultModelId: "claude-opus-4-20250514",
			});
			useEffect(() => {
				snapshot = result;
			});
			return null;
		}

		await act(async () => root.render(<Harness />));
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(snapshot).not.toBeNull();
		expect(snapshot!.providerDefaultModels).toEqual({
			anthropic: "claude-opus-4-20250514",
			groq: "llama-3.3-70b-versatile",
		});
	});
});

describe("useTaskAgentModelPicker – provider-aware model default label", () => {
	it("loads inherited models for managed OAuth providers and derives their catalog default model", async () => {
		const catalog: RuntimeClineProviderCatalogItem[] = [
			createProvider("cline", "Cline", true, "cline-sonnet"),
			createProvider("anthropic", "Anthropic", true, "claude-opus-4-20250514"),
		];
		const clineModels = [
			{ id: "cline-sonnet", name: "Cline Sonnet" },
			{ id: "cline-opus", name: "Cline Opus" },
		];
		fetchClineProviderCatalogMock.mockResolvedValue(catalog);
		fetchClineProviderModelsMock.mockResolvedValue(clineModels);

		let snapshot: UseTaskAgentModelPickerResult | null = null;
		const { useTaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		function Harness() {
			const result = useTaskAgentModelPicker({
				active: true,
				workspaceId: null,
				agentId: "cline",
				clineSettings: undefined,
				defaultAgentId: "cline",
				defaultProviderId: "cline",
				defaultModelId: null,
			});
			useEffect(() => {
				snapshot = result;
			});
			return null;
		}

		await act(async () => root.render(<Harness />));
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(fetchClineProviderModelsMock).toHaveBeenCalledWith(null, "cline");
		expect(snapshot).not.toBeNull();
		expect(snapshot!.providerModels).toEqual(clineModels);
		expect(snapshot!.effectiveDefaultModelId).toBe("cline-sonnet");
	});

	it("does not borrow the global default model for an overridden provider without a catalog default", async () => {
		const catalog: RuntimeClineProviderCatalogItem[] = [
			createProvider("anthropic", "Anthropic", true, "claude-opus-4-20250514"),
			createProvider("custom", "Custom Provider", true),
		];
		const customModels = [{ id: "custom/model-a", name: "Model A" }];
		fetchClineProviderCatalogMock.mockResolvedValue(catalog);
		fetchClineProviderModelsMock.mockResolvedValue(customModels);

		let snapshot: UseTaskAgentModelPickerResult | null = null;
		const { useTaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		function Harness() {
			const result = useTaskAgentModelPicker({
				active: true,
				workspaceId: null,
				agentId: "cline",
				clineSettings: createTaskClineSettings({ providerId: "custom" }),
				defaultAgentId: "cline",
				defaultProviderId: "anthropic",
				defaultModelId: "claude-opus-4-20250514",
			});
			useEffect(() => {
				snapshot = result;
			});
			return null;
		}

		await act(async () => root.render(<Harness />));
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(snapshot).not.toBeNull();
		expect(snapshot!.effectiveDefaultModelId).toBeNull();
		expect(snapshot!.clineModelOptions[0]).toEqual({ value: "", label: "Default" });
	});

	it("shows the selected provider's default model name when provider is overridden", async () => {
		const catalog: RuntimeClineProviderCatalogItem[] = [
			createProvider("anthropic", "Anthropic", true, "claude-opus-4-20250514"),
			createProvider("groq", "Groq", true, "llama-3.3-70b-versatile"),
		];
		const groqModels = [
			{ id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B" },
			{ id: "mixtral-8x7b-32768", name: "Mixtral 8x7B" },
		];
		fetchClineProviderCatalogMock.mockResolvedValue(catalog);
		fetchClineProviderModelsMock.mockResolvedValue(groqModels);

		let snapshot: UseTaskAgentModelPickerResult | null = null;
		const { useTaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		function Harness() {
			const result = useTaskAgentModelPicker({
				active: true,
				workspaceId: null,
				agentId: "cline",
				clineSettings: createTaskClineSettings({ providerId: "groq" }), // explicit provider override to groq
				defaultAgentId: "cline",
				defaultProviderId: "anthropic",
				defaultModelId: "claude-opus-4-20250514", // global default is Anthropic's model
			});
			useEffect(() => {
				snapshot = result;
			});
			return null;
		}

		await act(async () => root.render(<Harness />));
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(snapshot).not.toBeNull();
		// The first model option should show groq's default model, not the global Anthropic model
		const defaultOption = snapshot!.clineModelOptions[0]!;
		expect(defaultOption.value).toBe("");
		expect(defaultOption.label).toBe("Llama 3.3 70B");
	});

	it("shows the global default model when no provider override is set", async () => {
		const catalog: RuntimeClineProviderCatalogItem[] = [
			createProvider("anthropic", "Anthropic", true, "claude-opus-4-20250514"),
			createProvider("groq", "Groq", true, "llama-3.3-70b-versatile"),
		];
		const anthropicModels = [
			{ id: "claude-opus-4-20250514", name: "Claude Opus 4" },
			{ id: "claude-sonnet-4-20250514", name: "Claude Sonnet 4" },
		];
		fetchClineProviderCatalogMock.mockResolvedValue(catalog);
		fetchClineProviderModelsMock.mockResolvedValue(anthropicModels);

		let snapshot: UseTaskAgentModelPickerResult | null = null;
		const { useTaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		function Harness() {
			const result = useTaskAgentModelPicker({
				active: true,
				workspaceId: null,
				agentId: "cline",
				clineSettings: undefined, // no provider override
				defaultAgentId: "cline",
				defaultProviderId: "anthropic",
				defaultModelId: "claude-opus-4-20250514",
			});
			useEffect(() => {
				snapshot = result;
			});
			return null;
		}

		await act(async () => root.render(<Harness />));
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(snapshot).not.toBeNull();
		const defaultOption = snapshot!.clineModelOptions[0]!;
		expect(defaultOption.value).toBe("");
		expect(defaultOption.label).toBe("Claude Opus 4");
	});
});

describe("TaskAgentModelPicker – auto-reset invalid model selection", () => {
	it("resets clineModelId to the first real model when the selected model is not in the options list", async () => {
		const onClineSettingsChange = vi.fn();
		const modelOptions = [
			{ value: "", label: "Llama 3.3 70B" },
			{ value: "llama-3.3-70b-versatile", label: "Llama 3.3 70B" },
			{ value: "mixtral-8x7b-32768", label: "Mixtral 8x7B" },
		];

		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		await act(async () =>
			root.render(
				<TaskAgentModelPicker
					agentId={"cline" as RuntimeAgentId}
					onAgentIdChange={() => {}}
					clineSettings={createTaskClineSettings({
						providerId: "groq",
						modelId: "claude-opus-4-20250514",
					})}
					onClineSettingsChange={onClineSettingsChange}
					agentOptions={[{ value: "", label: "Cline" }]}
					clineProviderOptions={[{ value: "", label: "Anthropic" }]}
					clineModelOptions={modelOptions}
					isLoadingProviders={false}
					isLoadingModels={false}
					defaultAgentId={"cline" as RuntimeAgentId}
					defaultProviderId="anthropic"
				/>,
			),
		);

		// The effect should have fired and selected the first real model
		expect(onClineSettingsChange).toHaveBeenCalledWith({
			providerId: "groq",
			modelId: "llama-3.3-70b-versatile",
		});
	});

	it("does not reset when the selected model exists in the options list", async () => {
		const onClineSettingsChange = vi.fn();
		const modelOptions = [
			{ value: "", label: "Llama 3.3 70B" },
			{ value: "llama-3.3-70b-versatile", label: "Llama 3.3 70B" },
			{ value: "mixtral-8x7b-32768", label: "Mixtral 8x7B" },
		];

		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		await act(async () =>
			root.render(
				<TaskAgentModelPicker
					agentId={"cline" as RuntimeAgentId}
					onAgentIdChange={() => {}}
					clineSettings={createTaskClineSettings({
						providerId: "groq",
						modelId: "llama-3.3-70b-versatile",
					})}
					onClineSettingsChange={onClineSettingsChange}
					agentOptions={[{ value: "", label: "Cline" }]}
					clineProviderOptions={[{ value: "", label: "Groq" }]}
					clineModelOptions={modelOptions}
					isLoadingProviders={false}
					isLoadingModels={false}
					defaultAgentId={"cline" as RuntimeAgentId}
					defaultProviderId="anthropic"
				/>,
			),
		);

		expect(onClineSettingsChange).not.toHaveBeenCalled();
	});

	it("does not reset while models are still loading", async () => {
		const onClineSettingsChange = vi.fn();
		const modelOptions = [{ value: "", label: "Default" }];

		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		await act(async () =>
			root.render(
				<TaskAgentModelPicker
					agentId={"cline" as RuntimeAgentId}
					onAgentIdChange={() => {}}
					clineSettings={createTaskClineSettings({
						providerId: "groq",
						modelId: "claude-opus-4-20250514",
					})}
					onClineSettingsChange={onClineSettingsChange}
					agentOptions={[{ value: "", label: "Cline" }]}
					clineProviderOptions={[{ value: "", label: "Anthropic" }]}
					clineModelOptions={modelOptions}
					isLoadingProviders={false}
					isLoadingModels={true} // <-- still loading
					defaultAgentId={"cline" as RuntimeAgentId}
					defaultProviderId="anthropic"
				/>,
			),
		);

		expect(onClineSettingsChange).not.toHaveBeenCalled();
	});

	it("does not reset when model options only contain the default placeholder (race condition guard)", async () => {
		const onClineSettingsChange = vi.fn();
		// Only the "Default" placeholder — real models haven't loaded yet
		const modelOptions = [{ value: "", label: "Default" }];

		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		await act(async () =>
			root.render(
				<TaskAgentModelPicker
					agentId={"cline" as RuntimeAgentId}
					onAgentIdChange={() => {}}
					clineSettings={createTaskClineSettings({
						providerId: "groq",
						modelId: "mixtral-8x7b-32768",
					})}
					onClineSettingsChange={onClineSettingsChange}
					agentOptions={[{ value: "", label: "Cline" }]}
					clineProviderOptions={[{ value: "", label: "Groq" }]}
					clineModelOptions={modelOptions}
					isLoadingProviders={false}
					isLoadingModels={false} // <-- false (initial state before fetch sets it to true)
					defaultAgentId={"cline" as RuntimeAgentId}
					defaultProviderId="anthropic"
				/>,
			),
		);

		// Should NOT clear the model — the stale/empty options list should not trigger auto-correct
		expect(onClineSettingsChange).not.toHaveBeenCalled();
	});
});

describe("TaskAgentModelPicker – inherited default reasoning effort", () => {
	it("shows reasoning metadata for an inherited default model and opens reasoning choices immediately", async () => {
		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		await act(async () =>
			root.render(
				<TaskAgentModelPicker
					agentId={"cline" as RuntimeAgentId}
					onAgentIdChange={() => {}}
					clineSettings={undefined}
					onClineSettingsChange={() => {}}
					agentOptions={[{ value: "", label: "Cline" }]}
					clineProviderOptions={[{ value: "", label: "Cline" }]}
					clineModelOptions={[
						{ value: "", label: "GPT-5.4" },
						{ value: "openai/gpt-5.3-codex", label: "GPT-5.3 Codex" },
					]}
					effectiveDefaultModelId="openai/gpt-5.4"
					providerModels={[
						{ id: "openai/gpt-5.4", name: "GPT-5.4", supportsReasoningEffort: true },
						{ id: "openai/gpt-5.3-codex", name: "GPT-5.3 Codex", supportsReasoningEffort: true },
					]}
					isLoadingProviders={false}
					isLoadingModels={false}
					defaultAgentId={"cline" as RuntimeAgentId}
					defaultProviderId="cline"
					defaultReasoningEffort="high"
				/>,
			),
		);

		const settingsTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Override Agent Settings"),
		);
		expect(settingsTrigger).not.toBeUndefined();
		await act(async () => {
			(settingsTrigger as HTMLButtonElement).click();
		});

		expect(container.textContent).toContain("GPT-5.4 (High)");

		const trigger = document.getElementById("cline-chat-model-picker");
		expect(trigger).not.toBeNull();
		await act(async () => {
			(trigger as HTMLElement).click();
		});

		expect(document.body.textContent).toContain("Reasoning effort");
	});

	it("retains inherited reasoning effort until model capability data is available", async () => {
		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		const renderPicker = async (providerModels: RuntimeClineProviderModel[]) => {
			await act(async () =>
				root.render(
					<TaskAgentModelPicker
						agentId={"cline" as RuntimeAgentId}
						onAgentIdChange={() => {}}
						clineSettings={undefined}
						onClineSettingsChange={() => {}}
						agentOptions={[{ value: "", label: "Cline" }]}
						clineProviderOptions={[{ value: "", label: "Cline" }]}
						clineModelOptions={[
							{ value: "", label: "GPT-5.4" },
							{ value: "openai/gpt-5.3-codex", label: "GPT-5.3 Codex" },
						]}
						effectiveDefaultModelId="openai/gpt-5.4"
						providerModels={providerModels}
						isLoadingProviders={false}
						isLoadingModels={false}
						defaultAgentId={"cline" as RuntimeAgentId}
						defaultProviderId="cline"
						defaultReasoningEffort="high"
					/>,
				),
			);
		};

		await renderPicker([]);

		const settingsTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Override Agent Settings"),
		);
		expect(settingsTrigger).not.toBeUndefined();
		await act(async () => {
			(settingsTrigger as HTMLButtonElement).click();
		});

		await renderPicker([
			{ id: "openai/gpt-5.4", name: "GPT-5.4", supportsReasoningEffort: true },
			{ id: "openai/gpt-5.3-codex", name: "GPT-5.3 Codex", supportsReasoningEffort: true },
		]);

		expect(container.textContent).toContain("GPT-5.4 (High)");
	});

	it("persists a reasoning-only override when model stays on default", async () => {
		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");
		const onClineSettingsChange = vi.fn();

		await act(async () =>
			root.render(
				<TaskAgentModelPicker
					agentId={"cline" as RuntimeAgentId}
					onAgentIdChange={() => {}}
					clineSettings={undefined}
					onClineSettingsChange={onClineSettingsChange}
					agentOptions={[{ value: "", label: "Cline" }]}
					clineProviderOptions={[{ value: "", label: "Cline" }]}
					clineModelOptions={[
						{ value: "", label: "GPT-5.4" },
						{ value: "openai/gpt-5.3-codex", label: "GPT-5.3 Codex" },
					]}
					effectiveDefaultModelId="openai/gpt-5.4"
					providerModels={[
						{ id: "openai/gpt-5.4", name: "GPT-5.4", supportsReasoningEffort: true },
						{ id: "openai/gpt-5.3-codex", name: "GPT-5.3 Codex", supportsReasoningEffort: true },
					]}
					isLoadingProviders={false}
					isLoadingModels={false}
					defaultAgentId={"cline" as RuntimeAgentId}
					defaultProviderId="cline"
					defaultReasoningEffort="high"
				/>,
			),
		);

		const settingsTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Override Agent Settings"),
		);
		expect(settingsTrigger).not.toBeUndefined();
		await act(async () => {
			(settingsTrigger as HTMLButtonElement).click();
		});

		const modelTrigger = document.getElementById("cline-chat-model-picker");
		expect(modelTrigger).not.toBeNull();
		await act(async () => {
			(modelTrigger as HTMLElement).click();
		});

		const lowReasoningButton = Array.from(document.querySelectorAll("button")).find((button) =>
			button.textContent?.trim().toLowerCase().startsWith("low"),
		);
		expect(lowReasoningButton).not.toBeUndefined();
		await act(async () => {
			(lowReasoningButton as HTMLButtonElement).click();
		});

		expect(onClineSettingsChange).toHaveBeenLastCalledWith({
			reasoningEffort: "low",
		});
	});

	it("persists an explicit default reasoning override when the task inherits a global reasoning effort", async () => {
		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");
		const onClineSettingsChange = vi.fn();

		await act(async () =>
			root.render(
				<TaskAgentModelPicker
					agentId={"cline" as RuntimeAgentId}
					onAgentIdChange={() => {}}
					clineSettings={undefined}
					onClineSettingsChange={onClineSettingsChange}
					agentOptions={[{ value: "", label: "Cline" }]}
					clineProviderOptions={[{ value: "", label: "Cline" }]}
					clineModelOptions={[{ value: "", label: "GPT-5.4" }]}
					effectiveDefaultModelId="openai/gpt-5.4"
					providerModels={[{ id: "openai/gpt-5.4", name: "GPT-5.4", supportsReasoningEffort: true }]}
					isLoadingProviders={false}
					isLoadingModels={false}
					defaultAgentId={"cline" as RuntimeAgentId}
					defaultProviderId="cline"
					defaultReasoningEffort="high"
				/>,
			),
		);

		const settingsTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Override Agent Settings"),
		);
		expect(settingsTrigger).not.toBeUndefined();
		await act(async () => {
			(settingsTrigger as HTMLButtonElement).click();
		});

		const modelTrigger = document.getElementById("cline-chat-model-picker");
		expect(modelTrigger).not.toBeNull();
		await act(async () => {
			(modelTrigger as HTMLElement).click();
		});

		const defaultReasoningButton = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Default",
		);
		expect(defaultReasoningButton).not.toBeUndefined();
		await act(async () => {
			(defaultReasoningButton as HTMLButtonElement).click();
		});

		expect(onClineSettingsChange).toHaveBeenLastCalledWith({});
	});

	it("does not inherit the global reasoning effort for explicit task model overrides", async () => {
		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		await act(async () =>
			root.render(
				<TaskAgentModelPicker
					agentId={"cline" as RuntimeAgentId}
					onAgentIdChange={() => {}}
					clineSettings={createTaskClineSettings({
						modelId: "openai/gpt-5.3-codex",
					})}
					onClineSettingsChange={() => {}}
					agentOptions={[{ value: "", label: "Cline" }]}
					clineProviderOptions={[{ value: "", label: "Cline" }]}
					clineModelOptions={[
						{ value: "", label: "GPT-5.4" },
						{ value: "openai/gpt-5.3-codex", label: "GPT-5.3 Codex" },
					]}
					effectiveDefaultModelId="openai/gpt-5.4"
					providerModels={[
						{ id: "openai/gpt-5.4", name: "GPT-5.4", supportsReasoningEffort: true },
						{ id: "openai/gpt-5.3-codex", name: "GPT-5.3 Codex", supportsReasoningEffort: true },
					]}
					isLoadingProviders={false}
					isLoadingModels={false}
					defaultAgentId={"cline" as RuntimeAgentId}
					defaultProviderId="cline"
					defaultReasoningEffort="high"
				/>,
			),
		);

		const settingsTrigger = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Override Agent Settings"),
		);
		expect(settingsTrigger).not.toBeUndefined();
		await act(async () => {
			(settingsTrigger as HTMLButtonElement).click();
		});

		expect(container.textContent).toContain("GPT-5.3 Codex");
		expect(container.textContent).not.toContain("GPT-5.3 Codex (High)");
	});
});

// ---------------------------------------------------------------------------
// Non-Cline generic Model input branch
// ---------------------------------------------------------------------------

function setInputValue(input: HTMLInputElement, value: string): void {
	const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
	descriptor?.set?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
	const descriptor = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value");
	descriptor?.set?.call(select, value);
	select.dispatchEvent(new Event("change", { bubbles: true }));
}

async function openOverrideSettings(): Promise<void> {
	const trigger = Array.from(container.querySelectorAll("button")).find((b) =>
		b.textContent?.includes("Override Agent Settings"),
	);
	expect(trigger).not.toBeUndefined();
	await act(async () => {
		(trigger as HTMLButtonElement).click();
	});
}

function findModelInput(): HTMLInputElement | null {
	return container.querySelector<HTMLInputElement>("input[data-agent-id]");
}

const NON_CLINE_AGENT_OPTIONS = [
	{ value: "", label: "Cline" },
	{ value: "codex", label: "Codex" },
	{ value: "claude", label: "Claude Code" },
	{ value: "gemini", label: "Gemini" },
	{ value: "opencode", label: "OpenCode" },
	{ value: "droid", label: "Droid" },
	{ value: "kiro", label: "Kiro" },
];

describe("TaskAgentModelPicker – non-Cline generic Model input", () => {
	it.each([
		["codex", "e.g. gpt-5-codex"],
		["claude", "e.g. sonnet"],
		["gemini", "e.g. gemini-2.5-flash"],
		["opencode", "provider/model — e.g. anthropic/claude-sonnet-4-5"],
	] as const)(
		"renders an editable Model input with the correct placeholder for %s (Test 20)",
		async (agentId, expectedPlaceholder) => {
			const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");
			await act(async () =>
				root.render(
					<TaskAgentModelPicker
						agentId={agentId as RuntimeAgentId}
						onAgentIdChange={() => {}}
						clineSettings={undefined}
						onClineSettingsChange={() => {}}
						model={undefined}
						onModelChange={() => {}}
						agentOptions={NON_CLINE_AGENT_OPTIONS}
						clineProviderOptions={[]}
						clineModelOptions={[]}
						isLoadingProviders={false}
						isLoadingModels={false}
						defaultAgentId={"cline" as RuntimeAgentId}
					/>,
				),
			);

			await openOverrideSettings();

			const input = findModelInput();
			expect(input).not.toBeNull();
			expect(input!.getAttribute("data-agent-id")).toBe(agentId);
			expect(input!.placeholder).toBe(expectedPlaceholder);
			expect(input!.disabled).toBe(false);
			expect(input!.getAttribute("aria-disabled")).toBeNull();
		},
	);

	it("does not render the Cline provider/model pickers for a non-Cline agent (Test 20)", async () => {
		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");
		await act(async () =>
			root.render(
				<TaskAgentModelPicker
					agentId={"codex" as RuntimeAgentId}
					onAgentIdChange={() => {}}
					clineSettings={undefined}
					onClineSettingsChange={() => {}}
					model={undefined}
					onModelChange={() => {}}
					agentOptions={NON_CLINE_AGENT_OPTIONS}
					clineProviderOptions={[{ value: "", label: "Anthropic" }]}
					clineModelOptions={[{ value: "", label: "Claude" }]}
					isLoadingProviders={false}
					isLoadingModels={false}
					defaultAgentId={"cline" as RuntimeAgentId}
				/>,
			),
		);

		await openOverrideSettings();

		expect(container.querySelector("#cline-chat-model-picker")).toBeNull();
		expect(findModelInput()).not.toBeNull();
	});

	it("calls onModelChange with the typed value, and undefined when cleared", async () => {
		const onModelChange = vi.fn();
		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");
		await act(async () =>
			root.render(
				<TaskAgentModelPicker
					agentId={"codex" as RuntimeAgentId}
					onAgentIdChange={() => {}}
					clineSettings={undefined}
					onClineSettingsChange={() => {}}
					model={"gpt-5-codex"}
					onModelChange={onModelChange}
					agentOptions={NON_CLINE_AGENT_OPTIONS}
					clineProviderOptions={[]}
					clineModelOptions={[]}
					isLoadingProviders={false}
					isLoadingModels={false}
					defaultAgentId={"cline" as RuntimeAgentId}
				/>,
			),
		);

		await openOverrideSettings();

		const input = findModelInput();
		expect(input).not.toBeNull();
		expect(input!.value).toBe("gpt-5-codex");

		await act(async () => {
			setInputValue(input!, "claude-sonnet-4-5");
		});
		expect(onModelChange).toHaveBeenLastCalledWith("claude-sonnet-4-5");

		await act(async () => {
			setInputValue(input!, "");
		});
		expect(onModelChange).toHaveBeenLastCalledWith(undefined);
	});

	it("input value is a controlled mirror of card.model and does not preserve transient typing across an agent flip (Test 20a)", async () => {
		const onModelChange = vi.fn();
		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");

		function Harness(): ReactNode {
			const [agentId, setAgentId] = useState<RuntimeAgentId | undefined>("codex");
			return (
				<>
					<button type="button" id="harness-flip-cline" onClick={() => setAgentId("cline")}>
						flip-cline
					</button>
					<button type="button" id="harness-flip-codex" onClick={() => setAgentId("codex")}>
						flip-codex
					</button>
					<TaskAgentModelPicker
						agentId={agentId}
						onAgentIdChange={(value) => setAgentId(value)}
						clineSettings={undefined}
						onClineSettingsChange={() => {}}
						model={undefined}
						onModelChange={onModelChange}
						agentOptions={NON_CLINE_AGENT_OPTIONS}
						clineProviderOptions={[{ value: "", label: "Anthropic" }]}
						clineModelOptions={[{ value: "", label: "Claude" }]}
						isLoadingProviders={false}
						isLoadingModels={false}
						defaultAgentId={"cline" as RuntimeAgentId}
					/>
				</>
			);
		}

		await act(async () => root.render(<Harness />));
		await openOverrideSettings();

		const initialInput = findModelInput();
		expect(initialInput).not.toBeNull();
		expect(initialInput!.getAttribute("data-agent-id")).toBe("codex");

		// Type "foo"; the harness deliberately does NOT echo the change into card.model.
		await act(async () => {
			setInputValue(initialInput!, "foo");
		});
		expect(onModelChange).toHaveBeenCalledWith("foo");

		// Flip to Cline → generic input unmounts.
		await act(async () => {
			(document.getElementById("harness-flip-cline") as HTMLButtonElement).click();
		});
		expect(findModelInput()).toBeNull();

		// Flip back to Codex → the input should mirror card.model (undefined → ""), NOT "foo".
		await act(async () => {
			(document.getElementById("harness-flip-codex") as HTMLButtonElement).click();
		});
		const restoredInput = findModelInput();
		expect(restoredInput).not.toBeNull();
		expect(restoredInput!.value).toBe("");
		expect(restoredInput!.value).not.toBe("foo");
	});

	it("Cline → Codex → Cline restores the Cline picker state cleanly (Test 5)", async () => {
		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");
		const captured: { clineSettings: RuntimeTaskClineSettings | undefined } = { clineSettings: undefined };

		function Harness(): ReactNode {
			const [agentId, setAgentId] = useState<RuntimeAgentId | undefined>("cline");
			const [clineSettings, setClineSettings] = useState<RuntimeTaskClineSettings | undefined>({
				providerId: "anthropic",
				modelId: "claude-sonnet-4-5",
			});
			captured.clineSettings = clineSettings;
			return (
				<>
					<select id="harness-agent-select" value={agentId ?? ""} onChange={() => {}} />
					<TaskAgentModelPicker
						agentId={agentId}
						onAgentIdChange={(value) => setAgentId(value)}
						clineSettings={clineSettings}
						onClineSettingsChange={(value) => setClineSettings(value)}
						model={undefined}
						onModelChange={() => {}}
						agentOptions={NON_CLINE_AGENT_OPTIONS}
						clineProviderOptions={[{ value: "", label: "Anthropic" }]}
						clineModelOptions={[{ value: "", label: "Claude" }]}
						isLoadingProviders={false}
						isLoadingModels={false}
						defaultAgentId={"cline" as RuntimeAgentId}
						defaultProviderId="anthropic"
					/>
				</>
			);
		}

		await act(async () => root.render(<Harness />));
		await openOverrideSettings();

		// Initially: Cline branch visible (provider trigger present), no generic Model input.
		expect(container.querySelector("#cline-chat-model-picker")).not.toBeNull();
		expect(findModelInput()).toBeNull();

		// Flip agent to Codex via the picker's own NativeSelect — exercises the in-component
		// onChange handler that is supposed to clear clineSettings on flip-away.
		const agentSelects = Array.from(container.querySelectorAll("select"));
		const pickerAgentSelect = agentSelects.find((s) => s.id !== "harness-agent-select");
		expect(pickerAgentSelect).not.toBeUndefined();
		await act(async () => {
			setSelectValue(pickerAgentSelect as HTMLSelectElement, "codex");
		});

		// Cline branch gone, generic Model input present, clineSettings cleared by the picker.
		expect(container.querySelector("#cline-chat-model-picker")).toBeNull();
		expect(findModelInput()).not.toBeNull();
		expect(captured.clineSettings).toBeUndefined();

		// Flip back to Cline.
		const agentSelectsAfter = Array.from(container.querySelectorAll("select"));
		const pickerAgentSelectAfter = agentSelectsAfter.find((s) => s.id !== "harness-agent-select");
		await act(async () => {
			setSelectValue(pickerAgentSelectAfter as HTMLSelectElement, "");
		});

		// Cline branch back, no leftover generic Model input.
		expect(container.querySelector("#cline-chat-model-picker")).not.toBeNull();
		expect(findModelInput()).toBeNull();
	});

	it.each([
		["droid", "Model selection unavailable", "Droid doesn't support model selection from Kanban yet."],
		[
			"kiro",
			"Configured via ~/.kiro/agents/kanban.json",
			"Kiro reads its model from ~/.kiro/agents/kanban.json — edit that file to change it.",
		],
	] as const)(
		"renders %s as disabled, focusable-span-wrapped, with the agent-specific tooltip (Test 21)",
		async (agentId, expectedPlaceholder, expectedTooltip) => {
			const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");
			await act(async () =>
				root.render(
					<TaskAgentModelPicker
						agentId={agentId as RuntimeAgentId}
						onAgentIdChange={() => {}}
						clineSettings={undefined}
						onClineSettingsChange={() => {}}
						model={undefined}
						onModelChange={() => {}}
						agentOptions={NON_CLINE_AGENT_OPTIONS}
						clineProviderOptions={[]}
						clineModelOptions={[]}
						isLoadingProviders={false}
						isLoadingModels={false}
						defaultAgentId={"cline" as RuntimeAgentId}
					/>,
				),
			);

			await openOverrideSettings();

			const input = findModelInput();
			expect(input).not.toBeNull();
			expect(input!.getAttribute("data-agent-id")).toBe(agentId);
			expect(input!.disabled).toBe(true);
			expect(input!.getAttribute("aria-disabled")).toBe("true");
			expect(input!.placeholder).toBe(expectedPlaceholder);

			// Radix-Tooltip-firing wrapper: a focusable <span tabIndex={0}> directly enclosing the input.
			const wrapper = input!.parentElement;
			expect(wrapper).not.toBeNull();
			expect(wrapper!.tagName).toBe("SPAN");
			expect(wrapper!.getAttribute("tabindex")).toBe("0");

			// Tooltip is mocked to expose its content via data-tooltip-content; assert it equals the
			// literal copy from AGENT_MODEL_ROW_SPECS (single source of truth).
			const tooltipNode = wrapper!.closest('[data-testid="tooltip"]');
			expect(tooltipNode).not.toBeNull();
			expect(tooltipNode!.getAttribute("data-tooltip-content")).toBe(expectedTooltip);
		},
	);

	it("preserves a previously stored card.model value in the disabled Droid/Kiro input", async () => {
		const { TaskAgentModelPicker } = await import("@/components/task-agent-model-picker");
		await act(async () =>
			root.render(
				<TaskAgentModelPicker
					agentId={"droid" as RuntimeAgentId}
					onAgentIdChange={() => {}}
					clineSettings={undefined}
					onClineSettingsChange={() => {}}
					model={"some-stored-model"}
					onModelChange={() => {}}
					agentOptions={NON_CLINE_AGENT_OPTIONS}
					clineProviderOptions={[]}
					clineModelOptions={[]}
					isLoadingProviders={false}
					isLoadingModels={false}
					defaultAgentId={"cline" as RuntimeAgentId}
				/>,
			),
		);

		await openOverrideSettings();

		const input = findModelInput();
		expect(input).not.toBeNull();
		expect(input!.value).toBe("some-stored-model");
	});

	it("exposes AGENT_MODEL_ROW_SPECS as the single source of truth for placeholders + tooltips", async () => {
		const { AGENT_MODEL_ROW_SPECS } = await import("@/components/task-agent-model-picker");
		expect(AGENT_MODEL_ROW_SPECS.codex.placeholder).toBe("e.g. gpt-5-codex");
		expect(AGENT_MODEL_ROW_SPECS.claude.placeholder).toBe("e.g. sonnet");
		expect(AGENT_MODEL_ROW_SPECS.gemini.placeholder).toBe("e.g. gemini-2.5-flash");
		expect(AGENT_MODEL_ROW_SPECS.opencode.placeholder).toBe("provider/model — e.g. anthropic/claude-sonnet-4-5");
		expect(AGENT_MODEL_ROW_SPECS.opencode.tooltip).toBe("Use provider/model — e.g. anthropic/claude-sonnet-4-5.");
		expect(AGENT_MODEL_ROW_SPECS.droid.tooltip).toBe("Droid doesn't support model selection from Kanban yet.");
		expect(AGENT_MODEL_ROW_SPECS.droid.disabled).toBe(true);
		expect(AGENT_MODEL_ROW_SPECS.kiro.tooltip).toBe(
			"Kiro reads its model from ~/.kiro/agents/kanban.json — edit that file to change it.",
		);
		expect(AGENT_MODEL_ROW_SPECS.kiro.disabled).toBe(true);
	});
});
