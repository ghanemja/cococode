/**
 * A small software renderer for CAD previews: no GPU, no display, no dependencies, and the same
 * picture every time. Draws shaded views of meshes with outlines into a PNG.
 */
import * as zlib from 'node:zlib';
import type { Vec3 } from './kernel.ts';
import { bboxOf, mergeMeshes, type Mesh } from './mesh.ts';

export type ViewName = 'iso' | 'front' | 'top' | 'right' | 'back' | 'left' | 'bottom' | 'iso-back';

interface Camera {
  /** Screen right, screen up and the direction the camera looks along (into the screen). */
  right: Vec3;
  up: Vec3;
  forward: Vec3;
  label: string;
}

function norm(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/** Cameras for the standard views, z up. */
export function camera(view: ViewName): Camera {
  const fromDir = (eye: Vec3, label: string): Camera => {
    const forward = norm([-eye[0], -eye[1], -eye[2]]);
    const worldUp: Vec3 = Math.abs(forward[2]) > 0.99 ? [0, 1, 0] : [0, 0, 1];
    const right = norm(cross(forward, worldUp));
    const up = cross(right, forward);
    return { right, up, forward, label };
  };
  switch (view) {
    case 'front':
      return fromDir([0, -1, 0], 'FRONT');
    case 'back':
      return fromDir([0, 1, 0], 'BACK');
    case 'right':
      return fromDir([1, 0, 0], 'RIGHT');
    case 'left':
      return fromDir([-1, 0, 0], 'LEFT');
    case 'top': {
      return { right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1], label: 'TOP' };
    }
    case 'bottom':
      return { right: [1, 0, 0], up: [0, -1, 0], forward: [0, 0, 1], label: 'BOTTOM' };
    case 'iso-back':
      return fromDir([-1, 1, 1], 'ISO BACK');
    default:
      return fromDir([1, -1, 1], 'ISO');
  }
}

const PALETTE: Vec3[] = [
  [0.55, 0.68, 0.85],
  [0.92, 0.66, 0.38],
  [0.6, 0.8, 0.55],
  [0.85, 0.55, 0.6],
  [0.72, 0.62, 0.88],
  [0.85, 0.8, 0.45],
];

interface Tile {
  width: number;
  height: number;
  rgb: Uint8Array;
}

interface RenderOptions {
  size?: number;
  /** World units per pixel; computed to fit when unset. */
  scale?: number;
  /** Centre of the view in world space; the bbox centre when unset. */
  centre?: Vec3;
}

