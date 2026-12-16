---
name: mechanisms
description: Moving and joining features - snap fits, living hinges, print-in-place hinges and joints, gears, springs, press-fit pins and dovetails - with the formulas that size them.
when_to_use: The design has a clip, latch, snap, lid, hinge, gear, sliding or rotating joint, or must assemble without screws.
---

# Mechanisms

Each mechanism below has a governing formula. Size the feature with the formula, put the inputs in parameters, and tell the user which material values you assumed.

## Cantilever snap fits

A straight beam of length L, root thickness h (in the bending direction) and width b, deflected by y at its tip.
- **Maximum strain at the root:** ε = 1.5 · y · h / L². So the allowed deflection is y = 0.67 · ε · L² / h.
  - A beam tapering to h/2 at the tip spreads the strain: y = 1.09 · ε · L² / h.
- **Allowable strain (one-time assembly)** is roughly:
  - PLA 1.5–2%;
  - PETG / ABS 2–3%;
  - PC 3–4%;
  - nylon 4–6%.
  - These are conservative, approximate values: halve them for repeated use and test.
- **Design moves:**
  - Make L long and h thin rather than adding a big hook.
  - The undercut (hook depth) equals y.
  - Fillet the root (R ≥ 0.5 h).
- **Angles:** use a 30° lead-in angle for assembly, and a 90° retaining face for permanent fits (45° if it must come apart).
- **FDM orientation:** print the beam lying in the layer plane, so it bends along the layers, never across them.

## Living hinges

A thin web that bends.
- Polypropylene is the real material (0.2–0.5 mm web).
- In FDM, PP, nylon or TPU work; PLA fails after a few cycles.
- Print the web in one or two layers, as part of the first layers, with the hinge line across the print lines.

## Print-in-place hinges and joints

- Pin and knuckle style, clearance ≥ 0.4–0.5 mm radial (FDM). Use 0.2–0.4 mm in SLS.
- Use a cone or chamfer on the pin ends, so they print without support.
- Alternate the knuckles, and leave an axial gap of the same clearance.

## Gears (spur, involute, 20° pressure angle)

| Quantity | Formula |
|---|---|
| Module | m (mm) |
| Pitch diameter | d = m · z |
| Outside diameter | d_a = m · (z + 2) |
| Root diameter | d_f = m · (z − 2.5) |
| Centre distance | a = m · (z₁ + z₂) / 2 |
| Ratio | z₂ / z₁ |
| Minimum teeth | 17 without undercut |

- Printed gears: m ≥ 1 (m 1.5–2 for strength), and a face width of about 8–10 m.
- Gears must share a module and pressure angle to mesh.
- Add 0.1–0.2 mm to the centre distance (backlash) for printed gears.
- Generate the involute with a library (e.g. `bd_warehouse` gears for build123d, or the OpenSCAD MCAD/BOSL2 gear modules). Never use straight-sided teeth.

## Pins, press fits and dowels

- Metal dowel in a printed hole: hole ⌀ = pin ⌀ − 0.1 to 0 (test).
- In machined parts, use an H7/p6 or reamed fit; see `fits-and-fasteners`.
- Provide an air escape for blind press-fit holes (a small vent or a flat).

## Sliding joints and dovetails

- Sliding clearance: 0.2–0.3 mm per side when printed; H7/g6 when machined.
- Dovetail angle 45–60°.
- Chamfer every entry edge.
- Add a stop or detent: a small bump plus a cantilever.

## Springs and flexures

- A flexure is a snap-fit beam used within its elastic strain, so the same formula applies.
- For real springs, buy them (and design a seat with ⌀ + 0.5 mm clearance): printed coil springs creep.

## Threads you print

- Above about M8, model real threads: ISO 68-1 profile, 60°, with a radial clearance of about 0.2–0.4 mm.
- Use a library thread (`bd_warehouse` threads, BOSL2 `threading.scad`), not a hand-made helix.

Sources: Covestro/Bayer snap-fit design guide (cantilever equations, the classic reference); ISO 53 / ISO 54 (involute gears, module series); Shigley's *Mechanical Engineering Design* (beams, springs, gears). See `${COCO_SKILL_DIR}/../REFERENCES.md`.
