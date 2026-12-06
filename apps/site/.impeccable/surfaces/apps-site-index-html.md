---
version: 2
slug: "apps-site-index-html"
primary_target: "apps/site/index.html"
related_targets: ["apps/web/index.html", "packages/ui/src/styles/theme.css"]
---

# AgentFlow public site (apps/site)

Scope: public project site, Persuade mode. Routes `/`, `/evidence`, `/docs`, not-found.
Audience: engineers evaluating adoption; reviewers judging the research (PRODUCT.md).
Job: show the mechanism surviving SIGKILL, then send engineers to Docs and reviewers to Evidence.
Proof: build-time `virtual:evidence` from the campaigns cited in README §15 only; measured and simulated kept apart.
Build path: code-led. The visual reference is a minimal monochrome product site (salhakar.com, supplied by the owner on
2026-12-06): white ground, light display headline, framed product preview on a darkening floor.

## Direction contract

THESIS: The Monochrome Ledger. A run's history is shown as a calm product window; the crash is the one inverted row.
Everything else is black, white and hairlines, so provenance and state carry the contrast.

OWN-WORLD: Neutral tokens from `@agentflow/ui` (shadcn names). Inter Variable, light and large for headlines (weight
420, −0.03em); JetBrains Mono for recorded values. Bordered frames only for evidence; prose sits on a muted tint.
One exception colour, `--destructive`, for errors only.

STORY: An engineer sees a nine-step run lose a worker mid-step and resume at a new fencing epoch, with one receiver
effect, and goes to run it locally. A reviewer sees every figure framed with its campaign directory and provenance, and
goes to the evidence ledger.

FIRST VIEWPORT: Sticky bar (mark and AgentFlow left; Evidence, Docs centred; GitHub pill and a black "Run it locally"
right). A two-line 68px headline ("Every step postmarked / No write blindly resent"), the lede on the left with "Run it
locally" (primary) and "Read the evidence →" on its baseline to the right. Below, a 16px-radius framed window: the scan
history of the demo run as `ListRow`s (ordinal · epoch in mono, step, note, status tag; SIGKILL rows as solid tags)
beside the receiver ledger and the return receipt, all on a floor that darkens toward the fold.

FORM: Signature interaction: crash replay, choosing a fault scenario to compare the B0 and A1 copies. Raised lines: a
zero is a dashed empty slot; B0 and A1 differ by tag text and icon, never colour; modelled panels are dashed and
carry "Model output"; one plain statement heads each section. Hero backdrop: lazy three.js ink drift over the static
gradient, off under reduced motion.

FINISH: DESIGN.md updated with the system; site and console share `@agentflow/ui`; bundle deltas recorded (three.js
in its own lazy chunk; entry chunk unchanged within 1 KB).

## Unresolved
- Fencing epochs per step are not in summary.json; the scan rows read them from the DEMO run's evidence.
