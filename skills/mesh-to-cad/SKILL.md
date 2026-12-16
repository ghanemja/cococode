---
name: mesh-to-cad
description: Turn an STL, OBJ or PLY mesh or a 3D scan into an editable parametric CAD model (reverse engineering), checked against the original.
when_to_use: The user gives a mesh or scan file, asks to "convert STL to STEP", "make this STL editable", "reverse engineer", "remix" or "fix" a downloaded model, or to rebuild a scanned part.
---

# Mesh to CAD

A mesh is a measurement of a part's surface. It doesn't record what the part was meant to be. The goal is not to wrap the triangles in a solid. It is to recover the design intent: the plate is 8 mm thick, the holes are M3 clearance on a 46 × 26 pattern, the boss is ⌀18. Then rebuild that intent as a parametric script and prove the rebuild matches the mesh.

Never "convert" by turning each triangle into a face. That gives a STEP file of thousands of faces that no one can edit. Say this to the user if that is what they asked for, and offer the rebuild instead.

## Workflow

1. **Measure it.** Run `MeshAnalyze` with `what: "features"` on the file.
   - The tool finds the flat faces, cylinders and spheres the part is made of.
   - It also reports thicknesses between opposite faces, hole patterns, and holes that match standard sizes.
   - Positions are in a canonical frame: the largest flat face on z = 0, the part in the +x +y +z corner.
   - **Check the units.** If the whole part is a few units across, the file is probably in metres or inches. Ask, or scale by 1000 (metres) or 25.4 (inches).
   - **Check the share explained.** If the primitives explain less than ~85% of the surface, the rest is fillets, chamfers, freeform surfaces or noise.
2. **Cut sections.** Run `MeshAnalyze` with `what: "section"` through every feature the summary leaves unclear.
   - Through the middle of the base plate, and through each boss and pocket.
   - Lengthwise through slots, ribs and fillets.
   - Sections give exact outlines and round holes, and show fillet and chamfer sizes as the corner shape.
3. **Write down the design intent** before any code. A short list:
   - Base: 60 × 40 × 8 plate.
   - Boss: ⌀18 × 12 tall, centred on the plate.
   - Bore: ⌀8 through the boss and the plate (a 608 bearing shaft?).
   - Holes: 4 × ⌀3.4 (M3 clearance) on 46 × 26, symmetric about the centre.
   - Snap every measurement to the value a designer would have typed (see **Snapping measurements** below).
   - Mark what you inferred and what you measured, and ask about anything ambiguous that matters for function.
4. **Rebuild it as a parametric script.**
   - Load the `parametric-design` skill for structure.
   - Build in the canonical frame, with every dimension a named variable.
   - Use features (extrude, hole, fillet, pattern), not imported geometry.
5. **Prove it matches.** Run `CadRun`, then `MeshAnalyze` with `what: "compare"` on the original file. It aligns the two (ICP) and reports the deviation both ways, with the worst regions.
   - **"Scan → CAD" large** means a feature of the original is missing from the rebuild.
   - **"CAD → scan" large** means the rebuild adds material the original lacks.
   - Fix the largest region, rebuild and compare again.
   - Typical targets for p95 (the 95th-percentile deviation):
     - About 0.05 mm for an STL exported from CAD.
     - About 0.2 mm for a good structured-light scan.
     - About 0.5 mm for a photogrammetry scan.
     - Say which target you used.
6. **Export.** STEP for CAD and machining, 3MF/STL for printing. Report the dimensions you chose and the final deviation.

## Snapping measurements

Scans and tessellated STLs never give round numbers. Rules, in order:

1. **Standard parts win.** Holes become standard sizes. The tool names the matches; the tables are in the `fits-and-fasteners` skill.
   - ⌀3.4 → M3 clearance; ⌀2.5 → M3 tap drill; ⌀22 → 608 bearing seat.
   - Check whether a hole is a fit (bearing, pin, shaft). If it is, model the nominal size and note the fit; don't model the measured clearance.
2. **Designers type round numbers.**
   - Millimetre parts: snap to 0.5 mm, or 0.1 mm for small features. ⌀17.994 → 18; 7.997 → 8.
   - If many dimensions sit near multiples of 25.4, or 25.4/16, the part was designed in inches.
3. **Symmetry and patterns are intent.**
   - If features are within the scan noise of symmetric, make them symmetric.
   - Holes in a pattern share one diameter and an exact pitch.
4. **Angles** snap to 90°, 45°, 30° or 60°, and draft angles to 0.5°–3°, unless function says otherwise.
5. **Shrinkage and wear.** A scanned printed or moulded part is not the design.
   - Printed holes come out undersized and outer walls oversized by about 0.1–0.2 mm.
   - Worn or broken parts are worn or broken: rebuild what the part was meant to be, and say so.

## Point clouds and poor scans

- `MeshAnalyze` reads bare point clouds (PLY or XYZ) and estimates normals from each point's neighbours. Features and compare work; sections need faces.
- Noisy scans: raise `tolerance` in `features` (e.g. to 0.3–0.5 mm) until faces stop breaking into pieces.
- Holes in the scan: shiny, dark and deep features often have no data. Infer them from symmetry or ask; never invent a dimension silently.
- Several scans of one part: compare each against the rebuild. They need no common frame, because compare aligns them itself.

## Limits to tell the user about

- Freeform surfaces (organic shapes, sculpted grips) are not primitives. Options:
  - Approximate them with lofts or splines through measured sections.
  - Keep the mesh for that region.
  - Ask whether exact form matters.
- Fillets and chamfers below the scan resolution cannot be measured. Choose common values (0.5, 1, 2 mm) and say so.

Background: Várady, Martin & Cox, "Reverse engineering of geometric models — an introduction", *Computer-Aided Design* 29(4), 1997. Feature detection follows Schnabel, Wahl & Klein, "Efficient RANSAC for point-cloud shape detection", *Computer Graphics Forum* 26(2), 2007. Alignment uses ICP (Besl & McKay, *IEEE TPAMI* 14(2), 1992). See `${COCO_SKILL_DIR}/../REFERENCES.md`.
