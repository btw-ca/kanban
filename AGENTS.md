This file captures tribal knowledge-the nuanced, non-obvious patterns that make the difference between a quick fix and hours of debugging.
When to add to this file:
- User had to intervene, correct, or hand-hold
- Multiple back-and-forth attempts were needed to get something working
- You discovered something that required reading many files to understand
- A change touched files you wouldn't have guessed
- Something worked differently than you expected
- User explicitly asks to add something
Proactively suggest additions when any of the above happen-don't wait to be asked.
What NOT to add: Stuff you can figure out from reading a few files, obvious patterns, or standard practices. This file should be high-signal, not comprehensive.

---

TypeScript principles
- No any types unless absolutely necessary.
- Check node_modules for external API type definitions instead of guessing.
- Prefer SDK-provided types, schemas, helpers, and model metadata over local redefinitions. For things like Cline SDK reasoning settings, use the SDK's source of truth whenever possible instead of recreating unions, support checks, or shapes in Kanban.
- NEVER use inline imports. No await import("./foo.js"), no import("pkg").Type in type positions, and no dynamic imports for types. Always use standard top-level imports.
- NEVER remove or downgrade code to fix type errors from outdated dependencies. Upgrade the dependency instead.

Code quality
- Write production-quality code, not prototypes
- Break components into small, single-responsibility files. 
- Extract shared logic into hooks and utilities. 
- Prioritize maintainability and clean architecture over speed. 
- Follow DRY principles and maintain clean architecture with clear separation of concerns.
- In `web-ui`, prefer `react-use` hooks (via `@/kanban/utils/react-use`) whenever possible
- Before adding custom utility code, evaluate whether a well-maintained third-party package can reduce complexity and long-term maintenance cost.

Architecture opinions
- Avoid thin shell wrappers that only forward props or relocate JSX for a single call site.
- Prefer extracting domain logic (state, effects, async orchestration) over presentation-only pass-through layers.
- Do not optimize for line count alone. Optimize for codebase navigability and clarity.

Git guardrails
- NEVER commit unless user asks.

GitHub issues
When reading issues:
- Always read all comments on the issue.
- Use this command to get everything in one call:
  gh issue view <number> --json title,body,comments,labels,state

When closing issues via commit:
- Include fixes #<number> or closes #<number> in the commit message. This automatically closes the issue when the commit is merged.

web-ui Stack
- Kanban web-ui uses Tailwind CSS v4 for styling, Radix UI for accessible headless primitives, and Lucide React for icons.
- Custom UI primitives live in `src/components/ui/` (button, dialog, tooltip, kbd, spinner, cn utility).
- Toast notifications use `sonner`. Import `{ toast }` from `"sonner"` or use `showAppToast` from `@/components/app-toaster`.

Styling mental model
- Use Tailwind utility classes as the primary styling system. Prefer `className` over inline `style={{}}`.
- Prefer Tailwind classes over adding custom CSS in `globals.css` when possible. Conditional Tailwind classes via `cn()` are better than CSS overrides for state-driven styling (e.g. selected/active variants). Reserve `globals.css` for things Tailwind can't express: complex selectors (sibling combinators, attribute selectors), app-level layout glue, or styles that genuinely need to cascade.
- Only use inline `style={{}}` for truly dynamic values (colors from props/variables, computed positions from drag-and-drop, runtime-dependent dimensions).
- The design system tokens are defined in `globals.css` inside `@theme { ... }`. Use Tailwind utilities that reference them: `bg-surface-0`, `text-text-primary`, `border-border`, etc.

