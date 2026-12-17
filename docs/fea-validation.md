# CadSimulate: validation of the built-in structural solver

`CadSimulate` (src/cad/simtool.ts, solver in src/cad/fea.ts) runs a linear static finite-element analysis on a voxel model of the last build. This page records how it was checked against textbook solutions, the error it showed, how fast it is, and what it does not do.

All numbers below were measured on Node 22.23 on one core of the development container (December 2026).

## Reproduce

```sh
node --test test/fea.test.ts
```

The tests assert the error bounds quoted here and print every table row as a TAP diagnostic (`# ...`). The two finer plate rows (0.333 and 0.25 mm) are not in the test suite, because they take 16 s and 31 s. To reproduce them, change the voxel list in the plate test to `[1, 0.5, 0.333, 0.25]`.

## Method in one paragraph

The body's mesh is voxelized on a regular grid: one ray per (x, y) column, filled by winding number. Every voxel is the same cube, so there is one element stiffness matrix.

- **Element: hex8i.** An 8-node brick with Wilson-Taylor incompatible modes (nine bubble modes condensed out). Plain trilinear bricks (hex8) are too stiff in bending ("shear locking"); hex8i represents pure bending exactly.
- **Solver.** K u = f is solved without assembling K: conjugate gradients, preconditioned by a geometric multigrid V-cycle.
  - Coarse grids come from 2 × 2 × 2 agglomeration with exact Galerkin element matrices.
  - Smoothing is Chebyshev (degree 2) on the Jacobi-scaled operator.
  - The coarsest grid is solved by dense Cholesky.
- **Stress.** Stresses are recovered at element corners, bubble modes included, and averaged at nodes.
- **Design stress.** The highest nodal von Mises stress away from the edges of supports and load patches.

## 1. Cantilever, tip load (bending, shear locking)

Steel, E = 200 000 MPa, ν = 0.3. Beam 200 × 10 × 10 mm (L/h = 20), root face fully held, 100 N down spread over the tip face.

Reference values:

- Tip deflection, Euler-Bernoulli: δ = F L³ / (3 E I) = **1.6000 mm**. Timoshenko (with shear) gives 1.6031 mm.
- Mid-span bending stress: σ = 6 F (L/2) / (b h²) = **60 MPa**.
- Root bending stress: σ = 6 F L / (b h²) = **120 MPa**.

Columns:

- δ tip is the mean vertical displacement of the tip face.
- σxx mid-span is the top-surface value at x = L/2.
- Design σ is what the tool reports, compared with the root stress.

| element | elements through thickness | elements | δ tip (mm) | δ error vs E-B | σxx mid-span (MPa) | σ error | design σ (MPa) vs root 120 | CG iterations | time (s) |
|---|---|---|---|---|---|---|---|---|---|
| **hex8i** | 2 | 160 | 1.5930 | −0.44% | 60.00 | 0.00% | 114.4 (−4.7%) | 1 | 0.37 |
| **hex8i** | 4 | 1 280 | 1.5956 | −0.28% | 60.00 | 0.00% | 116.8 (−2.7%) | 9 | 0.53 |
| **hex8i** | 6 | 4 320 | 1.5964 | −0.22% | 60.00 | 0.00% | 116.8 (−2.7%) | 10 | 0.44 |
| **hex8i** | 8 | 10 240 | 1.5968 | −0.20% | 60.00 | 0.00% | 116.6 (−2.9%) | 10 | 0.91 |
| hex8 (plain) | 2 | 160 | 1.4030 | −12.31% | 57.17 | −4.72% | 96.8 (−19.3%) | 1 | 0.51 |
| hex8 (plain) | 4 | 1 280 | 1.5429 | −3.57% | 60.46 | +0.77% | 109.4 (−8.8%) | 9 | 0.52 |
| hex8 (plain) | 6 | 4 320 | 1.5724 | −1.72% | 60.78 | +1.30% | 112.5 (−6.3%) | 10 | 0.43 |
| hex8 (plain) | 8 | 10 240 | 1.5832 | −1.05% | 60.76 | +1.27% | 113.7 (−5.2%) | 10 | 0.82 |

What this shows:

- **Deflection.** hex8i is within 0.5% of beam theory from 2 elements through the thickness on. It sits slightly below, because the fully held root face also stops the Poisson contraction there, which a beam model ignores. Plain hex8 locks: 12% too stiff at 2 elements, and still 3.6% too stiff at 4.
- **Bending stress.** hex8i gets the mid-span surface stress exact at every resolution: corner stresses include the bubble modes, which make a linear stress field exact.
- **Design stress vs root stress.** The design value is 3 to 5% below the beam-theory root stress, for two reasons:
  - The tool leaves out the one layer of elements touching the edge of the held face (the stress there is singular, see below), so it reads just in front of the root.
  - The held root face is not a beam root.

  The raw peak at the support edge grows with refinement: 121, 124, 127 and 130 MPa. That is the expected support singularity. The tool reports it separately and does not use it.

Hex8i reached the < 5% deflection target at every resolution tested, so the tool asks for only 4 elements through the thinnest wall. Below that it warns.

## 2. Axial bar (exact)

Bar 100 × 10 × 10 mm, 1000 N tension. The end face is held in x only (free to contract), plus two point holds against rigid motion. Voxel size 2 mm.

| quantity | FEA | exact | error |
|---|---|---|---|
| elongation | 5.00000 × 10⁻³ mm | F L / (E A) = 5.00000 × 10⁻³ mm | 0.00% |
| stress | 10.000 MPa | F / A = 10 MPa | 0.00% |

## 3. Plate with a hole in tension (stress concentration)

Steel plate 120 × 40 × 2 mm with a central ⌀8 hole (d/W = 0.2), pulled along x with a nominal stress of 10 MPa.

