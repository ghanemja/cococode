---
name: everyday-parts
description: Defaults for the parts people ask for most - enclosures and lids, boards (Raspberry Pi, Pi Zero), fans, NEMA stepper mounts, 2020 extrusion, shelf and wall brackets, hooks, clips, stands, knobs, spacers - with the sizes, loads and clearances a designer would assume, so a one-line request becomes a sound part without the user spelling out every number.
when_to_use: The request names an everyday part or a common component to fit ("a case for my Pi 4", "bracket for a shelf", "mount for a 40 mm fan", "NEMA 17 bracket", "phone stand", "cable clip", "knob for a 6 mm shaft") and leaves sizes, loads or clearances unstated.
---

# Everyday parts: sensible defaults

When a request leaves something out, pick the default below, **say which defaults you used in one
line**, and put each one in the script as a named parameter so the user can change it with a
slider. Ask only when a missing number changes the design completely (for example, which board or
which motor). Look screw, insert and bearing sizes up with `PartLookup` rather than recalling them.

## Process defaults

- No process given: FDM printing in PETG or PLA, 0.4 mm nozzle. Walls 2.0 mm (5 perimeters at 0.4),
  floors 1.6 mm. Fillet outside edges 1 mm; leave the bed face sharp or chamfered 0.5 mm.
- Mating printed parts: 0.2 mm clearance per side for a sliding fit, 0.1 for a snug fit, 0.4 for a
  loose lid. Holes print 0.1–0.2 mm small.
- Machined (the user says aluminium, CNC or STEP): 6061-T6, inside corner radius ≥ 1 mm (3 mm
  preferred), ISO 2768-m on everything not called out.

## Enclosures and lids

- Inside size = contents + 1 mm per side (2 mm if cables bend inside); wall 2 mm; lid 2 mm.
- Lid fastening by default: four M3 screws into heat-set inserts in corner bosses (boss ⌀ = insert
  knurl ⌀ + 2 × 1.6 mm). Snap fits only when asked for tool-free (see the mechanisms skill).
- Lip between lid and box: 1.2 mm wide, 2 mm tall, 0.2 mm clearance per side.
- Board standoffs: ⌀6 mm, 3–5 mm tall (clear the solder on the back), with a hole for an M2.5 insert
  or a ⌀2.2 self-tap hole.
- Openings: USB-C 9.5 × 3.6 mm (plug overmould room), USB-A 13.5 × 6, HDMI 15.5 × 6.5, micro-HDMI
  7.5 × 4, Ethernet 16.5 × 14, 2.1 mm barrel jack ⌀8. Add 0.5 mm per side for alignment error.
- Vents: slots 2 mm wide with 2 mm bars, away from the bed side.

## Boards (mounting from the makers' mechanical drawings)

| Board | Board size | Hole ⌀ | Hole pattern | Hole inset |
| --- | --- | --- | --- | --- |
| Raspberry Pi 4 B / 5 | 85 × 56 × 1.4 | 2.7 (M2.5) | 58 × 49 | 3.5 from the left and bottom edges |
| Raspberry Pi 3 B/B+ | 85 × 56 × 1.4 | 2.7 (M2.5) | 58 × 49 | 3.5 |
| Raspberry Pi Zero / Zero 2 W | 65 × 30 × 1.4 | 2.7 (M2.5) | 58 × 23 | 3.5 |

The Pi's connectors overhang the board edge by about 1–2 mm on the USB and Ethernet side: put the wall
openings on that side flush with the connector faces, not the board. For any other board, ask for
or look up the maker's mechanical drawing; never guess a hole pattern.

## Fans (square axial, hole spacing centre to centre)

| Fan | Hole spacing | Hole | Opening |
| --- | --- | --- | --- |
| 30 mm | 24 | ⌀3.2 (M3) | ⌀28 |
| 40 mm | 32 | ⌀3.4 (M3) | ⌀38 |
| 60 mm | 50 | ⌀4.3 (M4) | ⌀57 |
| 80 mm | 71.5 | ⌀4.3 (M4) | ⌀76 |
| 120 mm | 105 | ⌀4.3 (M4) | ⌀115 |

Fan screws are self-tapping into the fan frame; M3 through a printed part.

## Stepper motors (NEMA)

| Motor | Face | Hole pattern | Screws | Pilot boss | Shaft |
| --- | --- | --- | --- | --- | --- |
| NEMA 14 | 35.2 square | 26 × 26 | M3 | ⌀22 | ⌀5 |
| NEMA 17 | 42.3 square | 31 × 31 | M3 | ⌀22 × 2 | ⌀5 |
| NEMA 23 | 56.4 square | 47.14 × 47.14 | ⌀5.0 through | ⌀38.1 × 1.6 | ⌀6.35 or ⌀8 |

Mounting plate: a ⌀22.5 (NEMA 17) clearance for the pilot boss, slots instead of holes when a belt
needs tensioning (slot length 5–8 mm), plate at least 4 mm thick printed or 3 mm aluminium.

## Aluminium extrusion (20 series, 2020/2040)

Slot opening 6.2 mm, M5 T-nuts, centre bore ⌀4.2 (tap M5). Brackets: M5 clearance ⌀5.5, holes 10 mm
from the profile face (slot centre), a 0.5 mm tongue into the slot locates the part.

## Brackets, shelves and hooks: loads

When no load is given, design for it, and state it:

- Shelf bracket: 15 kg on the shelf, carried by two brackets (75 N each), applied at the outer
  third of the arm. Safety factor 3 on printed parts, 2 on metal. Gusset or fillet the inside
  corner (radius ≥ 5 mm); arm depth ≥ 1/6 of its length. Screws: two per bracket into the wall,
  ⌀5 countersunk.
- Wall hook (coats, bags): 10 kg (100 N) at the hook tip; the hook mouth 25 mm.
- Headphone or tool hook: 2 kg.
- Monitor or TV: use the VESA pattern (75 × 75 or 100 × 100 with M4; 200 × 200 with M6) and never
  print the load-bearing part for a TV.
- Print orientation for anything loaded in bending: layers along the arm, not across it (the
  design-for-3d-printing skill explains why); say so in the reply.

Check every loaded part with `CadSimulate` (stress and safety factor) before calling it done.

## Small everyday parts

- Cable clip: inner ⌀ = cable ⌀ + 0.3 mm, opening 80% of the cable ⌀, wall 1.6 mm, screw hole ⌀3.5.
- Phone stand: back angle 65–70° from the desk, a lip 8 mm tall and 12 mm deep for a cased phone
  (phones with cases are 9–12 mm thick), a slot under the lip for the charging cable (12 × 8 mm).
- Knob on a D-shaft: ⌀6 shaft with a 4.5 mm flat; hole ⌀6.1 with the flat at 4.6; knob ⌀25–30 for
  fingers, grip ribs or knurl, a set screw (M3) for metal shafts.
- Spacer or standoff: inner ⌀ = screw clearance (`PartLookup` "M3"), outer ⌀ = 2 × screw ⌀ + 1.
- Plant pot: drainage holes ⌀6–8 (at least 3), a saucer 10 mm larger in diameter.
- Wall plug screws (in drywall or masonry): ⌀4–5 countersunk, so countersink the bracket holes.

## Report the assumptions

End with one line such as: "Assumed: PETG, 15 kg shelf on two brackets, 2 mm walls, M5 wall screws
- change any of these with the sliders or tell me." Never present an assumed load or size as if
the user had given it.
