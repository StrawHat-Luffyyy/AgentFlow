---
name: AgentFlow public site
description: Registered Post — a durable workflow runtime shown as the tracking slip of a run that survived SIGKILL
colors:
  kraft: "#c7a272"
  form-stock: "#f4efe2"
  form-stock-shade: "#e9e1cd"
  carbon-stock: "#e6e2d8"
  ink: "#15140f"
  ink-soft: "#4a4436"
  ink-faint: "#7a7160"
  registration-blue: "#1d3f8f"
  registration-blue-deep: "#16326f"
  label-ink: "#f4efe2"
  label-ink-soft: "#c9d3ea"
  stamp-red: "#b8323a"
  stamp-ink: "#fbf6ea"
typography:
  display:
    fontFamily: "Archivo Variable, Archivo, sans-serif"
    fontSize: "clamp(3rem, 5.9vw, 5.375rem)"
    fontWeight: 880
    lineHeight: 0.9
    letterSpacing: "-0.015em"
    fontVariation: "'wdth' 64"
  headline:
    fontFamily: "Archivo Variable, Archivo, sans-serif"
    fontSize: "clamp(2rem, 3.6vw, 3.25rem)"
    fontWeight: 860
    lineHeight: 0.95
    letterSpacing: "-0.01em"
    fontVariation: "'wdth' 68"
  title:
    fontFamily: "Archivo Variable, Archivo, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 800
    lineHeight: 1.2
  body:
    fontFamily: "Archivo Variable, Archivo, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.5
    fontFeature: "'tnum'"
  subhead:
    fontFamily: "Archivo Variable, Archivo, sans-serif"
    fontSize: "1.75rem"
    fontWeight: 850
    lineHeight: 1.05
    fontVariation: "'wdth' 72"
  numeral:
    fontFamily: "IBM Plex Mono, ui-monospace, monospace"
    fontSize: "1.375rem"
    fontWeight: 600
    lineHeight: 1
  lede-large:
    fontFamily: "Archivo Variable, Archivo, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 400
    lineHeight: 1.45
  lede:
    fontFamily: "Archivo Variable, Archivo, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 400
    lineHeight: 1.45
  caption:
    fontFamily: "Archivo Variable, Archivo, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.4
  label:
    fontFamily: "Archivo Variable, Archivo, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 700
    lineHeight: 1.4
  data:
    fontFamily: "IBM Plex Mono, ui-monospace, monospace"
    fontSize: "0.9375rem"
    fontWeight: 400
    lineHeight: 1.35
rounded:
  none: "0px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "32px"
  xxl: "48px"
  gutter: "clamp(16px, 3.9vw, 56px)"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.form-stock}"
    rounded: "{rounded.none}"
    padding: "0 24px"
    height: "52px"
  button-primary-hover:
    backgroundColor: "{colors.registration-blue-deep}"
    textColor: "{colors.label-ink}"
  button-secondary:
    backgroundColor: "{colors.form-stock}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "0 24px"
    height: "52px"
  button-secondary-hover:
    backgroundColor: "{colors.form-stock-shade}"
  sheet:
    backgroundColor: "{colors.form-stock}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "32px 48px 36px"
  sheet-modelled:
    backgroundColor: "{colors.carbon-stock}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
  registration-label:
    backgroundColor: "{colors.registration-blue}"
    textColor: "{colors.label-ink}"
    padding: "28px"
  scan-row-exception:
    backgroundColor: "{colors.stamp-red}"
    textColor: "{colors.stamp-ink}"
---

# Design System: AgentFlow public site

## Overview

**Creative North Star: "The Registered Slip"**

A run is a registered item. Every committed step is a scan entry on a tracking slip, a crash is an exception row struck through in stamp ink, and the receiver signs once. The page is built from the stationery of certified mail: a kraft envelope ground, sheets of form stock laid on it, carbon-copy rules, a blue registration label torn along a perforation, and a rubber stamp. The world carries run state; nothing on the page is postal decoration without a fact behind it.

Density is that of a filled-in form: tables of mono entries ruled in ink, generous sheet margins, one heavy condensed headline per sheet. Every figure carries its provenance line, and modelled output sits on a different stock than measured output, so the reader can tell evidence from model without reading a word.

**Key Characteristics:**
- Kraft ground, form-stock sheets, square corners, ink rules; no radius anywhere.
- Heavy condensed display (Archivo at 64–68% width) for statements, IBM Plex Mono for every identifier, ordinal, epoch and count.
- One blue (registration label, approvals, focus) and one red (exceptions, duplicates, stamps); each means something.
- A zero is drawn as an empty ledger slot, never omitted.

## Colors

Envelope and stationery colours, with two inks that carry meaning.

### Primary
- **Registration Blue** (registration-blue): the registration label, approval state, `UNKNOWN` outcomes, focus rings and text selection. The colour of a thing held safely.
- **Stamp Red** (stamp-red): exception rows (SIGKILL), duplicate effects, repeated calls, the receipt stamp. The colour of a thing that went wrong or was marked by hand.

### Neutral
- **Kraft** (kraft): the page ground, with a faint turbulence fibre that never sits under text.
- **Form Stock** (form-stock): every sheet, slip and ledger that holds measured content. Shade (form-stock-shade) marks hover on secondary controls and the final routing stage.
- **Carbon Stock** (carbon-stock): sheets holding simulator output only.
- **Ink** (ink), **Ink Soft** (ink-soft), **Ink Faint** (ink-faint): primary text and rules; secondary text and conditions; epochs and stage numbers.