Expected peak at the hole edge (Heywood's finite-width fit):

- Kt,net = 2 + (1 − d/W)³ = 2.512.
- Net-section stress: 10 × 40/32 = 12.5 MPa.
- σmax ≈ **31.4 MPa** (Kt,gross = 3.14; the Kirsch infinite-plate value is 3.0).

Columns:

- Surroundings: the level at least three neighbouring surface nodes of the peak also reach.
- 99th pct: the 99th percentile of nodal stress, for comparison.

| voxel (mm) | hole ⌀ in voxels | elements | design σ (MPa) | Kt | error | surroundings | 99th pct | iterations | time (s) |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 8 | 9 496 | 28.38 | 2.84 | −9.6% | 22.7 | 14.1 | 18 | 0.56 |
| 0.5 | 16 | 75 968 | 31.98 | 3.20 | +1.9% | 25.1 | 13.9 | 19 | 3.5 |
| 0.333 | 24 | 256 512 | 34.84 | 3.48 | +11.0% | 27.9 | 13.8 | 29 | 16.0 |
| 0.25 | 32 | 607 904 | 36.13 | 3.61 | +15.1% | 28.3 | 13.8 | 24 | 31.5 |

The peak lands where theory puts it: the two sides of the hole facing ±y.

The concentration is captured within about ±15% at any reasonable resolution. It does not converge cleanly, which is the known limit of voxel models on curved surfaces. A voxelized hole is a staircase:

- Its inner step corners read high: they are small re-entrant corners.
- The flat treads between them are shielded and read low (the "surroundings" column).

Refining makes the steps smaller but sharper, so the corner values creep up.

This is why the tool states "about ±15% at curved notches" in every report, and why the skill tells the agent to re-run at `resolution: "fine"` before trusting a safety factor within 30% of its target.

**Why the safety factor does not use a 99th percentile.** The original plan was to use the 99th percentile of stress away from the supports, to suppress singularities. On this plate it reads 13.9 MPa against a true peak of 31.4 MPa: 56% low. A local stress concentration occupies far less than 1% of a part's volume, so the percentile hides exactly the stresses that break parts. It is still reported (`percentile99`) for reference.

The safety factor uses instead the highest stress after excluding only the singular zones: one element layer around the edges of supports and load patches. The "surroundings" value then flags when that maximum is a one-voxel spike.

## 4. Own weight (gravity load)

Steel cantilever 300 × 20 × 20 mm under its own weight (accel = −1 g), voxel size 5 mm (4 elements through the depth).

| quantity | FEA | exact |
|---|---|---|
| tip deflection | 1.1649 × 10⁻² mm | w L⁴ / (8 E I) = 1.1692 × 10⁻² mm (−0.37%) |
| mass | 0.9420 kg | ρ V = 0.9420 kg |
| applied load | 9.238 N | m g = 9.238 N |

## 5. Equilibrium self-check

Every run computes the support reactions R = K u − f on the held nodes and checks them against the applied load. In every validation case above, |applied − reactions| / |applied| < 10⁻⁴ (typically 10⁻⁸). The tool prints this on its "Self-check" line ("the supports carry … N, equal to the applied load within …%"). A failure there means the solver did not converge, which in practice means the supports leave the part free to move.

## 6. Other checks in the test suite

- **Element matrices** (hex8i and hex8): symmetric, positive diagonal, and the six rigid-body modes produce zero force.
- **Voxelization:**
  - A box fills exactly.
  - Two overlapping boxes (an unmerged union) fill once.
  - A plate with a hole keeps its volume within 2% at 0.5 mm voxels.
- **Bearing load** on a hole: only the half of the hole wall facing the force is loaded, the total equals the applied force, and the reactions balance.
- **Printed post pulled across its layers** (PLA, 4 MPa): layer adhesion governs, with safety factor 6.3. The ideal is 45 × 0.6 / 4 = 6.75; it reads lower next to the held base, where the clamp restrains the Poisson contraction.
- **Pieces not connected to any support** are dropped with a warning instead of making the solver fail.
- **Bad input** gets a readable error: no supports, a support that touches nothing, zero load.

## Performance

Measured on one core, Node 22.23.

| model | elements | unknowns | CG iterations | voxelize | setup | solve | total |
|---|---|---|---|---|---|---|---|
| beam 300 × 20 × 20 (`normal`) | 60 928 | 207 213 | 14 | 9 ms | 0.60 s | 1.62 s | **2.4 s** |
| L-bracket with rib, PETG (`draft`) | 46 520 | 168 735 | 21 | — | — | — | 3.1 s |
| L-bracket with rib, PETG (`normal`) | 55 985 | 201 402 | 21 | — | — | — | 3.8 s |
| plate with hole, 0.5 mm voxels | 75 968 | 290 160 | 19 | — | — | — | 3.5 s |
| L-bracket with rib (`fine`) | 187 441 | 637 440 | 28 | — | — | — | 12.2 s |

The target was under 10 s for 60k voxels; typical runs take 2.5 to 4 s. What made it fast:

- **Multigrid preconditioning.** The CG iteration count stays at 10 to 30 regardless of size. Plain Jacobi-preconditioned CG needed hundreds of iterations on slender parts.
- **Galerkin coarse grids.** Exact Galerkin coarse operators, rather than rediscretizing the coarse grids, cut the thin-plate case from 65 to 19 iterations.
- **Generated matrix-vector product.** The element matrix-vector product is generated once per analysis, with the 576 matrix entries as constants: twice as fast in V8 as looping over a matrix array.

Memory is about 1 KB per element at the default sizes. Element counts are capped at 250 000 (about 15 to 30 s).

## Limitations

- **Linear elastic, static, small deflection.**
  - No yielding or plastic redistribution, so a safety factor below 1 means "yields", not "how much it bends after that".
  - No large rotation: snap fits, springs and flexures are out of scope.
  - No buckling: thin walls or slender struts in compression can fail far below the stress the tool reports.
  - No contact, friction, fatigue, creep, impact or temperature.
- **Isotropic material.** Printed plastics are anisotropic. The tool checks tension across the layer direction against strength × a knock-down factor (typical datasheet ratios: 0.6 PLA/PETG, 0.5 ABS/ASA, 0.4 PA6-CF, 0.85 SLS PA12), but stiffness is treated as isotropic. Infill below 100%, perimeters, moisture and print quality are not modelled. Printed-material values are approximate (±30%).
- **Voxel geometry.**
  - Curved surfaces are staircases. Stress at curved notches is about ±15% (table 3).
  - Features smaller than about 2 voxels are lost or exaggerated. The tool warns when the voxel volume differs from the mesh volume by more than 10%, or when a wall has fewer than 4 elements through it.
- **Idealized boundary conditions.**
  - Supports are perfectly rigid.
  - Stresses within one element of a support or load-patch edge are singular. They are reported but not used.
  - Sharp inner corners of the CAD model are also singular: their stress grows with refinement. The tool flags one-voxel spikes, and the skill tells the agent to add a fillet rather than trust the number.
- **Bodies are bonded** where they touch, when several are analysed together.
- **Guidance, not certification.** The results are good for comparing variants and for catching parts that are clearly too weak or clearly overbuilt. For safety-critical parts (people, overhead loads, pressure) or results near the limit: a professional analysis and a physical test.
