---
name: simulate-and-optimize
description: Check whether a part is strong and stiff enough with CadSimulate (built-in linear static FEA), then iterate the design (ribs, fillets, thickness) until it meets a safety factor with the least material.
when_to_use: The user asks "will it hold X kg?", "is this strong enough?", "how much will it bend?", "make it lighter but still strong", "where will it break?", or gives a load for a bracket, mount, hook, shelf support, clamp, arm or any load-bearing part. Also before calling a load-bearing design done.
---

# Simulate and optimize

`CadSimulate` runs a linear static finite-element analysis on the last `CadRun` build: the part is voxelized (about 60 000 cubes by default), solved in a few seconds, and the result comes back as deflection, stress, a safety factor with a verdict, the weakest region in words, mass and a self-check. It also colours the stress on the part in the live viewer.

It answers "roughly how strong, and where is it weakest" well (validated against beam theory and a plate with a hole: docs/fea-validation.md). It is design guidance, not certification. Its accuracy depends far more on the loads and supports you give it than on the solver.

## 1. Set up loads realistically

Turn the user's words into forces in newtons:

- **Mass to force:** 1 kg weighs 9.81 N. 5 kg is 49 N.
- **Dynamic factor:** multiply by what really happens to the load.
  - 1.0: a static load that is set down gently and stays.
  - 1.5 to 2: a shelf, hook or mount that things get put on or taken off (the default for household parts).
  - 2 to 3: a handle, a step, a load that is dropped or jerked, vehicle or bike parts.
  - Say which factor you used and why.
- **Where the load really acts:**
  - A bolt or pin in a hole pushes on one side of the hole: use `type: "bearing"` with the hole's `point`, `axis` and `radius`. Never put a bolt load on a single point.
  - A shelf or a box on a surface spreads its weight: use `type: "force"` on that face or a `box` over the area it covers. Use `pressure` for fluids, or for a known contact pressure.
  - A hanging load on a hook acts at the bottom of the hook's curve: a `point` with a `radius` about the size of the strap or rope.
  - The part's own weight only matters for big metal parts or high g: `type: "gravity"`, `accel: [0, 0, -1]` (or `[0, 0, -5]` for a 5 g shock).
- **Direction matters:** a bracket loaded down at the tip and one loaded sideways are different problems. If the direction is not stated, check the worst plausible one too.

Coordinates are the part's own (millimetres, as built). Use the hole positions from the script parameters or from `MeshAnalyze`.

## 2. Choose supports honestly

The support is where the part is held. It is the most common source of wrong answers.

- **Bolted to a wall through holes:** hold the hole walls (`point` + `axis` + `radius` of each hole) and, if the back face is pressed flat on the wall, the back face as well (`face: "x-"` or a `box`). Holding only the holes is conservative; holding the whole back face is optimistic.
- **Clamped in a vise or glued:** hold the clamped face fully.
- **Resting on a table or a shelf:** hold only the direction it cannot move: `constrain: "z"` on the bottom face. Add one small `point` held in x and y (and a second in one direction) so it cannot slide, or the solve will not converge.
- **Symmetric part, half the load:** do not do this here. Model the whole part.
- A held region is perfectly rigid. Real walls, screws and glue give a little, so stress right at the edge of a support is overestimated. The tool reports that raw peak separately and does not count it.

## 3. Run it

```json
{
  "material": "petg",
  "fixed": [{"point": [0, 10, 30], "axis": [1, 0, 0], "radius": 2.2}, {"point": [0, 30, 30], "axis": [1, 0, 0], "radius": 2.2}],
  "loads": [{"type": "force", "box": {"min": [40, 0, 5], "max": [80, 40, 5]}, "force": [0, 0, -98]}],
  "targetSafetyFactor": 2
}
```

- Materials: `pla`, `petg`, `abs`, `asa`, `pa12` (SLS nylon), `pa6-cf`, `al6061-t6`, `al7075-t6`, `s235`, `ss304`, or `custom` with `{E, nu, yield, density}`.
- Target safety factor: 2 for most printed parts. 1.5 for metal parts with well-known loads. 3 or more when people could get hurt, or the load is uncertain.
- `resolution`: `draft` (20k voxels, about 1 s) for comparing variants, `normal` (60k) by default, `fine` (200k) to confirm a final number.

## 4. Read the result

- **Self-check first.** The reactions must balance the applied load (to well under 1%) and the solver must have converged. If not, the supports leave the part free to move: hold more of it.
- **Deflection.** Is it stiff enough for its job? A shelf bracket that sags 3 mm at the tip may hold but will look broken. Over about 2% of the part size, the linear assumption no longer holds and the part is too flexible anyway.
- **Design stress and safety factor.** The design stress is the highest von Mises stress away from the edges of supports and load patches. The safety factor is strength ÷ design stress (or layer strength ÷ tension across layers for printed parts, whichever is lower).
  - PASS: at or above the target.
  - MARGINAL: it should not break at this load, but there is not enough margin.
  - FAIL: it is predicted to yield or break.