### Named Rules
**The Two Inks Rule.** Blue means held, red means broken. Neither is used as decoration, and neither appears on a surface that carries no state.

**The Stock Tells Provenance Rule.** Measured evidence sits on form stock with solid rules; modelled output sits on carbon stock with dashed edges and says "Model output" in words. Never put the two on the same stock.

## Typography

**Display Font:** Archivo Variable, width axis 64–80% (fallback Archivo, sans-serif)
**Body Font:** Archivo Variable at normal width
**Label/Mono Font:** IBM Plex Mono (400, 500, 600)

**Character:** A heavy condensed form-title face over a plain grotesk, with a typewriter-honest mono for everything a clerk would write into a field.

### Hierarchy
- **Display** (880, clamp 3–5.375rem, 0.9): the slip's form title, one per page. Statements set as block lines, no trailing periods.
- **Headline** (860, clamp 2–3.25rem, 0.95): one plain statement heading each sheet.
- **Subhead** (850, 1.75rem, width 72%): the wordmark and ledger campaign titles.
- **Title** (800, 1.125–1.25rem, 1.2): clause heads, field titles, claim heads.
- **Lede** (400, 1.0625–1.125rem, 1.45): the paragraph under a form title or sheet statement.
- **Body** (400, 1rem, 1.5): prose at 62–82ch; secondary prose in ink-soft.
- **Caption** (400, 0.875rem): table captions, ledger notes, provenance-adjacent notes.
- **Label** (700, 0.8125rem): table headers and legends, sentence case.
- **Numeral** (mono 600, 1.375rem): ledger counts on the registration label and the calls ledger.
- **Data** (mono 400–600, 0.875–0.9375rem): step keys, ordinals, epochs, counts, campaign directories, status values.

### Named Rules
**The Clerk's Hand Rule.** Mono is for what was recorded (identifiers, counts, statuses, paths), never for prose or decoration.

## Layout

Sheets stack on the kraft ground with a fluid gutter (clamp 16–56px) and 40px between sheets (24px under 760px). Spacing sits on a 4px grid (8, 16, 24, 32, 48); 2px steps are reserved for nudges inside rows and small controls. The landing slip is a two-column form: content left of a dashed perforation, a 360px registration label right (300px under 1100px; stacked under 860px, the perforation turning horizontal). Grids inside sheets (routing slip, clauses, claims, replay copies) fall to fewer columns at 1100px and to one at 760px. Wide data tables scroll inside their own ruled container; the page never scrolls sideways. Primary actions come directly after the lede, ahead of long tables, so they are in the first viewport at every width.

## Elevation & Depth

Flat. Depth comes from stacking paper on paper: a sheet of form stock on kraft, a label on a sheet, a receipt card on a label. There are no drop shadows. The stamp uses `mix-blend-mode: multiply` so it reads as ink on paper.

### Named Rules
**The Paper Stack Rule.** Separate surfaces with a different stock and an ink rule, never with a shadow.

## Shapes

Square everything: sheets, buttons, tags, code blocks, tally slots (0px radius). Rules carry the structure: a 2px ink outer rule per sheet and table, 1px row rules, a 2px dashed perforation between a form and its label, dashed rules for anything modelled. The only curves are the stamp (a 5px ring with an inner 2px ring) and nothing else.

## Components

### Buttons
- **Shape:** square, 3px ink border, 52px tall, 24px side padding, weight 800.
- **Primary:** ink fill with form-stock text; hover turns registration-blue-deep.
- **Secondary:** form stock with ink border; hover steps to form-stock-shade.
- **Focus:** 3px registration-blue outline, 3px offset.

### Provenance tag
Every figure's source line: a small boxed kind ("Measured" solid, "Modelled" dashed and in ink-soft) followed by the campaign directory in mono, linked to the repository.

### Tally slot
A count written into a ledger field. Zero renders as an empty 1.5px-ruled slot with a faint mono 0 inside, so absence is drawn.

### Scan history row
One attempt per row: ordinal and epoch in the left margin, step key in mono with a note, status right-aligned. Exception rows fill stamp red with a 45° hatch so they read without colour; approval rows put their status in registration blue.

### Registration label and stamp
A registration-blue panel with a boxed "R" mark, the registered key in mono, a ruled ledger (deliveries, effects, duplicates) and a form-stock receipt card holding a centred rubber stamp with the receiver status and the run's date. The stamp presses in once on load (scale 1.14 → 1, 560ms ease-out) and stays still.

### Volatile and durable copies
The crash replay's paired slips differ by stamp text and pattern: the volatile copy has a hatched head and a dashed stamp, the durable copy a solid blue stamp. Rows re-scan top to bottom (55ms stagger) each time the fault changes; rows are visible throughout.

### Fault picker
Square tick-box options with 2px ink borders; the checked option inverts to ink with a red tick.

## Do's and Don'ts

### Do:
- **Do** read every figure from the evidence pipeline and attach a provenance tag naming its campaign directory.
- **Do** draw zero as the empty tally slot.
- **Do** distinguish volatile from durable, and measured from modelled, by text and pattern as well as colour.
- **Do** keep corners square and separate surfaces with stock and rules.
- **Do** set headlines as plain statements without trailing periods.

### Don't:
- **Don't** put modelled output on form stock or without the words "Model output".
- **Don't** use registration blue or stamp red on a surface that carries no state.
- **Don't** add drop shadows, gradients or rounded corners to the stationery.
- **Don't** use mono for prose.
- **Don't** place a kicker or eyebrow label above a heading.
