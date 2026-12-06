---
name: AgentFlow public site and console
description: Monochrome Ledger — a durable workflow runtime shown as a calm, black-and-white product, with every figure framed by its provenance
colors:
  background: "#ffffff"
  foreground: "#0a0a0a"
  muted: "#f5f5f5"
  muted-foreground: "#6b6b6b"
  subtle-foreground: "#525252"
  border: "#ececec"
  border-strong: "#d4d4d4"
  input: "#e5e5e5"
  primary: "#0a0a0a"
  primary-foreground: "#ffffff"
  destructive: "#b4413c"
  chart-1: "#0a0a0a"
  chart-2: "#737373"
  chart-3: "#a3a3a3"
  chart-4: "#d4d4d4"
typography:
  display:
    fontFamily: "var(--font-display): Newsreader Variable (optical size auto)"
    fontSize: "clamp(3rem, 7.5vw, 5.25rem)"
    fontWeight: 400
    lineHeight: 1.05
    letterSpacing: "-0.02em"
  section:
    fontFamily: "var(--font-display)"
    fontSize: "clamp(2.125rem, 4vw, 2.875rem)"
    fontWeight: 400
    lineHeight: 1.05
    letterSpacing: "-0.02em"
  h2:
    fontFamily: "var(--font-display)"
    fontSize: "1.5rem"
    fontWeight: 400
    lineHeight: 1.15
    letterSpacing: "-0.015em"
  h3:
    fontFamily: "var(--font-display)"
    fontSize: "1.1875rem"
    fontWeight: 400
    lineHeight: 1.2
    letterSpacing: "-0.01em"
  body:
    fontFamily: "var(--font-sans): DM Sans Variable"
    fontSize: "0.9375rem"
    fontWeight: 400
    lineHeight: 1.6
  meta:
    fontFamily: "var(--font-sans)"
    fontSize: "0.78125rem"
    fontWeight: 400
    lineHeight: 1.5
  eyebrow:
    fontFamily: "var(--font-sans)"
    fontSize: "0.6875rem"
    fontWeight: 500
    letterSpacing: "0.06em"
    textTransform: uppercase
  index:
    fontFamily: "var(--font-sans)"
    fontSize: "0.8125rem"
    fontWeight: 500
    usage: "01, 02… in the left column of numbered lists"
  button:
    fontFamily: "var(--font-sans)"
    fontSize: "0.8125rem"
    fontWeight: 500
    shape: pill
  data:
    fontFamily: "var(--font-mono): Geist Mono Variable"
    fontSize: "0.78125rem"
    fontWeight: 400
    fontVariantNumeric: "tabular-nums slashed-zero"
rounded:
  tag: "4px"
  control: "8px"
  card: "12px"
  frame: "16px"
  pill: "999px"
spacing:
  section: "96px"
  card-padding: "20px"
  gutter: "20px / 32px"
  content-width: "1120px"
---

# Design System: AgentFlow public site and console

The public site (`apps/site`) and the operations console (`apps/web`) share one visual system, shipped as the workspace
package `@agentflow/ui`: Tailwind CSS v4 tokens in `packages/ui/src/styles/theme.css`, shadcn/ui components, and the
shared primitives `StatusChip`, `Tag`, `SectionLabel`, `ListRow` and `ProvenancePanel`. The reference is a clean,
minimal, monochrome product site: a white ground, near-black ink, hairline borders, softly rounded cards, a black
primary button, generous whitespace, one large light headline, small gray meta text and chip tags, and a framed
product preview on a floor that darkens toward the fold.

## Overview

North star: **the Monochrome Ledger.** AgentFlow's claims are about state that survives a crash; the surface stays
quiet so the state reads loudly. Nothing is coloured to look important. A run's status, a crash, a duplicate or a
modelled figure is told apart by shape, weight, icon and words, so it survives a grayscale print, a screen reader, and
any colour-vision difference.

## Colors

All tokens use the shadcn names (`--background`, `--foreground`, `--muted`, `--muted-foreground`, `--border`,
`--primary`, `--ring`, `--chart-1…5`, `--sidebar-*`), plus `--subtle-foreground` and `--border-strong`. The console has
a dark theme (the same ramp inverted, ground `#0a0a0a`) applied by `html[data-theme="dark"]` or by the OS preference when
no attribute is set. The site is light only (`<html data-theme="light">`).

### Named Rules

- **Monochrome Rule.** Neutrals only. The single exception is `--destructive`, a desaturated red used for error text and
  the destructive button, nowhere else, and never as the only signal.
- **Status Without Hue Rule.** A status is a `StatusChip`: failed and errored chips are solid ink, waiting chips are
  dashed outlines, succeeded chips carry a check, running chips a spinning loader, neutral chips a gray fill. The label
  text is always present.
- **Lightness Series Rule.** Charts separate series by lightness (`--chart-1` ink → `--chart-3` mid gray →
  `--chart-4` light gray), with a legend and an equivalent screen-reader table.

## Typography

