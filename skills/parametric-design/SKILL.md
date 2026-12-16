---
name: parametric-design
description: Structure a CAD script around design intent so it stays editable, rebuilds correctly when dimensions change, and makes good sliders. Covers parameters, derived values, feature order, references, patterns and part families.
when_to_use: Writing any non-trivial part, turning a one-off model into a configurable one, making variants or a family (sizes S/M/L), or when a dimension change breaks the model.
---

# Parametric design

A parametric model is a small program: inputs (the dimensions a person would change), derived values, and features built from them. The test of a good one is that the user can drag any slider across its range and get a valid, sensible part.

## Choose the parameters

- **Parameters are what a person would ask to change**: width, wall thickness, screw size, number of slots. They are not every number in the script.
- **Derive everything else.** Hole positions come from width and edge margin; a boss diameter comes from the screw size; fillet radii come from wall thickness.
  - Bad: `hole_x = 23`.
  - Good: `hole_x = width / 2 - edge_margin`.
- **Put each parameter on its own line at the top**, in millimetres, with a range comment. The live viewer turns these into sliders:

  ```python
  width = 80        # [40:160]
  wall = 2.4        # [1.2:5:0.4]   min:max:step (steps of a 0.4 mm nozzle)
  screw = 3         # [2:6:1]       metric size; holes derive from it
  ```

  Ranges are the limits where the design still works, not arbitrary numbers. If the holes collide below 40 mm wide, the range starts at 40.
- **Name by meaning**: `bearing_od`, `lid_clearance`, `rib_count`. Not `d1` or `h2`.
- **Choose the right type.** Counts are integers; a standard part is a choice (look the size up in a table), not a free float.

## Validate inputs

At the top, after the parameters, check the combinations that break the design and fail with a clear message:

```python
assert wall * 2 < width, "wall too thick for the width"
assert hole_d + 2 * min_wall < boss_d, "boss too thin around the hole"
```

A clear error beats a silently broken boolean or a zero-thickness wall.

## Order the features by design intent

Build in the order a machinist or designer would think:

1. **Base body** from the defining sketch or primitive: the profile that carries the design.
2. **Additive features**: bosses, ribs, flanges.
3. **Subtractive features**: pockets, slots, holes.
4. **Patterns** of a feature, never copies typed out one by one.
5. **Edge treatments last**: fillets and chamfers.
   - They are the most fragile operation in every B-rep kernel.
   - A fillet that consumes a whole face fails; keep the radius below about half the adjoining wall.
   - Fillet the vertical edges before horizontal ones.

## Robust references

- **Position features from datums and parameters, not from computed geometry.** "Centre of the plate" and "8 mm from the left edge" survive changes. "The 3rd edge of face 5" breaks: topological naming is unstable in every kernel.
- **Prefer symmetric construction about the origin.** A centred part makes mirroring and patterns trivial, and keeps the origin meaningful.
- **Select by geometry, not by index.** In build123d and CadQuery, select faces with `>Z` / `.sort_by(Axis.Z)[-1]` / `faces(">Z")`, and filter edges by axis or position. Never select by list position after a boolean.

## Patterns and families

- **Linear and grid patterns:** derive the pitch from an available length and a count, or the count from a pitch. Don't fix both.
- **Circular patterns:** give the count and the pitch-circle diameter; the angle is `360 / n`.
- **Families (S/M/L, M3/M4/M5):** keep one table (a dict) of the values that change together, and select by key. Don't fork the script:

  ```python
  SIZES = {"M3": dict(clear=3.4, head=5.5, head_h=3), "M4": dict(clear=4.5, head=7, head_h=4)}
  s = SIZES[screw_size]
  ```

## Tolerances belong in parameters

- Clearances and fit allowances are parameters: `fit = 0.2  # [0:0.6:0.05]`. They depend on the printer or machine; the user will tune them.
- Model nominal sizes plus an explicit allowance. Don't bake an allowance into an odd-looking dimension (`hole = 3.4`, not `hole = 3.62`).
- The tables are in the `fits-and-fasteners` skill.

## Make the model explain itself

- One comment per feature group saying why, not what: `# ribs stop the base flexing when the clamp is tightened`.
- Keep the script short and linear. A 60-line obvious script beats a clever 25-line one.

## Check across the range

After the nominal build passes `CadCheck`, rebuild at the extremes of the two or three most important ranges (CadRun with `params`). Make sure the part is still valid (one solid, no zero-thickness walls, holes inside the body), and widen or narrow the ranges to match.

Background: Shah & Mäntylä, *Parametric and Feature-Based CAD/CAM* (Wiley, 1995), on features, design intent and constraint-based modelling. Mortenson, *Geometric Modeling* (3rd ed., 2006), on B-rep fundamentals. See `${COCO_SKILL_DIR}/../REFERENCES.md`.
