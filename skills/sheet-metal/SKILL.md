---
name: sheet-metal
description: Design bent sheet-metal parts (brackets, enclosures, panels) that a fabricator can laser-cut and press-brake - thickness, bend radius, K-factor and flat pattern, flange length, reliefs, hole spacing, hems.
when_to_use: The part is sheet metal, folded or laser-cut (aluminium 5052, steel, stainless), the user mentions bends, flanges, brackets from plate, or a flat pattern / DXF for cutting.
---

# Sheet metal

A sheet-metal part is a flat pattern, cut and then folded. Model it at constant thickness `t`, with every bend having the same inside radius. Check it against the rules below so the folds are possible.

## Rules (thickness t, inside bend radius R)

| Feature | Rule |
|---|---|
| Thickness | Pick a stock gauge: 0.8, 1.0, 1.2, 1.5, 2.0, 2.5, 3.0 mm are common. One thickness per part |
| Inside bend radius | Default R ≈ t. Common tooling radii are 0.76, 1.52, 2.29 and 3.05 mm. Hard alloys (6061-T6) need R ≥ 2–3 t to avoid cracking; 5052 bends well |
| All bends | Same radius and the same direction where possible: fewer tool changes |
| Flange length | ≥ 4 t (the die must grip it) |
| Holes and slots near a bend | ≥ 4 t from the bend line (Protolabs; some shops accept 2 t + R for small holes). Closer ones distort into ovals |
| Hole diameter | ≥ t; hole-to-edge ≥ ~1–2 t |
| Bend relief | Where a bend ends inside the sheet edge, cut a relief: width ≥ t (≥ 0.76 mm), depth ≥ R + t, so the corner doesn't tear |
| Hems | Inside ⌀ ≥ t, return length ≥ ~6 t; closed (flattened) hems only for soft material |
| Corners of folded boxes | Leave a gap (~t or a corner relief); flanges can't overlap without welding |

## Flat pattern (unfolding)

The neutral axis sits a fraction K of the thickness from the inside face.
- **Bend allowance** (arc length of the neutral axis) for a bend angle θ in degrees: BA = θ · π / 180 · (R + K·t).
- **Flat length** = sum of the straight segments (measured to the tangent points) + sum of the BAs.
- **K-factor:**
  - About 0.33 when R < 2t, rising towards 0.5 when R > 2t (air bending).
  - 0.4–0.45 is a common default (0.4468 in some CAD systems).
  - The fabricator's own value beats any default: ask for it, and make K a parameter.

Ask for the flat pattern only when the user will cut it themselves (DXF for a laser). Fabricators usually prefer the folded STEP and make their own flat pattern with their K-factor.

## Modelling it in a script kernel

- Build the folded part from a constant-thickness profile:
  - Extrude an L or U profile with filleted bends: inside radius R, outside R + t.
  - Or extrude the flat plate and add flanges as swept bends.
- Keep `t`, `R` and `K` as the first parameters.
- Check with `CadInspect`:
  - `what: "thickness"` should be t everywhere.
  - Sections across each bend show the radii.

## Hardware

Self-clinching (PEM-type) nuts, studs and standoffs press into sheet. Each needs a specific hole size and minimum sheet thickness, from the manufacturer's table. Model the hole and note the part number.

Sources: Protolabs sheet metal design guidelines; Xometry sheet metal design guide; *The Fabricator* (Benson) on K-factor. See `${COCO_SKILL_DIR}/../REFERENCES.md`.
