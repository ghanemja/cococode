---
name: reconstruct-from-images
description: Rebuild a part from photos, hand sketches or technical drawings, with a defensible scale and a list of which dimensions were measured and which were estimated.
when_to_use: The user shares a photo of a part (broken, worn, lost, to copy or to fit), a napkin sketch, a screenshot, or a 2D drawing (PDF or image) and wants a CAD model of it.
---

# Reconstruction from images

A picture fixes shape and proportion, never size. Every reconstruction has two parts: the topology (what features exist and how they relate) and the scale (a few real measurements). Get the topology from the image and the scale from the user or a reference. Then be honest about which numbers are which.

## 1. Read the part

Describe what you see before you model anything:
- **Base form:** plate, block, cylinder, L-bracket, tube, shell.
- **Features:** holes (through or blind, countersunk or counterbored), slots, bosses, ribs, pockets, fillets, chamfers, threads, text.
- **Relations:** symmetry planes, patterns (linear or circular, with count), concentric features, features aligned to an edge.
- **Function:** what mates with what, which faces carry load, which holes take fasteners. Function decides the dimensions you can't see.

If you can't see images, say so and ask the user to describe the part with the list above as a guide.

## 2. Fix the scale

In order of preference:

1. **A dimension the user measured.** Ask for the one or two that fix scale and fit, usually the overall length and the critical hole or mating diameter.
   - Ask for calipers if they have them; a ruler gives about ±0.5 mm.
   - Tell them where to measure: "outside to outside across the flats, not the rounded ends".
2. **A drawing's own dimensions.** Use them exactly. Never scale a drawing off the image.
3. **A reference object in the same plane as the part:**

   | Reference | Size |
   |---|---|
   | ISO/IEC 7810 ID-1 card (bank card) | 85.60 × 53.98 mm |
   | 1 euro coin | ⌀23.25 mm |
   | 2 euro coin | ⌀25.75 mm |
   | US quarter | ⌀24.26 mm |
   | US penny | ⌀19.05 mm |
   | UK £1 coin (12-sided) | 23.43 mm across corners |
   | A4 sheet | 210 × 297 mm |
   | US Letter sheet | 215.9 × 279.4 mm |

   - A reference only scales objects at the same distance from the camera.
   - Perspective shrinks what is further away. Favour photos taken straight on, from a distance, with the reference touching the part.
4. **Standard parts in the picture.** Screw heads, bearings, USB-C plugs (8.25 × 2.4 mm shell), and 2.54 mm header pitch set the scale. The fastener tables are in the `fits-and-fasteners` skill.

## 3. Read drawings correctly

- **Projection:** first-angle (ISO, Europe) or third-angle (ASME, USA). Look for the truncated-cone symbol in the title block.
  - First angle: the view from the left is placed on the right.
  - Third angle: the view from the left is placed on the left.
  - Getting this wrong mirrors features.
- **Dimension marks:**
  - ⌀ is a diameter, R a radius.
  - □ marks a square, and SR / S⌀ a sphere.
  - "4×" is a count. "THRU" means through.
  - ⌴ is a counterbore and ⌵ a countersink, ↧ a depth.
  - "M6×1 ↧12" is a threaded hole.
- **Reference dimensions:** a dimension in parentheses is for reference only and duplicates another; use the controlling one.
- **Hidden lines:** dashed lines are hidden edges. Centre lines (long-short dashes) mark axes and symmetry.
- **Tolerances:** a tolerance block (±, H7, a GD&T frame) tells you which features are functional. Carry it into the spec as a tight check.
- **Missing dimensions:** derive them from the others when the drawing is fully dimensioned. Never measure the image.

## 4. Spec with honesty

In `part.spec.json`:
- Measured or drawn dimensions get tight tolerances (±0.1–0.2 mm).
- Estimated ones get loose tolerances (±1–2 mm or ±5%).

In the reply, list both groups: "measured: length 84, hole ⌀6.2; estimated from the photo: boss height ~12, fillet ~R2".

## 5. Build, then compare to the image

1. Build with `CadRun`, following the `parametric-design` skill for the script.
2. `CadRender` from the same viewpoint as the photo (iso, front or top).
3. Compare feature by feature against the image: count holes, check which side features are on, check proportions.
4. Fix mismatches before declaring it done.
5. When a part replaces a broken one, check the mating features hardest. Suggest printing just the mating region first (a "fit test" slice), and say why.

## Multi-view and photogrammetry

- Several photos from known directions (front, side, top) work like a drawing: align them by shared features.
- For a full photogrammetry or phone-LiDAR scan, export it as a mesh and use the `mesh-to-cad` skill instead.
- Background: Hartley & Zisserman, *Multiple View Geometry in Computer Vision* (2nd ed., 2004). Perspective scaling is why a single reference only fixes one depth plane.

Sources: ISO/IEC 7810 (card size); European Central Bank and US Mint coin specifications; ISO 128 and ISO 5456-2 (projection methods); ASME Y14.5-2018 (dimension symbols). See `${COCO_SKILL_DIR}/../REFERENCES.md`.
