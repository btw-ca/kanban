import type { SessionAccumulatedUsage } from "@clinebot/core";
import { describe, expectTypeOf, it } from "vitest";
import type { ClineSdkSessionAccumulatedUsage } from "../../../src/cline-sdk/sdk-runtime-boundary";

// Type-level pin: `SessionAccumulatedUsage.totalCost` is statically `number`
// (required, not nullable). This is what makes `acc.totalCost > 0`
// (vs `!= null`) the correct guard inside
// `buildRuntimeTaskUsageFromAccumulator` — `!= null` would be dead code.
// If the SDK ever changes the field to `number | null` or `number | undefined`,
// this test fails and forces a re-evaluation of the SHAPE-site logic.
//
// Two assertions, deliberately:
//   1. Direct SDK import — upstream-change tripwire (catches breaking SDK
//      changes even if the local boundary alias drifts).
//   2. Boundary alias — pins the actual contract `buildRuntime…` consumes
//      (`ClineSdkSessionAccumulatedUsage` from `sdk-runtime-boundary.ts`).
describe("SessionAccumulatedUsage shape", () => {
	it("totalCost is a required number (not nullable) — SDK import", () => {
		expectTypeOf<SessionAccumulatedUsage["totalCost"]>().toEqualTypeOf<number>();
	});

	it("totalCost is a required number (not nullable) — boundary alias", () => {
		expectTypeOf<ClineSdkSessionAccumulatedUsage["totalCost"]>().toEqualTypeOf<number>();
	});
});
