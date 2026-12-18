---
name: assemblies
description: Multi-part designs - one script with named bodies in their assembled positions, checked for interference, clearance and range of motion, with a bill of materials (made and standard parts), mass and centre of gravity, and design-for-assembly rules.
when_to_use: The design has more than one part (an enclosure and lid, a hinge, a bracket with screws, a mechanism), the user asks whether parts fit or collide, how far something opens or slides, for a BOM or parts list, or for the weight or balance point of an assembly.
---

# Assemblies

Model an assembly as one script that builds every part **in its assembled position**. Then check the parts against each other with `CadAssembly`. The kernel reports what each part is. Only the assembly check shows whether the parts work together.

## 1. Script layout

- One body per physical part. Pass each one to `show_object(part, name="lid")`, or set `result = {"base": base, "lid": lid, "pin": pin}`. **Name every body.** The names are used in every report and in the BOM.
- Put the shared interface dimensions at the top as parameters: hole pattern, wall, `clearance`, hinge axis. Derive both mating parts from them. If both parts use the same variable, they cannot drift apart.
- Model each part in its own local frame, then move it into place with a transform you can name: `lid = lid_part.translate((0, 0, base_h + gap))`. Keep the hinge axis and other joint axes as variables too. You will need them for the motion check.
- Repeated parts (four standoffs, two hinges) are the same shape moved. Build one and place copies, so the BOM groups them.
- Screws, nuts, bearings and inserts are **bought parts**. Don't model their threads. Either model a simple stand-in body (a cylinder with the head, so interference and access can be checked), or leave them out of the geometry. In both cases, list them in `<script>.bom.json` next to the script:

```json
[
  {"name": "cap screw", "qty": 4, "standard": "ISO 4762 M3x10", "material": "steel 8.8"},
  {"name": "heat-set insert", "qty": 4, "standard": "M3 x 5.7", "note": "check the vendor datasheet"},
  {"name": "bearing", "qty": 2, "standard": "608-2RS (8 x 22 x 7)"}
]
```

Supplier part numbers come **only** from the user or a datasheet they give you (`supplier`, `partNumber` fields). Never make one up.

## 2. Check

1. `CadRun` the assembly script.
2. `CadAssembly what: "interference"`. Every pair is checked:
   - **Interfering**: overlap volume, where it is, and the thinnest direction of the overlap (usually the direction to move a part).
   - **Touching**: parts in contact within 0.01 mm. This is right for faces that seat against each other, and wrong for parts that must move.
   - **Clearance under the threshold**: set `clearance` to the process's minimum (below).
   - The live view paints collisions red and gaps blue.

   Fix every interference unless it is a deliberate press fit. Then say so, with the interference in mm.
3. Moving parts: `CadAssembly what: "motion"`.
   - Give the moving `body`, `motion: "rotate"`, `axis` and `point` (the hinge axis; right-hand rule gives the direction), and `range` in degrees.
   - For a slider, use `motion: "translate"` with `axis` as the direction and `range` in mm.
   - The report gives the free range and the first contact each way, e.g. "free 0°..112°, hits the hinge block at 112.4°".
   - Compare that with the requirement ("the lid must open at least 100°"). If a stop is wanted, the contact is the stop. Make it a deliberate face, not an accidental corner.
   - Thin walls can slip between steps. Raise `steps` if a wall is thinner than the travel per step.
4. `CadAssembly what: "mass"` with the `material` (or `materials` per body) gives mass, centre of gravity and principal moments. Use it when it matters:
   - Will the device tip over? The CoG must stay over the footprint at the worst tilt or with the lid open. Run the check with the lid moved.
   - Hand-held weight.
   - Balance of a rotating part. The CoG should be on the axis, and a principal axis along it.
5. `CadAssembly what: "bom"` writes `bom.csv` and `bom.md` in the build folder. Give the user the table.

## Clearances between parts

