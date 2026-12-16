---
name: fits-and-fasteners
description: Standard sizes for screws, nuts, clearance and tapped holes, counterbores, heat-set inserts, bearings, and ISO 286 shaft/hole fits, so holes and mating features are designed to real parts rather than guessed.
when_to_use: The part has screw holes, nuts, threaded inserts, bearings, shafts, pins or press fits, or must mate with another part; or a measured hole needs to be matched to a standard.
---

# Fits and fasteners

Design every hole as a standard thing: "M4 clearance", "M3 heat-set insert", "608 bearing seat, light press". Then pick the number from the tables. The full tables are in `${COCO_SKILL_DIR}/tables.md`; read it when you need a value not listed here.

## Quick values (metric coarse, mm)

| Size | Clearance (ISO 273 medium) | Tap drill | Socket head ⌀ × height (ISO 4762) | Hex key | Nut AF × thickness (ISO 4032) |
|---|---|---|---|---|---|
| M2 | 2.4 | 1.6 | 3.8 × 2 | 1.5 | 4 × 1.6 |
| M2.5 | 2.9 | 2.05 | 4.5 × 2.5 | 2 | 5 × 2 |
| M3 | 3.4 | 2.5 | 5.5 × 3 | 2.5 | 5.5 × 2.4 |
| M4 | 4.5 | 3.3 | 7 × 4 | 3 | 7 × 3.2 |
| M5 | 5.5 | 4.2 | 8.5 × 5 | 4 | 8 × 4.7 |
| M6 | 6.6 | 5.0 | 10 × 6 | 5 | 10 × 5.2 |
| M8 | 9 | 6.8 | 13 × 8 | 6 | 13 × 6.8 |
| M10 | 11 | 8.5 | 16 × 10 | 8 | 16 × 8.4 |
| M12 | 13.5 | 10.2 | 18 × 12 | 10 | 18 × 10.8 |

### Which clearance to use

- **Fine** (M3 = 3.2): precise location.
- **Medium** (M3 = 3.4): the default.
- **Coarse** (M3 = 3.6): loose alignment, or printed parts.

For FDM, add the printer's hole allowance on top (~0.1–0.2 mm), as a parameter.

### Counterbores for socket head screws

- **Diameter:** head ⌀ + 0.5–1 mm. M3: ⌀6–6.5; M4: ⌀8; M5: ⌀9.5–10; M6: ⌀11.
- **Depth:** head height + 0.3–1 mm, so the head sits below the surface.
- These are shop practice, not an ISO value. Say which you used.

### Countersinks

90° included angle for ISO 10642 flat heads (head ⌀ ≈ 2×d).

### Hex nut traps

- **Size across the flats:** nut AF + 0.2–0.3 mm when printed (M3: 5.7–5.8).
- **Depth:** nut thickness + 0.2–0.5 mm.
- **Orientation:** two flats parallel to the layer lines, or pointing in the direction the nut slides in.

## Heat-set inserts (thermoplastics)

| Size | Hole ⌀ (typical tapered insert) | Min wall around insert |
|---|---|---|
| M2 | 3.2 | 0.75 |
| M3 | 4.0 | 0.95 |
| M4 | 5.3–5.6 | 1.25 |
| M5 | 6.4 | 1.45 |

- **Boss:** outside ⌀ ≈ 1.5–2 × the insert's outside ⌀.
- **Hole depth:** insert length + ~1 mm.
- **Insert brands differ.** Make the hole ⌀ a parameter and tell the user to check the insert's datasheet (CNC Kitchen, Ruthex, McMaster each publish one).

## ISO 286 fits (hole basis: H7 hole)

| Fit | Type | Use |
|---|---|---|
| H8/f7 | Close running | Shafts in plain bearings, moderate speed |
| H7/g6 | Sliding | Accurate location that still slides/turns: guide pins, spigots |
| H7/h6 | Locational clearance | Snug, assembled by hand, still removable |
| H7/k6 | Locational transition | Accurate location, light mallet: bearing inner rings on rotating shafts, gears |
| H7/n6 | Tighter transition | Firm location, press |
| H7/p6 | Locational interference (light press) | Rigid alignment without load transmission: dowel pins in holes, bushings |
| H7/s6 | Medium drive | Permanent press fits in steel/cast iron |

### Limit deviations, µm

| Class | 6–10 mm | 10–18 mm | 18–30 mm |
|---|---|---|---|
| H7 | +15 / 0 | +18 / 0 | +21 / 0 |
| g6 | −5 / −14 | −6 / −17 | −7 / −20 |
| h6 | 0 / −9 | 0 / −11 | 0 / −13 |
| k6 | +10 / +1 | +12 / +1 | +15 / +2 |
| n6 | +19 / +10 | +23 / +12 | +28 / +15 |
| p6 | +24 / +15 | +29 / +18 | +35 / +22 |

Example: a ⌀8 H7 hole is 8.000–8.015 mm.

### Modelling fits

- **In CAD:** model the nominal size (⌀8) and put the fit class in the spec and the hand-off notes. Don't model the deviation.
- **For FDM,** ISO fits are tighter than the process. Use an allowance instead:
  - Press fit: −0.1 to 0 mm on a printed hole around a metal pin.
  - Slip fit: +0.15–0.25 mm.
  - Free: +0.4–0.5 mm.
  - Make it a parameter and suggest a test print.

## Bearings (deep groove ball, bore × OD × width)

| Bearing | Size |
|---|---|
| 623 | 3 × 10 × 4 |
| 625 | 5 × 16 × 5 |
| 688 | 8 × 16 × 5 |
| 608 | 8 × 22 × 7 |
| 6000 | 10 × 26 × 8 |
| 6200 | 10 × 30 × 9 |
| 6001 | 12 × 28 × 8 |
| 6201 | 12 × 32 × 10 |

- **Housing (outer ring, stationary load):** H7 machined, or for printing nominal −0.05 to +0.05 with a test print.
- **Shoulder:** support the outer ring's face with a shoulder, but don't touch the seals or the inner ring.
  - A shoulder bore of about OD − (OD − bore) / 4 bears on the outer ring only (608: ⌀18.5).
  - The catalogue's abutment diameters (e.g. SKF's D_a) are the exact limits.

## Thread engagement

- In steel or cast iron, 1–1.5×D of thread engagement develops the full strength of the screw.
- In aluminium, use 1.5–2×D.
- In plastic, use inserts, or ≥ 2×D with self-tapping screws.

Sources: ISO 273, ISO 261/724, ISO 4762, ISO 4032, ISO 286-1/-2, ISO 15 (via SKF catalogue data); *Machinery's Handbook*; Shigley's *Mechanical Engineering Design*; insert manufacturer datasheets. See `${COCO_SKILL_DIR}/../REFERENCES.md`.