Three tokens, and components use only these (`font-display`, `font-sans`, `font-mono`); no family name appears outside
`packages/ui/src/styles/theme.css`:
- **`--font-display`: Newsreader** (variable, optical size follows the rendered size, so headlines get the display cut).
  Regular weight, sentence case, tracking −0.02em, leading 1.05. Hero headlines, page titles, section statements and
  card titles only (`type-display`, `type-h2`, `type-h3`). The hero's line 2 is gray, with "blindly" in italic.
- **`--font-sans`: DM Sans** for body (15px, `type-body`), nav, buttons, tables and labels; meta 12–13px; secondary
  text in `--muted-foreground` (#6b6b6b).
- **`--font-mono`: Geist Mono** for data, ids, hashes, keys, step names and numeric cells, always with `tabular`
  (tabular figures, slashed zero).

Roles are kept far apart: a big black serif headline, a small gray sans paragraph, generous space between them.
Numbered lists follow one pattern: a small gray index (`type-index`, "01") in a left column, content on the right,
hairline dividers, no boxes or cards (the pipeline, the Docs steps, a workflow version's steps). Buttons are small
pills with a 13px medium sans label. Type utilities are named `type-*` so `tailwind-merge` never drops them.

## Layout

One content width of 1120px on the site, 1400px in the console. Sections are separated by a hairline and 96px of
space. Grids are 2–3 columns of cards with 12px gaps. The console shell is a left sidebar (group labels "Modules" and
"Workspace", rows with a boxed ↗ on hover) beside a borderless top bar with breadcrumbs, search (Ctrl K), health,
theme and an account pill.

## Elevation & Depth

Flat by default. Two shadows exist: `--shadow-frame` on the site's framed run preview and the console login card, and
`--shadow-overlay` on menus, dialogs and sheets. Depth otherwise comes from a hairline or a 50% muted tint.

### Named Rules

- **Provenance-by-Border Rule.** Evidence is framed by `ProvenancePanel`. Measured campaigns: solid 1px hairline on
  white. Modelled (simulator) output: a dashed `--border-strong` edge on muted stock, and always the "Model output"
  tag. Prose cards that carry no figures get a muted tint and no border, so a border always means evidence.
- **Zero Is Drawn Rule.** A zero count is a dashed empty slot holding "0" (`Tally`), never omitted.

## Brand

The AgentFlow mark (`AgentFlowMark`, `@agentflow/ui`) is an ink rounded square holding two solid staggered bars (committed
steps) and one dashed-outline bar (the step in flight), cut out with a mask so it inverts with the theme. The wordmark
(`Wordmark`) is the sans at 600, tracking −0.03em: "Agent" in ink, "Flow" in the tertiary gray. `public/favicon.svg` in both apps
is the static black-and-white version.

## Shapes

Tags 4px, controls 8px, cards 12px, the hero frame 16px, chips and nav pills fully round.

## Components

### Buttons
Primary: a small pill, black fill, white 13px medium sans label, 32px tall, optional trailing arrow. Secondary: the same pill, white with a 1px border.
Ghost: text plus arrow ("Read the evidence →", "View all ↗").

### StatusChip and Tag
`StatusChip` for run, step and attempt states (marker class `.pill` and `title` kept in the console). `Tag` is the
11px uppercase chip ("COMMITTED", "AGENT"); `solid` inverts it for the one row that must stand out (an exception).

### ListRow
The reference's activity row: icon or mono lead, title, gray description, right-aligned meta, trailing tag; hairline
dividers.

### ProvenancePanel and Provenance line
Every figure sits in a `ProvenancePanel`. On the Evidence ledger the kind is a header chip ("Measured" via `showKind`, or
"Model output"), the campaign metadata is a 4-column definition grid (eyebrow label over mono value), and tables have a
sticky eyebrow header, hairline rows with hover, right-aligned mono numbers with muted zeros, the completion rate in ink
with its 95% interval in small gray, system and scenario as mono chips, and any non-zero duplicate effect as a solid ink
chip. Elsewhere a `Provenance` line carries the tag and the linked campaign directory.

### Crash replay
Fault picker as round chips; B0 and A1 copies side by side. Rows differ by icon and tag text ("Run twice", "Kept",
"SIGKILL", "Waiting"), never by colour.

### Hero backdrop
A lazy-loaded three.js shader (`HeroBackdrop`, its own chunk) adds a faint, slow ink drift inside the dark floor under
the framed preview. It is `aria-hidden`, mounts only after idle, only with WebGL, never under
`prefers-reduced-motion`, and pauses off-screen. The static CSS radial gradient underneath is the complete design on
its own; the shader is texture, not content.

## Do's and Don'ts

### Do:
- Read every figure from `virtual:evidence`; never type a number into a page.
- Frame evidence with `ProvenancePanel`; label modelled output on the panel and on the line.
- Encode state with icon, weight, fill and words.
- Keep marker classes (`.run-title .pill[title]`, `.metric`, `.metric-value`, `.wf-step`, `.nav-item`, `.nav-count`)
  next to utilities; the console smoke tests select on them.

### Don't:
- Introduce a hue, a gradient accent, or glow.
- Put a border on a card that carries no evidence.
- Bold a display heading or add an eyebrow kicker.
- Load three.js on the critical path, or animate without honouring reduced motion.
