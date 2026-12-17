---
name: tolerance-stackup
description: One-dimensional tolerance stack-ups (worst case, RSS, Monte Carlo) and ISO 286 / ISO 2768 tolerances - building the dimension chain from a datum, signs, choosing the method, finding which tolerance to tighten, and reporting the result.
when_to_use: A gap, clearance, end float, alignment or fit depends on several parts' dimensions; the user asks whether parts will always fit, what tolerance to put on a drawing, for a stack-up or tolerance analysis, or for an ISO fit (H7/g6, press fit, transition fit).
---

# Tolerance stack-up

Every functional gap depends on the dimensions around it. A stack-up adds up those dimensions with their tolerances and tells you the range of the gap. Use `CadStackup`.

## 1. Define the requirement

Name the gap and its limits **before** collecting dimensions:

- "Gear end float 0.1–0.5 mm."
- "The lid must clear the PCB by ≥ 0.3 mm."
- "Shaft protrusion 2 ± 0.2."

A one-sided requirement is fine: give only `min` or `max`.

## 2. Build the loop

1. Start at one side of the gap. Walk through the parts, one dimension at a time, along the measurement direction, until you arrive at the other side of the gap. The loop must be closed and must follow **the dimensions that are actually toleranced on the drawings**:
   - Walk from a datum face across each part's own dimension to its mating face. That is how parts are inspected.
   - Don't use a dimension that nobody controls. If the loop needs "distance from edge to hole" and the drawing gives "edge to edge" and "edge to hole", use the two drawn dimensions.
2. Every part appears **once**, through the one dimension between its two contact faces in the loop. If a part appears twice, the loop goes the wrong way or the datum is badly chosen. Re-dimension the part so one dimension carries the function.
3. Give each dimension a sign: **+1 if making it bigger opens the gap, −1 if it closes it.** Check the signs with the nominal: the sum of direction × nominal must equal the nominal gap you see in the CAD. Measure it with CadInspect, or with CadAssembly on the assembled bodies.
4. Include everything that moves the faces:
   - Bearing widths, gasket thickness (compressed), washer and shim thickness.
   - Plating or coating (counts twice on a diameter).
   - For printed parts, the printer's dimensional accuracy (FDM typically ±0.2 mm or ±0.2%; take the larger).
5. Fewer links means a smaller stack. If the loop has many links, try to shorten it: dimension from a common datum, or locate the parts directly to each other.

## 3. Tolerances per link

- **Explicit**: `0.1` (±), `"+0.1/-0.05"`, `{plus, minus}` (minus as a magnitude), or signed `{upper, lower}` for zones that don't include the nominal, e.g. `{upper: 0.035, lower: 0.022}`.
- **ISO 286 class**: `"8H7"`, `"25g6"`, or `"H7"` with `nominal`. Holes are upper case, shafts lower case. Covered: sizes up to 120 mm; holes C D E F G H JS K M N P R S; shafts c d e f g h js k m n p r s; IT1–IT14.
- **ISO 2768-1 general tolerances**: `"f"`, `"m"`, `"c"`, `"v"` with `nominal`. Use this when the drawing has no tolerance on the dimension and says "ISO 2768-m". m is the usual machining default.
- Distribution: `normal` (default; ±tol is taken as ±3σ, i.e. a capable, centred process) or `uniform` (anything in the band is equally likely: hand work, poorly controlled processes, purchased parts with unknown spread).

## 4. Choose the method

| Method | Assumes | Use when |
|---|---|---|
| Worst case | every part at its worst limit at once | few links (≤ 3–4), one-offs and prototypes, safety-critical or no-rework assemblies, and 100% interchangeability required |
| RSS (statistical) | independent, centred, normal, ±tol = ±3σ | many links, volume production with process control; accepts a small reject rate |
| Monte Carlo | the distributions you give | non-normal or asymmetric tolerances, to read the reject rate and Cpk directly |

- RSS is optimistic if processes drift or aren't centred. A common correction is to inflate it (Bender: ×1.5), or require Cpk ≥ 1.33 instead of ≥ 1.0.
- If worst case passes, the design is robust: report that.
- If only RSS passes, say so plainly and give the predicted reject rate.

## 5. Read the result and fix it

`CadStackup` reports:

- Nominal gap and worst-case range.
- RSS range.
- Monte Carlo out-of-spec fraction and Cpk.
- Each contributor's share of the variance (var%) and of the worst case (wc%).
- A verdict.

If the stack fails:

1. **Centre first.** If the mid-tolerance gap is off the centre of the requirement, change a nominal. That costs nothing. The report says by how much.
2. **Then tighten the biggest contributor**, the top var% line. Tightening a small contributor barely helps: variances add as squares, so halving a 10% contributor gains almost nothing. The report gives the tolerance the top contributor needs for Cpk 1.33.
3. Prefer tightening the contributor that is **cheap to hold tight**:
   - A ground or reamed feature.
   - A purchased part with a tight standard tolerance (bearing widths are typically −0.12/0 mm or better).
   - A dimension machined in the same setup as its mating datum.
4. **Or change the design to shorten the loop**:
   - A shim or spacer selected at assembly.
   - An adjustable feature (slots, set screw).
   - A compliant element (wave washer, spring) that absorbs the variation.
   - Locate the parts directly to each other instead of through a chain.

## Fits

Use `CadStackup what: "fit"` with `cls: "8H7/g6"` (or `hole`, `shaft`, `nominal`). It returns the limits of both parts and the clearance range, and says whether the fit is clearance, transition or interference.

Common choices on a hole-basis system:

| Fit | Use |
|---|---|
| H11/c11 | Loose running, wide tolerances |
| H9/d9 | Free running |
| H8/f7 | Close running: shafts in plain bearings |
| H7/g6 | Sliding: locating pins, precise guides |
| H7/h6 | Locational clearance: parts assembled by hand, accurate location |
| H7/k6 | Transition: accurate location, light press or tap fit |
| H7/n6 | Tight transition |
| H7/p6 | Locational interference: press fit, can be pressed apart |
| H7/s6 | Medium drive fit: permanent, needs press or thermal assembly |

For printed parts, ISO fits are tighter than the process can hold. Use the clearances in the assemblies skill, and ream or drill if you need a true fit.

## Report

- The requirement.
- The loop as a table: name, ±dir, nominal, tolerance.
- Nominal gap.
- Worst case and RSS ranges.
- Expected reject rate or Cpk.
- The verdict, and the one change you recommend.
- The assumptions: distributions, that ±tol = 3σ, the standard editions used (ISO 286-1:2010, ISO 2768-1).

Sources:

- ISO 286-1:2010 and ISO 286-2:2010 (IT grades and fundamental deviations).
- ISO 2768-1 (general tolerances).
- Fortini, *Dimensioning for Interchangeable Manufacture* (Industrial Press, 1967).
- Drake (ed.), *Dimensioning and Tolerancing Handbook* (McGraw-Hill, 1999), chapters on statistical tolerancing.
- Budynas & Nisbett, *Shigley's Mechanical Engineering Design*, 11th ed., ch. 7 (limits and fits).
- Creveling, *Tolerance Design* (Addison-Wesley, 1997).
- Bender, "Benderizing tolerances" (*Product Engineering*, 1962).

The ISO 286 values are checked in the tests against the verified table in the fits-and-fasteners skill.