- **Singularities.** Stress at a perfectly sharp inside corner, or at the edge of a rigid support, keeps rising as the mesh gets finer. It is a real warning (sharp inside corners do crack), but the number itself means nothing.
  - When the tool says the peak is a local spike, add a fillet there (r ≥ 1 mm for printed parts, or 0.5 × the wall thickness), then judge the stress next to it.
- **Mesh sensitivity.** Voxel stresses at curved notches (holes, fillets) are within about ±15%. Before you trust a safety factor within 30% of the target, re-run with `resolution: "fine"` and compare. If the number moves more than 10%, report the range.

## 5. Iterate to the lightest part that passes

Make every dimension you may change a script parameter first (see parametric-design). Then loop:

1. **Simulate.** Note the safety factor, the deflection, the mass and the weakest region.
2. **Find why it is weak there.** The report gives the dominant stress, for example "tension along x" at the top of a cantilever arm. That is bending.
3. **Change the cheapest thing that fixes it:**
   - **Bending (tension on one face, compression on the other):** make the section deeper in the direction of the load. Bending stress goes with 1/depth², stiffness with depth³. A rib under the arm is the most efficient fix: depth without much mass. Rib thickness ≈ 0.6 to 1 × the wall it supports, height up to about 5 × its thickness.
   - **Stress at an inside corner:** add or enlarge a fillet. A fillet of radius r at a corner of thickness t cuts the peak roughly in proportion to √(t/r) when r is small. This is the cheapest fix of all.
   - **Around a bolt hole:** more edge distance (≥ 2 × the hole diameter from the edge in the load direction), a boss or a washer face, a bigger or second bolt.
   - **Printed part failing across layers:** reorient the print so the layers run along the main stress, or add thickness where the tension crosses the layers. Tell the user which orientation the analysis assumed.
   - **Overbuilt (safety factor more than 3× the target):** thin the walls away from the weakest region, add pockets or lightening holes where the stress map is blue, or lower the infill.
4. **Rebuild** with `CadRun` (new parameter values), then **re-simulate** with the same loads and supports.
5. **Stop** when the safety factor meets the target and the deflection is acceptable. Do the last run at `resolution: "fine"`. Report each variant as a short table: change, mass, max deflection, safety factor. The best design is the lightest that passes, not the strongest.

Change one thing per iteration. Most parts converge in 2 to 4 iterations.

## 6. Check with a hand calculation

Before believing any FEA number, estimate it by hand. If the two differ by more than about 30%, the loads or supports are probably wrong, not the hand calc.

- **Cantilever with an end load F, length L:**
  - Rectangular section of width b and depth h.
  - Root stress σ = 6 F L / (b h²).
  - Tip deflection δ = F L³ / (3 E I), with I = b h³ / 12.
- **Same with a uniformly spread load w (N/mm):**
  - σ = 3 w L² / (b h²).
  - δ = w L⁴ / (8 E I).
- **Simply supported beam, centre load:**
  - σ = 3 F L / (2 b h²).
  - δ = F L³ / (48 E I).
- **Tension or compression:** σ = F / A.
- **Bolt bearing on the hole wall:** σ = F / (d t), for bolt diameter d and wall thickness t.
- **Hole in a plate under tension:** the peak is about 3 × the nominal stress.
- **Thin-walled ring or tube under pressure p:** hoop stress σ = p r / t.

Units: N, mm, MPa (N/mm²). E for PLA is about 3000 MPa, PETG about 2000, aluminium 69 000, steel 200 000.

## 7. Printed parts

FDM parts are not isotropic.

- Along the layers they reach roughly the datasheet strength at 100% infill.
- Across the layers they reach only 40 to 60% (60% for PLA and PETG, 50% for ABS and ASA, 40% for carbon-filled nylon). SLS nylon is nearly isotropic (about 85%).
- The tool checks the tension across layers along `layerAxis` (default z: printed as modelled, z up) with that knock-down, and reports which check governs.
- Infill below 100% lowers both strength and stiffness. The tool assumes solid material, so tell the user to print load-bearing parts with 4 or more perimeters and 40% or more infill, or treat the result as optimistic.
- Plastics creep under sustained load. For a load held for months (a shelf), use a safety factor of at least 3, or about half the strength.
- Heat lowers strength fast. PLA softens near 55 °C (a car in summer); prefer PETG, ASA or nylon there.
- Printed values are approximate (±30%). For anything that matters, print one and load-test it to failure, then use a part of the same print settings.

## 8. When to say "get a real analysis or a test"

Say it plainly when any of these hold:

- People could be hurt if the part fails: climbing, seating, lifting, overhead loads, child products, vehicles, pressure vessels.
- The result is MARGINAL and the load is uncertain.
- The physics is outside what the tool models:
  - buckling of thin walls or slender struts in compression;
  - large deflection (springs, snap fits, flexures);
  - contact or friction between parts;
  - fatigue (vibration, repeated loading over many cycles);
  - impact;
  - temperature;
  - composite layups.
- The design depends on a number within ±15% of failure.

The tool's verdict is a design aid. Never present it as a certification or a guarantee.
