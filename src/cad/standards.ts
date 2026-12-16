/**
 * Standard sizes a measured hole is likely to be: the agent rebuilds design intent ("an M3
 * clearance hole"), not the measurement ("⌀3.43"). Values: ISO 273 clearance holes, ISO 261/724
 * coarse threads with common tap drills, ISO 4762 socket head cap screws, ISO 4032 hex nuts,
 * ISO 15 deep groove ball bearings.
 */

export interface MetricSize {
  /** Nominal diameter, e.g. 3 for M3. */
  d: number;
  pitch: number;
  tapDrill: number;
  /** ISO 273 clearance hole: fine, medium, coarse. */
  clearance: [number, number, number];
  /** ISO 4762 socket head: head diameter, head height. */
  socketHead: [number, number];
  /** ISO 4032 hex nut: width across flats, thickness. */
  nut: [number, number];
}

export const METRIC: MetricSize[] = [
  { d: 2, pitch: 0.4, tapDrill: 1.6, clearance: [2.2, 2.4, 2.6], socketHead: [3.8, 2], nut: [4, 1.6] },
  { d: 2.5, pitch: 0.45, tapDrill: 2.05, clearance: [2.7, 2.9, 3.1], socketHead: [4.5, 2.5], nut: [5, 2] },
  { d: 3, pitch: 0.5, tapDrill: 2.5, clearance: [3.2, 3.4, 3.6], socketHead: [5.5, 3], nut: [5.5, 2.4] },
  { d: 4, pitch: 0.7, tapDrill: 3.3, clearance: [4.3, 4.5, 4.8], socketHead: [7, 4], nut: [7, 3.2] },
  { d: 5, pitch: 0.8, tapDrill: 4.2, clearance: [5.3, 5.5, 5.8], socketHead: [8.5, 5], nut: [8, 4.7] },
  { d: 6, pitch: 1, tapDrill: 5, clearance: [6.4, 6.6, 7], socketHead: [10, 6], nut: [10, 5.2] },
  { d: 8, pitch: 1.25, tapDrill: 6.8, clearance: [8.4, 9, 10], socketHead: [13, 8], nut: [13, 6.8] },
  { d: 10, pitch: 1.5, tapDrill: 8.5, clearance: [10.5, 11, 12], socketHead: [16, 10], nut: [16, 8.4] },
  { d: 12, pitch: 1.75, tapDrill: 10.2, clearance: [13, 13.5, 14.5], socketHead: [18, 12], nut: [18, 10.8] },
];

/** Deep groove ball bearings: name, bore, outside diameter, width. */
export const BEARINGS: [string, number, number, number][] = [
  ['623', 3, 10, 4],
  ['625', 5, 16, 5],
  ['688', 8, 16, 5],
  ['608', 8, 22, 7],
  ['6000', 10, 26, 8],
  ['6200', 10, 30, 9],
  ['6001', 12, 28, 8],
  ['6201', 12, 32, 10],
];

/** What a measured hole of diameter d (mm) most likely is, or undefined. */
export function holeStandard(d: number, tolerance = 0.08): string | undefined {
  const near = (x: number) => Math.abs(d - x) <= tolerance;
  const hits: string[] = [];
  for (const m of METRIC) {
    const label = `M${m.d}`;
    if (near(m.tapDrill)) hits.push(`${label} tap drill (${m.tapDrill})`);
    const fits = ['fine', 'medium', 'coarse'] as const;
    m.clearance.forEach((c, i) => {
      if (near(c)) hits.push(`${label} clearance, ISO 273 ${fits[i]} (${c})`);
    });
  }
  for (const [name, bore, od] of BEARINGS) {
    if (near(od)) hits.push(`${name} bearing seat (OD ${od})`);
    if (near(bore)) hits.push(`${name} bearing shaft (bore ${bore})`);
  }
  const half = Math.round(d * 2) / 2;
  const nominal = Math.abs(d - half) <= Math.min(tolerance, 0.05) ? `nominal ⌀${half}` : undefined;
  if (!hits.length) return nominal ? `likely ${nominal}` : undefined;
  return `matches ${[...(nominal ? [nominal] : []), ...hits].slice(0, 3).join(' or ')}`;
}