/** Render meshes (one colour each) from one view. */
export function renderView(meshes: Mesh[], view: ViewName, opts: RenderOptions = {}): Tile {
  const size = opts.size ?? 480;
  const cam = camera(view);
  const all = mergeMeshes(meshes);
  const [lo, hi] = bboxOf(all);
  const centre = opts.centre ?? [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  let scale = opts.scale;
  if (!scale) {
    // Fit the projected bounding box with a margin.
    let w = 0;
    let h = 0;
    for (const x of [lo[0], hi[0]])
      for (const y of [lo[1], hi[1]])
        for (const z of [lo[2], hi[2]]) {
          const p: Vec3 = [x - centre[0], y - centre[1], z - centre[2]];
          w = Math.max(w, Math.abs(dot(p, cam.right)));
          h = Math.max(h, Math.abs(dot(p, cam.up)));
        }
    scale = (Math.max(w, h, 1e-6) * 2) / (size * 0.8);
  }
  const W = size;
  const H = size;
  const depth = new Float64Array(W * H).fill(Infinity);
  const color = new Float32Array(W * H * 3);
  const normalBuf = new Float32Array(W * H * 3);
  const idBuf = new Int32Array(W * H).fill(-1);
  const light = norm([cam.right[0] * 0.4 + cam.up[0] * 0.6 - cam.forward[0], cam.right[1] * 0.4 + cam.up[1] * 0.6 - cam.forward[1], cam.right[2] * 0.4 + cam.up[2] * 0.6 - cam.forward[2]]);

  meshes.forEach((mesh, body) => {
    const base = PALETTE[body % PALETTE.length]!;
    const t = mesh.tris;
    for (let i = 0; i < mesh.count; i++) {
      const o = i * 9;
      const sx: number[] = [];
      const sy: number[] = [];
      const sz: number[] = [];
      for (let k = 0; k < 3; k++) {
        const p: Vec3 = [t[o + k * 3]! - centre[0], t[o + k * 3 + 1]! - centre[1], t[o + k * 3 + 2]! - centre[2]];
        sx.push(W / 2 + dot(p, cam.right) / scale!);
        sy.push(H / 2 - dot(p, cam.up) / scale!);
        sz.push(dot(p, cam.forward));
      }
      const n = norm(cross([t[o + 3]! - t[o]!, t[o + 4]! - t[o + 1]!, t[o + 5]! - t[o + 2]!], [t[o + 6]! - t[o]!, t[o + 7]! - t[o + 1]!, t[o + 8]! - t[o + 2]!]));
      // Light both sides so a mesh with flipped faces still reads.
      const facing = dot(n, cam.forward) > 0 ? -1 : 1;
      const nn: Vec3 = [n[0] * facing, n[1] * facing, n[2] * facing];
      const shade = 0.35 + 0.65 * Math.max(0, dot(nn, light));
      const minX = Math.max(0, Math.floor(Math.min(...sx)));
      const maxX = Math.min(W - 1, Math.ceil(Math.max(...sx)));
      const minY = Math.max(0, Math.floor(Math.min(...sy)));
      const maxY = Math.min(H - 1, Math.ceil(Math.max(...sy)));
      const area = (sx[1]! - sx[0]!) * (sy[2]! - sy[0]!) - (sx[2]! - sx[0]!) * (sy[1]! - sy[0]!);
      if (Math.abs(area) < 1e-12) continue;
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const px = x + 0.5;
          const py = y + 0.5;
          const w0 = ((sx[1]! - px) * (sy[2]! - py) - (sx[2]! - px) * (sy[1]! - py)) / area;
          const w1 = ((sx[2]! - px) * (sy[0]! - py) - (sx[0]! - px) * (sy[2]! - py)) / area;
          const w2 = 1 - w0 - w1;
          if (w0 < -1e-9 || w1 < -1e-9 || w2 < -1e-9) continue;
          const z = w0 * sz[0]! + w1 * sz[1]! + w2 * sz[2]!;
          const idx = y * W + x;
          if (z >= depth[idx]!) continue;
          depth[idx] = z;
          idBuf[idx] = body;
          color[idx * 3] = base[0] * shade;
          color[idx * 3 + 1] = base[1] * shade;
          color[idx * 3 + 2] = base[2] * shade;
          normalBuf[idx * 3] = nn[0];
          normalBuf[idx * 3 + 1] = nn[1];
          normalBuf[idx * 3 + 2] = nn[2];
        }
      }
    }
  });

  // Outlines: silhouettes (depth jumps, background) and creases (normal changes).
  const rgb = new Uint8Array(W * H * 3);
  const depthJump = scale * 3;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      if (idBuf[idx] === -1) {
        rgb[idx * 3] = 246;
        rgb[idx * 3 + 1] = 246;
        rgb[idx * 3 + 2] = 244;
        continue;
      }
      let edge = false;
      for (const [dx, dy] of [
        [1, 0],
        [0, 1],
        [-1, 0],
        [0, -1],
      ] as const) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx;
        if (idBuf[j] === -1 || idBuf[j] !== idBuf[idx]) {
          edge = true;
          break;
        }
        if (Math.abs(depth[j]! - depth[idx]!) > depthJump && depth[j]! > depth[idx]!) {
          edge = true;
          break;
        }
        const d = normalBuf[idx * 3]! * normalBuf[j * 3]! + normalBuf[idx * 3 + 1]! * normalBuf[j * 3 + 1]! + normalBuf[idx * 3 + 2]! * normalBuf[j * 3 + 2]!;
        if (d < 0.85 && j > idx) {
          edge = true;
          break;
        }
      }
      const f = edge ? 0.25 : 1;
      rgb[idx * 3] = Math.min(255, Math.round(color[idx * 3]! * 255 * f));
      rgb[idx * 3 + 1] = Math.min(255, Math.round(color[idx * 3 + 1]! * 255 * f));
      rgb[idx * 3 + 2] = Math.min(255, Math.round(color[idx * 3 + 2]! * 255 * f));
    }
  }
  const tile = { width: W, height: H, rgb };
  drawText(tile, cam.label, 8, 8, [60, 60, 60]);
  drawAxes(tile, cam);
  return tile;
}

/** A small x/y/z triad in the bottom-left corner. */
function drawAxes(tile: Tile, cam: Camera): void {
  const ox = 34;
  const oy = tile.height - 34;
  const axes: [Vec3, [number, number, number], string][] = [
    [[1, 0, 0], [200, 50, 50], 'X'],
    [[0, 1, 0], [50, 150, 50], 'Y'],
    [[0, 0, 1], [50, 80, 200], 'Z'],
  ];
  for (const [axis, col, name] of axes) {
    const dx = dot(axis, cam.right);
    const dy = -dot(axis, cam.up);
    if (Math.hypot(dx, dy) < 0.15) continue; // pointing at the viewer
    const ex = ox + dx * 22;
    const ey = oy + dy * 22;
    drawLine(tile, ox, oy, ex, ey, col);
    drawText(tile, name, Math.round(ex + dx * 6 - 2), Math.round(ey + dy * 6 - 3), col);
  }
}

function setPixel(tile: Tile, x: number, y: number, col: [number, number, number]): void {
  if (x < 0 || y < 0 || x >= tile.width || y >= tile.height) return;
  const i = (y * tile.width + x) * 3;
  tile.rgb[i] = col[0];
  tile.rgb[i + 1] = col[1];
  tile.rgb[i + 2] = col[2];
}

