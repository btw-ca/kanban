import { resolveProviderModelCatalogKeys } from "@clinebot/llms";
import type { ModelPricing } from "@clinebot/shared";
import { describe, expect, it } from "vitest";
import {
	computeUsdFromTokens,
	PRICING_TOKENS_PER_UNIT,
	resolveCatalogPricing,
} from "../../../src/cline-sdk/usage-pricing";

describe("computeUsdFromTokens — pricing convention canaries", () => {
	it("input-only convention: 1M input × $3 → $3.00", () => {
		const pricing: ModelPricing = { input: 3, output: 0 };
		const result = computeUsdFromTokens(pricing, { inputTokens: PRICING_TOKENS_PER_UNIT, outputTokens: 0 });
		expect(result).toBeCloseTo(3, 10);
	});

	it("output-only convention: 500k output × $15 → $7.50", () => {
		const pricing: ModelPricing = { input: 0, output: 15 };
		const result = computeUsdFromTokens(pricing, {
			inputTokens: 0,
			outputTokens: PRICING_TOKENS_PER_UNIT / 2,
		});
		expect(result).toBeCloseTo(7.5, 10);
	});

	it("cache-only convention: 1M cacheRead × $0.30 + 1M cacheWrite × $3.75 → $4.05", () => {
		const pricing: ModelPricing = { input: 0, output: 0, cacheRead: 0.3, cacheWrite: 3.75 };
		const result = computeUsdFromTokens(pricing, {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: PRICING_TOKENS_PER_UNIT,
			cacheWriteTokens: PRICING_TOKENS_PER_UNIT,
		});
		expect(result).toBeCloseTo(4.05, 10);
	});

	it("input and cacheRead are summed independently — helper trusts caller's subtraction", () => {
		// 100k inputTokens × $0.50/M = $0.05; 50k cacheRead × $0.05/M = $0.0025 → $0.0525.
		// Pricing helper takes post-subtraction tokens — Codex's cached_input → input
		// adjustment is a parser-level concern. This test pins that the helper does
		// NOT do its own dedup, so a parser bug can't be hidden by accidental subtraction.
		const pricing: ModelPricing = { input: 0.5, output: 0, cacheRead: 0.05 };
		const result = computeUsdFromTokens(pricing, {
			inputTokens: 100_000,
			outputTokens: 0,
			cacheReadTokens: 50_000,
		});
		expect(result).toBeCloseTo(0.0525, 10);
	});
});

describe("resolveCatalogPricing — live catalog smokes", () => {
	it("claude-sonnet-4-5 resolves to a finite, positive input rate", () => {
		const pricing = resolveCatalogPricing("claude", "claude-sonnet-4-5");
		expect(pricing).not.toBeNull();
		expect(pricing?.input).toBeGreaterThan(0);
		expect(Number.isFinite(pricing?.input ?? Number.NaN)).toBe(true);
	});

	it("gpt-5 resolves to a finite, positive input rate", () => {
		const pricing = resolveCatalogPricing("codex", "gpt-5");
		expect(pricing).not.toBeNull();
		expect(pricing?.input).toBeGreaterThan(0);
		expect(Number.isFinite(pricing?.input ?? Number.NaN)).toBe(true);
	});

	it("claude-sonnet-4-5 AND its dated form claude-sonnet-4-5-20250929 both resolve > 0", () => {
		const undated = resolveCatalogPricing("claude", "claude-sonnet-4-5");
		const dated = resolveCatalogPricing("claude", "claude-sonnet-4-5-20250929");
		expect(undated?.input).toBeGreaterThan(0);
		expect(dated?.input).toBeGreaterThan(0);
	});
});

describe("resolveProviderModelCatalogKeys — ordering pin", () => {
	it("claude-code resolves to ['anthropic', 'claude-code'] in that order", () => {
		expect(resolveProviderModelCatalogKeys("claude-code")).toEqual(["anthropic", "claude-code"]);
	});

	it("openai-codex resolves to ['openai-native', 'openai-codex'] in that order", () => {
		expect(resolveProviderModelCatalogKeys("openai-codex")).toEqual(["openai-native", "openai-codex"]);
	});
});

describe("resolveCatalogPricing — unknown model", () => {
	it("returns null (NOT a zero-rate ModelPricing) for an unknown model", () => {
		const result = resolveCatalogPricing("claude", "definitely-not-a-real-model-xyz-9999");
		expect(result).toBeNull();
	});
});

describe("computeUsdFromTokens — cache-gate symmetry", () => {
	it("cache tokens with no cache pricing produces a finite total (gate prevents undefined * N → NaN)", () => {
		const pricing: ModelPricing = { input: 1, output: 1 };
		const result = computeUsdFromTokens(pricing, {
			inputTokens: 1_000,
			outputTokens: 1_000,
			cacheReadTokens: 1_000,
			cacheWriteTokens: 1_000,
		});
		expect(result).not.toBeNull();
		expect(Number.isFinite(result ?? Number.NaN)).toBe(true);
	});

	it("zero cache tokens with cache pricing present produces input+output only (clean 0 addend)", () => {
		const pricing: ModelPricing = { input: 1, output: 1, cacheRead: 0.5, cacheWrite: 0.5 };
		const result = computeUsdFromTokens(pricing, {
			inputTokens: 1_000_000,
			outputTokens: 1_000_000,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
		expect(result).toBeCloseTo(2, 10);
	});
});

describe("computeUsdFromTokens — partial-pricing defense", () => {
	it("returns null when pricing.input is missing even if pricing.output is set", () => {
		const pricing: ModelPricing = { output: 15 };
		const result = computeUsdFromTokens(pricing, { inputTokens: 1_000, outputTokens: 1_000 });
		expect(result).toBeNull();
	});

	it("returns null when pricing.output is missing even if pricing.input is set", () => {
		const pricing: ModelPricing = { input: 3 };
		const result = computeUsdFromTokens(pricing, { inputTokens: 1_000, outputTokens: 1_000 });
		expect(result).toBeNull();
	});
});
