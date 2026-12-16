---
name: design-for-3d-printing
description: Design rules for FDM, SLA (resin) and SLS (powder nylon) parts - orientation, walls, overhangs, bridges, holes, clearances, print-in-place, strength and warping - with numbers from manufacturer design guides.
when_to_use: The part will be 3D printed, the user names a printer, filament or resin, asks for an STL/3MF, or a print failed (warped, sagged, broke, did not fit).
---

# Design for 3D printing

First decide the process and the orientation; every other rule depends on them. Assume FDM with a 0.4 mm nozzle unless the user says otherwise, and say so.

## Orientation decides everything (FDM)

- **The biggest flat face goes on the bed**, at z = 0 in the script.
- **Layers are the weak direction.** FDM parts are weakest pulling the layers apart, often less than half the in-plane strength. Orient so that loads, snap-fit arms and thin pins run along the layers, not across them.
- **Holes lying flat** (axis horizontal) print with a drooping top. Add a teardrop or diamond top, or orient the axis vertically.
- **After building:** run `CadInspect` with `what: "overhangs"` and `"thickness"`, and run `CadCheck` with the `print` fields. Fix what they find.

## FDM rules (0.4 mm nozzle)

| Feature | Rule |
|---|---|
| Wall thickness | ≥ 0.8 mm minimum; 1.2–1.6 mm (3–4 perimeters) for real parts. Make walls a multiple of the line width (~0.4–0.45 mm), so no thin gaps |
| Unsupported overhang | ≤ 45° from vertical. Steeper needs support or a redesign: chamfer the underside instead of filleting it |
| Bridges | < 5 mm for a clean underside; up to ~10 mm without failing |
| Minimum hole | ⌀2 mm; smaller holes close up, so drill them |
| Holes print undersized | Vertical holes shrink ~0.1–0.2 mm. Make the clearance a parameter, or print undersize and drill/ream when the fit matters |
| Pins and pegs | Under ⌀5 mm they are fragile; fillet the root |
| Clearance between separate parts | 0.2–0.3 mm for a snug or sliding fit, ~0.5 mm for free movement |
| Print-in-place clearance | ≥ 0.4–0.5 mm between parts that must separate |
| First-layer edges | 0.5–1 mm × 45° chamfer at the bed: hides elephant's foot and helps mating parts |
| Large flat parts | Round the corners (R ≥ 3–5 mm) and avoid sharp corners at the bed, to reduce warping (especially ABS/ASA) |
| Text and fine detail | Embossed/engraved ≥ 0.4–0.6 mm deep and ≥ 1 mm stroke width; vertical faces print text better |
| Threads | Below M6, don't print threads: use heat-set inserts (see `fits-and-fasteners`), self-tapping screws into ~0.85×D holes, or captive nuts |

**Material notes:**
- PLA: stiff and easy, creeps under load and softens around 55–60 °C.
- PETG: tougher and more heat-tolerant.
- ABS/ASA: heat-resistant, warp-prone.
- TPU: flexible.
- Nylon/CF: strong and wear-resistant, wants a dry box.

## SLA / resin (Formlabs-class printers)

| Feature | Rule |
|---|---|
| Wall | ≥ 0.2 mm is printable; 0.5 mm supported / 1 mm unsupported for sturdy parts |
| Unsupported overhang | ≤ 5 mm long, ≥ 10° from horizontal |
| Bridge | up to ~29 mm |
| Embossed / engraved detail | ≥ 0.1 mm / ≥ 0.15 mm |
| Minimum hole | ⌀0.5 mm |
| Clearance between parts | ≥ 0.5 mm, or they fuse |
| Hollow parts | Drain/vent holes ≥ ⌀2.5 mm (⌀3.5+ is easier), at least two per cavity, near the build-plate side; trapped resin cracks parts |

## SLS / powder nylon

| Feature | Rule |
|---|---|
| Wall | ≥ 0.6 mm vertical, ≥ 0.3 mm horizontal; ~1 mm for robustness |
| Minimum hole | ⌀1 mm |
| Escape holes | ≥ ⌀3.5 mm (⌀5 mm generic guidance), two or more per enclosed cavity |
| Print-in-place clearance | ≥ 0.2–0.4 mm (more for large mating areas) |
| Separate mating parts | ~1 mm |
| Overhangs | No supports needed: the powder supports the part. Design freely, but avoid big flat areas (they warp) and thick blocks (they sink) |

## Strength without mass

- **Ribs and gussets** beat thicker walls. A rib about 0.6–1× the wall thickness, with a fillet at its root, stiffens far more than solid material.
- **Fillet inside corners under load** (R ≥ wall/2). Sharp inside corners are where printed parts crack.
- **Infill is the slicer's job.** Design the shell and tell the user the walls and infill you assumed: 3–4 walls and 20–40% infill for functional parts.

## Fit testing

For parts that mate with something existing, suggest printing a thin slice that contains only the mating features (minutes, not hours) before the full part. Keep the clearances as parameters, so the user can tune them after the test.

## Hand-off

- Export 3MF (keeps units) or STL in mm.
- Say the intended orientation, material, and any supports the overhang check showed. `/slice` opens the slicer.

Sources: Hubs, "How to design parts for FDM 3D printing"; Xometry FDM design guide; Formlabs Form 3 design specifications; Formlabs Fuse SLS design guide. See `${COCO_SKILL_DIR}/../REFERENCES.md`.
