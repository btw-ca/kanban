/**
 * Catalog-based USD pricing for token-only agents (Claude Code transcripts,
 * Codex rollouts). Cline pricing is handled separately because the agent
 * already reports USD via `ClineSdkUsageEvent.totalCost`.
 *
 * SDK doc-issue (follow-up): file against `@clinebot/llms` to formalize the
 * USD-per-1,000,000-tokens convention on `ModelPricingSchema`. The SDK
 * currently documents the unit nowhere — see `PRICING_TOKENS_PER_UNIT` and
 * the canary tests in `usage-pricing.test.ts` for regression coverage.
 */
import { getGeneratedModelsForProvider, resolveProviderModelCatalogKeys } from "@clinebot/llms";
import type { ModelPricing } from "@clinebot/shared";

export type UsageSource = "claude" | "codex";

const SOURCE_TO_RUNTIME_PROVIDER: Record<UsageSource, string> = {
	claude: "claude-code",
	codex: "openai-codex",
};

/**
 * Resolve catalog pricing for a raw model string emitted by a Codex rollout
 * or Claude Code transcript. Returns null when the model is not in the bundled
 * catalog (unknown SKU, post-snapshot release, custom proxy, Ollama, or routed
 * provider whose markup is not modeled — Bedrock/Vertex/OpenRouter/Azure
 * return upstream-provider rates).
 *
 * Uses `resolveProviderModelCatalogKeys` (SDK source of truth) to obtain the
 * runtime-id → catalog-key fallback chain and walks it first-match-wins. This
 * sidesteps the empty-provider stub trap: `claude-code` and `openai-codex` are
 * runtime-id stubs with zero generated models, so the chain falls back to
 * `anthropic` / `openai-native` respectively.
 */
export function resolveCatalogPricing(source: UsageSource, rawModelId: string): ModelPricing | null {
	const runtimeProviderId = SOURCE_TO_RUNTIME_PROVIDER[source];
	const catalogKeys = resolveProviderModelCatalogKeys(runtimeProviderId);
	for (const key of catalogKeys) {
		const models = getGeneratedModelsForProvider(key);
		// Object.hasOwn guards against prototype-property collisions (e.g. a transcript
		// emitting "toString" or "constructor" as a model id).
		if (!Object.hasOwn(models, rawModelId)) {
			continue;
		}
		const entry = models[rawModelId];
		// NOTE: returned reference is into the SDK's memoized catalog. Callers must
		// treat it as read-only — mutating it would corrupt pricing process-wide.
		if (entry?.pricing) {
			return entry.pricing;
		}
	}
	return null;
}

/**
 * Per-million divisor — DO NOT REMOVE. Catalog pricing
 * (`pricing.{input, output, cacheRead, cacheWrite}`) is **USD per 1,000,000
 * tokens** by industry convention. The SDK does not document this anywhere
 * (no JSDoc, no helper, no enum). A naive `tokens * price` is off by 1e6.
 *
 * Anchor: `claude-sonnet-4-5 → pricing.input = 3 → $3 per 1M input tokens`.
 *
 * The canary tests in `usage-pricing.test.ts` and the live-catalog smoke
 * tests pin this convention against future regression and SDK shape changes.
 */
export const PRICING_TOKENS_PER_UNIT = 1_000_000;

/**
 * Compute USD cost from cumulative token totals. Returns null when pricing is
 * missing or the model has no input/output rates (defensive against partial
 * catalog entries) — the UI falls back to a tokens-only badge in those cases.
 *
 * Cache totals are added when both the token field and the corresponding
 * pricing rate are present. Codex's cached-input subtraction is a parser-level
 * concern; this helper takes already-subtracted token totals.
 */
export function computeUsdFromTokens(
	pricing: ModelPricing | null,
	tokens: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens?: number;
		cacheWriteTokens?: number;
	},
): number | null {
	if (!pricing || pricing.input == null || pricing.output == null) {
		return null;
	}
	const M = PRICING_TOKENS_PER_UNIT;
	const input = (tokens.inputTokens * pricing.input) / M;
	const output = (tokens.outputTokens * pricing.output) / M;
	// Gate cache addends on `pricing.* != null` (a real signal) rather than token
	// truthiness, so 0 / NaN / negative tokens flow through symmetrically with
	// inputTokens / outputTokens. Caller is expected to pass non-negative finite
	// integers; pricing helper does not validate (per AGENTS.md trust-internal).
	const cacheRead =
		pricing.cacheRead != null && tokens.cacheReadTokens != null
			? (tokens.cacheReadTokens * pricing.cacheRead) / M
			: 0;
	const cacheWrite =
		pricing.cacheWrite != null && tokens.cacheWriteTokens != null
			? (tokens.cacheWriteTokens * pricing.cacheWrite) / M
			: 0;
	return input + output + cacheRead + cacheWrite;
}