| Situation | Gap per side |
|---|---|
| FDM, parts printed separately, snug/sliding | 0.2–0.3 mm |
| FDM, free movement | 0.4–0.5 mm |
| FDM print-in-place | ≥ 0.4–0.5 mm (more for large faces) |
| SLA | 0.1–0.2 mm sliding, ≥ 0.2–0.4 mm print-in-place |
| SLS / MJF | ≥ 0.5 mm, or they fuse |
| Machined, located fit | Use an ISO 286 fit: H7/g6 sliding, H7/h6 locating, H7/k6 transition, H7/p6 press. Get the numbers from `CadStackup what: "fit"`. |
| Machined, plain clearance (no fit called out) | ISO 2768-m on both sizes. Check the worst case with `CadStackup`. |

Set `clearance` in the interference check to the smallest gap the process can hold. Any gap flagged below it will fuse, bind or not assemble.

A gap that depends on several parts' tolerances (lid on housing on base) is a stack-up, not a single clearance. Use the tolerance-stackup skill.

## Design for assembly

Boothroyd–Dewhurst DFA is the classic method. Apply its questions to every part:

- **Fewer parts.** A part must stay separate only if it moves relative to its neighbour, must be a different material, or must come apart for assembly or service. Otherwise merge it. A printed clip replaces a screw, a nut and a washer.
- **Self-locating.** Parts should find their own position: pins and holes, a lip or spigot, chamfered lead-ins (0.5–1 mm × 45°). Don't rely on the assembler holding something while a screw goes in.
- **Asymmetry or full symmetry.** A part that can go in two ways will go in wrong. Make it fully symmetric so either way works, or clearly asymmetric with a key, offset hole or flat so only one way fits.
- **One direction.** Ideally everything goes in from the top (z down), stacked. No turning the assembly over, no sideways insertion.
- **Access.** A tool needs room. Check that the screwdriver or hex key has a straight line to every screw head, plus clearance around it:
  - Socket head: key ⌀ + about 2 mm.
  - Hex nuts: across corners + a few mm for a socket.
  - A long-shaft bit in a deep pocket: the pocket ⌀ is larger than the head.
  - Model the tool as a cylinder along the screw axis and run the interference check if in doubt.
- **Captive and standard fasteners.** One screw size per assembly where possible, and fewer screw sizes overall. Use heat-set inserts or nut traps in plastic, not threads cut in the plastic itself.
- **Fits are a decision.** Name each mating interface: what locates it, what holds it, what clearance it has.

## Things that fly or balance

- **Planes.** Name the wing body `wing`. Then `CadAssembly what=mass` reports where the CoG sits on the wing's mean aerodynamic chord (MAC). It also says what to move to bring it to 28%, such as the battery, the wing or nose weight.
  - Aim for 25-33% MAC for a plane with a tail; trainers sit near 25-30%.
  - A flying wing wants 15-20%.
  - Tail-heavy is the failure that crashes on the first flight. Nose-heavy only costs elevator authority.
- **Model the heavy bought parts.** Use stand-in blocks of their real size, with `materials`:
  - `LiPo` (3S 2200 mAh: 105 x 34 x 24 mm, ~185 g);
  - `brushless motor` (2212 class: ⌀28 x 26 mm, ~50 g);
  - `Li-ion`.
  They usually decide the balance, so leaving them out makes the CoG meaningless.
- **Printed airframes are shells.** Hollow the fuselage (1-2 mm skin), and use `LW-PLA`, `balsa` or `EPO foam` for wings and tail surfaces. A solid-PLA plane weighs several kilograms and will not fly.
- **Same idea for drones, robots and tip-over.** For drones, the total CoG should be under the centre of the props. For a robot or stand, check that the CoG stays inside the footprint at the worst pose, or at the worst lean angle you allow.

## Report

- List the parts (BOM table).
- Give the interference and clearance result: "no interference; tightest gap 0.25 mm, lid/base".
- Give the motion range against the requirement.
- Give mass and CoG if relevant (for a plane, % MAC and the move that balances it).
- List what you assumed: materials, clearances, the hinge axis.

Sources: Raymer, *Aircraft Design: A Conceptual Approach* (MAC and CG range); Boothroyd, Dewhurst & Knight, *Product Design for Manufacture and Assembly* (3rd ed., CRC Press, 2010); Ulrich & Eppinger, *Product Design and Development*; clearances from the design-for-3d-printing skill (Hubs, Formlabs, Xometry guides); ISO 286 fits from the fits-and-fasteners skill.
