---
name: technical-drawings
description: Make a dimensioned 2D engineering drawing (SVG + PDF, DXF for laser/waterjet) of a built part that a machine shop can quote and make from, in ISO 128 / ASME Y14.5 style.
when_to_use: The user asks for a "drawing", "blueprint", "print", "2D drawing", "dimensioned drawing", "PDF for the machinist", "something to send to the shop", a DXF for laser cutting, or wants to get quotes for a CNC, turned or sheet part.
---

# Technical drawings

A drawing is a contract: the shop makes exactly what it says, and nothing it does
not say. The model is the geometry; the drawing adds what the model cannot carry —
which sizes matter, how accurate they must be, material, finish and what to check.

## Workflow

1. Build the part with `CadRun` and check it (`CadCheck`, `CadInspect`).
2. Run `CadDrawing` with the material, and the notes the part needs (see below).
   Defaults: third-angle projection, front/top/right + isometric, sheet and scale
   chosen automatically, ISO 2768-m general tolerances.
3. Look at the preview image. Check it against the list at the end before sending.
4. For flat parts cut on a laser, waterjet or router, add `dxf: "profile"` (or a
   view name: `top`, `front`, `section`, or `section:z=4`). The DXF is 1:1 in mm,
   R12 ASCII, lines/arcs/circles on layers VISIBLE, HIDDEN, CENTER and CUT.

## What a shop needs on the sheet

- Every feature fully defined, once. No size the machinist has to calculate or
  measure off the paper ("DO NOT SCALE THE DRAWING").
- Material with grade and temper (`Aluminium 6082-T6`, `S235 steel`, `POM-C`),
  quantity (in the notes or the order), finish (anodise, zinc, bead blast, Ra).
- Units (mm), projection symbol, scale, general tolerance, revision, date.
- Hole callouts with count, size and depth; threads with size, pitch, depth and class.
- Tight tolerances only where the function needs them, each one explained by a fit
  or a mating part. Every tight tolerance costs money.

## Choosing views

- Front view = the most descriptive outline (the part's "elevation"). Then add only
  the views that show something new: a thin plate needs just top + one edge view.
- Use a section (`views: ["front", "top", "section"]`, `section_at: <x>`) when hidden
  lines get dense, for counterbores, internal grooves, blind holes and wall
  thicknesses. Dimension the section, not hidden lines.
- The isometric view is for orientation only; it carries no dimensions.
- Third angle (US, default) puts the top view above the front and the right view
  on the right; first angle (Europe/ISO) puts them below and on the left. The
  symbol in the title block tells the reader which; ask if the shop is unsure.

## Dimensioning from functional datums

- Pick datums that match how the part is located in the assembly: the mounting
  face (A), the edge or pin that locates it (B), the third face (C).
- Dimension hole positions from those datums (baseline or ordinate), never as a
  chain from hole to hole: chained tolerances add up (see `tolerance-stackup`).
- The tool uses the lower-left corner of each view as the datum. If your real
  datum is a bore or centre line, say so in a note ("DIMENSIONS FROM DATUM A =
  CENTRE OF Ø20 BORE") or redraw the part with its origin on that feature.
- Dimension a pattern once: "4× Ø6.6 THRU" plus the pitch, not four callouts.
- Each overall size (length, width, height) appears once.

## Tolerances and GD&T

The drawing carries the general tolerance block (ISO 2768-m: ±0.1 up to 6 mm, ±0.2
to 30, ±0.3 to 120, ±0.5 to 400; angles ±1°). Anything tighter is written in the
notes, because the tool does not draw feature-control frames:

- Hole patterns that must line up with a mating part: positional tolerance.
  `"4× Ø6.6 THRU: POSITION Ø0.2 TO A|B|C"`. For clearance holes the position
  tolerance is hole size minus bolt size (floating fastener): Ø6.6 − M6 = 0.6.
- Mating or sealing faces: flatness. `"FACE A FLAT WITHIN 0.05"`.
- Faces that must stand square to the base: `"FACE B PERPENDICULAR TO A WITHIN 0.05"`.
- Bearing and pin bores: fit class. `"Ø22 H7 BORE (BEARING 6201)"`, `"Ø6 H7 FOR DOWEL"`.
- Coaxial turned diameters: `"Ø20 h6 COAXIAL TO Ø30 WITHIN Ø0.02"`.
- Cosmetic/critical surfaces: `"Ra 1.6 ON FACE A, Ra 3.2 ELSEWHERE"`.

Name the faces you refer to (A, B, C) in the note, and describe where they are if
the drawing does not letter them ("A = BOTTOM FACE").

## Holes and threads

- Clearance holes: say the bolt and fit class, e.g. `Ø6.6 THRU (M6 MEDIUM)`.
- Counterbores: `Ø6.6 THRU, CBORE Ø11 DEEP 6.4` (for M6 ISO 4762 socket head).
- Countersinks: `Ø6.6 THRU, CSK Ø12.4 × 90°` (ISO 10642 uses 90°; ASME uses 82°).
- Threads are usually modelled as the tap drill or the nominal diameter. The tool
  calls holes by their modelled size; add the thread in a note:
  `"2× M6×1 - 6H THRU (TAP DRILL Ø5)"` or `"4× M5 DEEP 10, DRILL Ø4.2 DEEP 13"`.
- Blind holes: depth to the end of the full diameter, drill point 118° unless the
  bottom must be flat (say "FLAT BOTTOM").
- Inserts and press fits: give the hole size the insert maker specifies.

## Notes block

The tool writes the standard notes (units, ISO 2768-m / ISO 8015, deburr). Add:

- Material certificate if needed (`"MATERIAL CERT 3.1 REQUIRED"`).
- Finish (`"ANODISE CLEAR 10-15 µm AFTER MACHINING"`, mask threads/bores).
- Edge treatment beyond the default (`"ALL OUTSIDE EDGES R0.5"`).
- Inspection (`"INSPECT ITEMS 1-3 100%"`) and marking (`"MARK PART NO. ON FACE B"`).
- Quantity is better on the purchase order than the drawing.

## Revisions

Start at revision A (`revision: "A"`). Every change after the drawing was sent
bumps the letter (B, C, …) and should be listed in a note
(`"REV B: Ø6.6 HOLES WERE Ø6.4"`), so the shop can see what changed. Keep the old
PDFs; never re-send a changed drawing under the same revision.

## Check before sending

- [ ] Every feature is dimensioned exactly once; nothing must be scaled or guessed.
- [ ] Hole counts, sizes and thread notes match the hardware list.
- [ ] Positions are measured from the functional datums, not chained.
- [ ] Overall sizes match the model (`CadInspect` bounding box).
- [ ] Tight tolerances are only where function needs them, with a reason.
- [ ] Material, finish, revision, projection and units are correct.
- [ ] Hidden lines are not the only place a feature is shown — use a section.
- [ ] The DXF (if any) is 1:1: open it and measure one known length.
- [ ] Read the tool's warnings (freeform surfaces, inclined holes, tiny features)
      and dimension those by hand in a note if they matter.
- [ ] Send the PDF (and the STEP from `CadExport`); the drawing rules where they differ.