function drawLine(tile: Tile, x0: number, y0: number, x1: number, y1: number, col: [number, number, number]): void {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  for (let s = 0; s <= steps; s++) {
    const x = Math.round(x0 + ((x1 - x0) * s) / steps);
    const y = Math.round(y0 + ((y1 - y0) * s) / steps);
    setPixel(tile, x, y, col);
    setPixel(tile, x + 1, y, col);
  }
}

// 5x7 glyphs, one row per entry, high bit on the left.
const FONT: Record<string, number[]> = {
  A: [14, 17, 17, 31, 17, 17, 17], B: [30, 17, 17, 30, 17, 17, 30], C: [14, 17, 16, 16, 16, 17, 14], D: [30, 17, 17, 17, 17, 17, 30],
  E: [31, 16, 16, 30, 16, 16, 31], F: [31, 16, 16, 30, 16, 16, 16], G: [14, 17, 16, 23, 17, 17, 15], H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14], J: [7, 2, 2, 2, 2, 18, 12], K: [17, 18, 20, 24, 20, 18, 17], L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17], N: [17, 17, 25, 21, 19, 17, 17], O: [14, 17, 17, 17, 17, 17, 14], P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13], R: [30, 17, 17, 30, 20, 18, 17], S: [15, 16, 16, 14, 1, 1, 30], T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14], V: [17, 17, 17, 17, 17, 10, 4], W: [17, 17, 17, 21, 21, 21, 10], X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4], Z: [31, 1, 2, 4, 8, 16, 31],
  '0': [14, 17, 19, 21, 25, 17, 14], '1': [4, 12, 4, 4, 4, 4, 14], '2': [14, 17, 1, 2, 4, 8, 31], '3': [31, 2, 4, 2, 1, 17, 14],
  '4': [2, 6, 10, 18, 31, 2, 2], '5': [31, 16, 30, 1, 1, 17, 14], '6': [6, 8, 16, 30, 17, 17, 14], '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14], '9': [14, 17, 17, 15, 1, 2, 12],
  '.': [0, 0, 0, 0, 0, 12, 12], '-': [0, 0, 0, 31, 0, 0, 0], ':': [0, 12, 12, 0, 12, 12, 0], '/': [1, 1, 2, 4, 8, 16, 16],
  '(': [2, 4, 8, 8, 8, 4, 2], ')': [8, 4, 2, 2, 2, 4, 8], ' ': [0, 0, 0, 0, 0, 0, 0],
};

export function drawText(tile: Tile, text: string, x: number, y: number, col: [number, number, number]): void {
  let cx = x;
  for (const ch of text.toUpperCase()) {
    const glyph = FONT[ch] ?? FONT[' ']!;
    for (let row = 0; row < 7; row++) {
      for (let bit = 0; bit < 5; bit++) {
        if (glyph[row]! & (16 >> bit)) setPixel(tile, cx + bit, y + row, col);
      }
    }
    cx += 6;
  }
}

/** Lay tiles out in a grid and add a caption strip at the bottom. */
export function composeGrid(tiles: Tile[], columns: number, caption?: string): Tile {
  const tw = tiles[0]!.width;
  const th = tiles[0]!.height;
  const rows = Math.ceil(tiles.length / columns);
  const captionH = caption ? 20 : 0;
  const width = tw * columns + (columns - 1);
  const height = th * rows + (rows - 1) + captionH;
  const rgb = new Uint8Array(width * height * 3).fill(200);
  tiles.forEach((tile, i) => {
    const ox = (i % columns) * (tw + 1);
    const oy = Math.floor(i / columns) * (th + 1);
    for (let y = 0; y < th; y++) rgb.set(tile.rgb.subarray(y * tw * 3, (y + 1) * tw * 3), ((oy + y) * width + ox) * 3);
  });
  const out = { width, height, rgb };
  if (caption) {
    const y0 = height - captionH;
    out.rgb.fill(255, y0 * width * 3);
    drawText(out, caption.slice(0, Math.floor((width - 16) / 6)), 8, y0 + 7, [40, 40, 40]);
  }
  return out;
}

/** Encode RGB pixels as a PNG. */
export function encodePng(tile: Tile): Buffer {
  const { width, height, rgb } = tile;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * width * 3, width * 3).copy(raw, y * (width * 3 + 1) + 1);
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * The standard preview: isometric, front, top and right views in a 2x2 grid. The three orthographic
 * views share one scale so their sizes can be compared; the caption gives the overall size.
 */
export function renderPreview(meshes: Mesh[], opts: { views?: ViewName[]; size?: number; caption?: string } = {}): Buffer {
  const views = opts.views?.length ? opts.views : (['iso', 'front', 'top', 'right'] as ViewName[]);
  const size = opts.size ?? 480;
  const all = mergeMeshes(meshes);
  const [lo, hi] = bboxOf(all);
  const span = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-6);
  const orthoScale = span / (size * 0.8);
  const tiles = views.map((v) => renderView(meshes, v, { size, scale: v.startsWith('iso') ? undefined : orthoScale }));
  const columns = tiles.length === 1 ? 1 : tiles.length <= 4 ? 2 : 3;
  return encodePng(composeGrid(tiles, columns, opts.caption));
}
