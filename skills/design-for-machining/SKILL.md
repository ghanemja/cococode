---
name: design-for-machining
description: Design rules for CNC milled and turned parts - tool access, internal corner radii, pocket and hole depths, walls, threads, setups, default tolerances (ISO 2768) and what to put in a STEP hand-off.
when_to_use: The part will be machined (CNC, mill, lathe, router), the user wants STEP for a machine shop or a quote (Xometry, Protolabs, PCBWay, a local shop), or names a metal such as aluminium 6061 or steel.
---

# Design for machining

A milling cutter is a spinning cylinder that comes in from one side. Every rule follows from that. It can't make a sharp inside vertical corner, can't reach under an overhang, and gets worse the longer it sticks out. Design so every feature is reachable from as few directions as possible (ideally one or two setups), and make the STEP carry the intent.

## Geometry rules (3-axis milling)

| Feature | Rule |
|---|---|
| Internal vertical corners | Always radiused. R ≥ 1/3 of the pocket depth; ~1 mm larger than the tool radius gives a better finish (e.g. R3.5 for a ⌀6 cutter). Need a square inside corner for a mating square part? Add "dog-bone" or "T-bone" relief cuts |
| Pocket floor corners | Sharp, R0.5 or R1 (a bull-nose tool), unless a ball end mill is wanted |
| Pocket depth | ≤ 4 × pocket width (cutter reach); deeper needs long tools, costs more and finishes worse |
| Wall thickness | Metal ≥ 0.8 mm (0.5 feasible); plastic ≥ 1.5 mm (1.0 feasible). Thin tall walls chatter |
| Drilled holes | Use standard drill sizes. Depth ≤ 4×D recommended, 10×D typical. Blind holes get a 118° drill point at the bottom: model it, or tell the shop a flat bottom is required |
| Threads | Use standard metric coarse. Tapped length 1.5×D minimum, 3×D is plenty (strength comes from the first few threads). M2 is the practical small limit; M6 and up are cheap and robust. The tap-drill hole goes ~0.5×D deeper than the thread in blind holes |
| Undercuts | Avoid, or use standard T-slot / dovetail / keyseat cutter widths |
| Text | Engraved, not embossed, ≥ 0.5 mm deep, sans-serif |
| Outside edges | Chamfer 0.5 × 45° on outer edges (deburr). Use fillets only when needed: they need a dedicated tool |

## Setups and datums

- **Count the faces features are machined from.** Each new direction is a setup: more cost and more alignment error. Move features to shared faces when function allows.
- **Choose datums:** one big flat face (A), and two perpendicular edges or a hole and a slot (B, C).
  - Dimension functional features from datums, not chained from each other. Chained dimensions stack their tolerances.
- **Workholding:** the part must be holdable. Leave parallel faces for a vise, or a flat back for fixturing, and keep stock for clamping if the shape is organic.

## Turned parts (lathe)

- Make them rotationally symmetric.
- Put grooves and relief undercuts at shoulders where threads end: a thread-relief groove about one pitch wide and minor-diameter deep.
- Put chamfers on every edge.
- Diameters and lengths come from the lathe's turned stock, so keep the largest diameter at a stock size.

## Tolerances

**Unspecified dimensions:** state "ISO 2768-m" (medium) on the drawing or quote. Linear tolerances:

| Nominal range (mm) | 0.5–3 | >3–6 | >6–30 | >30–120 | >120–400 | >400–1000 |
|---|---|---|---|---|---|---|
| ISO 2768-m | ±0.1 | ±0.1 | ±0.2 | ±0.3 | ±0.5 | ±0.8 |

Typical CNC capability is ±0.1 mm by default, ±0.025 mm on request (it costs more).

**Fits** for bearings, dowels and shafts get ISO 286 limits (H7 holes, etc.); see the `fits-and-fasteners` skill.

**Only tolerance what matters.** Every tight tolerance is a cost. Call out the functional ones, with GD&T where position matters more than size:
- Hole patterns → position tolerance relative to datums.
- Mating faces → flatness, perpendicularity.

## Materials (common choices)

- **Aluminium 6061-T6:** the default; machines well, anodizes.
- **7075:** stronger.
- **Stainless 303/304:** 303 machines best.
- **Mild steel 1018:** cheap, rusts.
- **Brass C360:** free-machining.
- **Plastics:** POM/Delrin (low friction, stable), PEEK (high temperature), nylon (absorbs water, moves).

## Hand-off

- STEP (AP214/AP242) of the finished part in mm, from `CadExport`.
- With it, a short note:
  - material and finish;
  - quantity;
  - which faces and holes are critical, and their tolerances;
  - thread callouts (e.g. "4× M5×0.8 ↧10, tapped").
- Threads are usually modelled as plain tap-drill holes plus a callout, not as helical geometry: say so.
- Check the STEP is one closed solid: `CadCheck` (`bodies: 1`).

Sources: Hubs, "How to design parts for CNC machining"; ISO 2768-1 (general tolerances); ISO 286 (limits and fits); ASME Y14.5-2018 (GD&T); *Machinery's Handbook* (Oberg et al., 31st/32nd ed.). See `${COCO_SKILL_DIR}/../REFERENCES.md`.