Design tokens (defined in globals.css @theme)
- Surface hierarchy: `surface-0` (#1F2428, app bg / columns), `surface-1` (#24292E, navbar / project col / raised), `surface-2` (#2D3339, cards/inputs), `surface-3` (#353C43, hover), `surface-4` (#3E464E, pressed/scrollbars)
- Borders: `border` (#30363D, default), `border-bright` (#444C56, more visible), `border-focus` (#0084FF, focus rings)
- Text: `text-primary` (#E6EDF3), `text-secondary` (#8B949E), `text-tertiary` (#6E7681)
- Accent: `accent` (#0084FF), `accent-hover` (#339DFF)
- Status: `status-blue` (#4C9AFF), `status-green` (#3FB950), `status-orange` (#D29922), `status-red` (#F85149), `status-purple` (#A371F7), `status-gold` (#D4A72C)
- Border radius: `rounded-sm` (4px), `rounded-md` (6px), `rounded-lg` (8px), `rounded-xl` (12px)

UI primitives (src/components/ui/)
- `Button` from `@/components/ui/button`: `variant="default"|"primary"|"danger"|"ghost"`, `size="sm"|"md"`, `icon={<LucideIcon />}`, `fill`, children for text content.
- `Dialog`, `DialogHeader`, `DialogBody`, `DialogFooter` from `@/components/ui/dialog`: For modals. `DialogHeader` takes a `title` string.
- `AlertDialog`, `AlertDialogTitle`, `AlertDialogDescription`, `AlertDialogAction`, `AlertDialogCancel` from `@/components/ui/dialog`: For destructive confirmations.
- `Tooltip` from `@/components/ui/tooltip`: `<Tooltip content="text"><trigger/></Tooltip>`.
- `Spinner` from `@/components/ui/spinner`: `size` (number), `className`.
- `Kbd` from `@/components/ui/kbd`: Keyboard shortcut display.
- `cn` from `@/components/ui/cn`: Utility for conditional className joining.

Icons
- Use `lucide-react` for all icons. Import individual icons: `import { Settings, Plus, Play } from "lucide-react"`.
- Standard icon sizes: 14px for small buttons, 16px for default contexts.
- Pass icons as JSX elements to button `icon` prop: `icon={<Settings size={16} />}`.

Radix UI primitives
- Use Radix directly for headless behavior: `@radix-ui/react-popover`, `@radix-ui/react-dropdown-menu`, `@radix-ui/react-checkbox`, `@radix-ui/react-switch`, `@radix-ui/react-collapsible`, `@radix-ui/react-select`.
- Style Radix components with Tailwind classes. Use `data-[state=checked]:` for state-driven styling.

Dark theme
- The app is always in dark theme. Colors are set via CSS custom properties in `globals.css`.
- Surface hierarchy: `bg-surface-0` (app background) -> `bg-surface-1` (raised panels) -> `bg-surface-2` (cards/inputs) -> `bg-surface-3` (hover) -> `bg-surface-4` (pressed).
- Do NOT use Blueprint, Tailwind's light-mode defaults, or any `dark:` prefix. The theme is always dark.

Misc. tribal knowledge
- Kanban's native Cline agent is powered by the installed `@clinebot/core` and `@clinebot/llms` packages plus the local `src/cline-sdk/` boundary layer, so when Cline behavior is unclear, inspect those packages and `src/cline-sdk/` for the real implementation details.
- Kanban is launched from the user's shell and inherits its environment. For agent detection and task-agent startup, prefer direct PATH checks and direct process launches over spawning an interactive shell. Avoid `zsh -i`, shell fallback command discovery, or "launch shell then type command into it" on hot paths. On setups with heavy shell init like `conda` or `nvm`, doing that per task can freeze the runtime and even make new Terminal.app windows feel hung when several tasks start at once. It's fine to use an actual interactive shell for explicit shell terminals, not for normal agent session work.
- If CI hangs on Node 22 after tests seem to finish, suspect a live subprocess or SDK-host startup path before assuming a slow test body. Read `.plan/docs/node22-ci-hanging-tests-investigation.md` before repeating that investigation. `test/runtime/cline-sdk/cline-task-session-service.test.ts` was the big prior culprit because a unit-style suite was still booting the real Cline SDK host.
- When Kanban runs on a headless remote Linux instance (for example over SSH+tunnel), native folder picker commands may be unavailable (`zenity`/`kdialog`). Treat this as a normal remote-runtime limitation and use manual path entry fallback instead of requiring desktop packages.
- Per-task usage watermark file lives at `~/.cline/kanban/workspaces/<ws>/usage-watermarks/<task>.json`. If corrupted, transcript-rotated, or out-of-sync, delete it; the next Stop will re-scan and rebuild totals. The badge has an asymmetric primary/fallback recovery model: `task-usage.json` is the **primary** source (carries `modelId`, `costSource`, resolved cost); the watermark's `runningTotals` is the **fallback** (`recoverUsageFromWatermark` builds a tokens-only `RuntimeTaskUsage` when the sidecar entry is missing/corrupt). The reverse direction — re-scanning the transcript when the watermark is corrupt — works because the cumulative-replace contract makes recomputed totals matching the sidecar a no-op broadcast. Sidecar valid + watermark valid → sidecar wins; the watermark is NOT consulted (asymmetric ordering pinned by test). Total loss requires sidecar + watermark + transcript all missing/corrupt simultaneously.
- Codex cost tracking depends on the `token_count` rollout payload, which only exists in Codex CLI ≥ 0.98.0. Older Codex sessions silently emit no cost. Do not gate the badge UI on Codex version — the catalog-miss path already handles it gracefully.
- Catalog `pricing.{input, output, cacheRead, cacheWrite}` from `@clinebot/llms` is USD per **1,000,000 tokens**. The SDK does not document this anywhere — anchor: `claude-sonnet-4-5 → pricing.input=3 → $3 per 1M input tokens`. The constant `PRICING_TOKENS_PER_UNIT` in `src/cline-sdk/usage-pricing.ts` pins the unit; the canary tests in the same file catch a 1e6× regression. SDK doc-issue tracked in the JSDoc on `PRICING_TOKENS_PER_UNIT`.
- `RuntimeTaskUsage` follows a strict cumulative-replace contract enforced by a SHAPE-site + MUTATION-site split in `src/core/runtime-task-session-summary.ts`. Every `RuntimeTaskUsage` is built via `buildRuntimeTaskUsageFromAccumulator` (the SHAPE site — owns the field-by-field mapping from accumulator/route-input to schema, plus the `totalCost > 0 ? totalCost : null` and `costSource` decisions). The Codex/Claude paths swap it into the summary via `replaceTaskUsage` (the MUTATION site, called from `applyTaskUsage`). The Cline path uses `emitSummary`'s `Partial<RuntimeTaskSessionSummary>` spread — which still wholesale-replaces the top-level `usage` field through `updateSummary` — so it doesn't call `replaceTaskUsage` directly. Never accumulate or field-by-field merge into existing `summary.usage` — that breaks watcher-restart re-emission, dual-parser overlap, and out-of-order Codex deliveries (all of which depend on cumulative-replace being safe by construction). Grep `Cumulative-replace contract` to find every emit site.
- Per-task cost data lives in a sidecar `~/.cline/kanban/workspaces/<ws>/task-usage.json`, NOT inside `sessions.json`. Failure-domain isolation: a corrupted `task-usage.json` takes out badges; the board itself is unaffected. Lock-domain isolation: usage writes don't bump `meta.revision`, so they don't race against active task-title editing in web-ui. Hydration merges `task-usage.json` into `summary.usage` and prunes orphan entries (taskIds no longer in `sessions.json`).
- `startCodexSessionWatcher` runs **inside the `kanban codex-wrapper` child process** (`src/commands/hooks.ts:642-650`), not the runtime — it cannot reach the runtime catalog directly. Routing of usage events from watcher to runtime goes through `spawnBackgroundKanban` invoking `kanban hooks usage --source codex`, which then POSTs `hooks.usageIngest` over tRPC. Don't try to short-circuit by calling runtime code from inside the watcher.
- Silent-degrade categories (no cost shown when one was expected) are observable via `runtimeLogger.warnOnce(category, ctx)`. The full set of categories lives in `UsageWarnCategory` (`src/server/runtime-logger.ts`). Two backends: in-memory `Set` for runtime categories, version-scoped marker files at `<ws>/.usage-warnings/<category>.<version>` for CLI subprocess categories. When 'no badge appears' bug reports come in, check stderr and the marker files first.
