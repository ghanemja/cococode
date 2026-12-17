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

/** Common deep groove ball bearings: designation, bore, outer diameter, width (ISO 15 boundary dimensions). */
export const BEARINGS: [string, number, number, number][] = [
  ['MR63', 3, 6, 2.5],
  ['693', 3, 8, 4],
  ['623', 3, 10, 4],
  ['604', 4, 12, 4],
  ['624', 4, 13, 5],
  ['634', 4, 16, 5],
  ['MR85', 5, 8, 2.5],
  ['MR105', 5, 10, 4],
  ['625', 5, 16, 5],
  ['635', 5, 19, 6],
  ['696', 6, 15, 5],
  ['626', 6, 19, 6],
  ['697', 7, 17, 5],
  ['627', 7, 22, 7],
  ['MR128', 8, 12, 3.5],
  ['688', 8, 16, 5],
  ['698', 8, 19, 6],
  ['608', 8, 22, 7],
  ['699', 9, 20, 6],
  ['629', 9, 26, 8],
  ['6800', 10, 19, 5],
  ['6900', 10, 22, 6],
  ['6000', 10, 26, 8],
  ['6200', 10, 30, 9],
  ['6300', 10, 35, 11],
  ['6801', 12, 21, 5],
  ['6901', 12, 24, 6],
  ['6001', 12, 28, 8],
  ['6201', 12, 32, 10],
  ['6301', 12, 37, 12],
  ['6802', 15, 24, 5],
  ['6902', 15, 28, 7],
  ['6002', 15, 32, 9],
  ['6202', 15, 35, 11],
  ['6302', 15, 42, 13],
  ['6803', 17, 26, 5],
  ['6903', 17, 30, 7],
  ['6003', 17, 35, 10],
  ['6203', 17, 40, 12],
  ['6303', 17, 47, 14],
  ['6804', 20, 32, 7],
  ['6904', 20, 37, 9],
  ['6004', 20, 42, 12],
  ['6204', 20, 47, 14],
  ['6304', 20, 52, 15],
  ['6005', 25, 47, 12],
  ['6205', 25, 52, 15],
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
  // Name the commonest bearings first: a ⌀22 seat is a 608 before it is a 627.
  const common = ['608', '625', '688', '623', '6000', '6001', '6200', '6201', '6202', '6203', '6204', '6205', '6800', '6801', '6900'];
  const rank = (n: string) => (common.includes(n) ? common.indexOf(n) : 99);
  const seats = BEARINGS.filter((b) => near(b[2])).sort((a, b) => rank(a[0]) - rank(b[0])).map((b) => b[0]);
  const shafts = BEARINGS.filter((b) => near(b[1])).sort((a, b) => rank(a[0]) - rank(b[0])).map((b) => b[0]);
  if (seats.length) hits.push(`a ${seats.slice(0, 3).join('/')} bearing seat (OD ${BEARINGS.find((b) => b[0] === seats[0])![2]})`);
  if (shafts.length) hits.push(`a ${shafts.slice(0, 3).join('/')} bearing shaft (bore ${BEARINGS.find((b) => b[0] === shafts[0])![1]})`);
  const half = Math.round(d * 2) / 2;
  const nominal = Math.abs(d - half) <= Math.min(tolerance, 0.05) ? `nominal ⌀${half}` : undefined;
  if (!hits.length) return nominal ? `likely ${nominal}` : undefined;
  return `matches ${[...(nominal ? [nominal] : []), ...hits].slice(0, 3).join(' or ')}`;
}
