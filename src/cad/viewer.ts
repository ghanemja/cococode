/**
 * The live viewer: a page in the browser that shows the part in 3D as the agent builds it, with a
 * slider for each of the script's numbers (params.ts). Moving one rebuilds the part in place, through
 * the kernel's background process, so it takes milliseconds for most parts, and the spec checks run
 * again on every build.
 *
 * It listens on 127.0.0.1 only. Every request needs the random token in the URL and a Host header
 * naming that address, so neither other machines nor other web pages can use it. It rebuilds only the
 * exact script content that the agent's approved CadRun built (CadState.rebuild).
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { meshProperties } from './mesh.ts';
import { applyParams, extractParams, languageOf, type Param } from './params.ts';
import { parseSpec, runChecks, type CheckResult } from './spec.ts';
import { hashFile, type CadState, type LastBuild } from './tools.ts';
import type { CadSettings } from './kernel.ts';
import { findSlicers, openInSlicer, writeBuild3mf } from './slicer.ts';

export interface ViewerState {
  seq: number;
  script: string;
  kernel: string;
  version?: string;
  by?: 'agent' | 'viewer';
  elapsedMs: number;
  bodies: { index: number; name: string; size: number[]; volume?: number; area?: number; faces?: number; watertight: boolean; formats: string[] }[];
  params: (Param & { current: number })[];
  checks: CheckResult[] | null;
  spec: string | null;
  editable: boolean;
  warnings: string[];
  /** Name of the slicer "Send to slicer" opens, if one is installed. */
  slicer: string | null;
}

function b64(a: Float32Array): string {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');
}

export class LiveViewer {
  private state: CadState;
  private readonly root: string;
  private readonly token = randomBytes(16).toString('hex');
  private server: http.Server | undefined;
  private port = 0;
  private seq = 0;
  private readonly clients = new Set<http.ServerResponse>();
  private unsubscribe: (() => void) | undefined;
  private heartbeat: NodeJS.Timeout | undefined;

  private readonly cadSettings: () => CadSettings | undefined;

  constructor(state: CadState, root: string, cadSettings: () => CadSettings | undefined = () => undefined) {
    this.state = state;
    this.root = root;
    this.cadSettings = cadSettings;
  }

  private slicerCache?: { key: string; name: string | null };

  private slicerName(): string | null {
    const key = JSON.stringify(this.cadSettings()?.slicer ?? null);
    if (this.slicerCache?.key !== key) this.slicerCache = { key, name: findSlicers(this.cadSettings())[0]?.name ?? null };
    return this.slicerCache.name;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/?t=${this.token}`;
  }

  get running(): boolean {
    return Boolean(this.server?.listening);
  }

  async start(port = 0): Promise<string> {
    if (this.running) return this.url;
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err: Error) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(err.message);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    server.unref();
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    this.unsubscribe = this.follow(this.state);
    this.heartbeat = setInterval(() => {
      for (const c of this.clients) c.write(': ping\n\n');
    }, 20_000).unref();
    return this.url;
  }

  /** Follow another CadState (the kernels were reloaded). */
  retarget(state: CadState): void {
    this.unsubscribe?.();
    this.state = state;
    this.unsubscribe = this.follow(state);
  }

  /** Listen to builds and overlays of a CadState; returns the function that stops listening. */
  private follow(state: CadState): () => void {
    const offBuild = state.onBuild(() => this.broadcast());
    const offOverlay = state.onOverlay(() => {
      for (const c of this.clients) c.write(`event: overlay\ndata: ${this.seq}\n\n`);
    });
    return () => {
      offBuild();
      offOverlay();
    };
  }

  /** The overlay as JSON: values base64-encoded Float32 per body, aligned with the STL files the page loads. */
  overlayJson(): object | null {
    const o = this.state.overlay;
    const last = this.state.last;
    if (!o || !last || o.forBuild !== last.meshes) return null;
    return {
      label: o.label,
      unit: o.unit,
      min: o.min,
      max: o.max,
      scale: o.scale,
      limit: o.limit ?? null,
      note: o.note ?? null,
      xray: o.xray ?? false,
      bodies: last.meshes.map((m, i) => {
        const v = o.values[i];
        const g = o.geometry?.[i];
        if (!v) return null;
        if (g) return g.length === v.length * 3 ? { values: b64(v), geometry: b64(g) } : null;
        return v.length === m.count * 3 ? { values: b64(v) } : null;
      }),
    };
  }

  close(): void {
    this.unsubscribe?.();
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const c of this.clients) c.end();
    this.clients.clear();
    this.server?.close();
    this.server = undefined;
  }

  private broadcast(): void {
    this.seq++;
    for (const c of this.clients) c.write(`event: build\ndata: ${this.seq}\n\n`);
  }

  private rel(file: string): string {
    const r = path.relative(this.root, file);
    return r.startsWith('..') ? file : r;
  }

  /** What the page shows: the last build, its parameters and the spec checks. */
  snapshot(): ViewerState | null {
    const last = this.state.last;
    if (!last) return null;
    const withStl = last.report.bodies.filter((b) => b.files.stl && fs.existsSync(b.files.stl));
    const bodies = last.report.bodies.map((b, index) => {
      const mesh = last.meshes[withStl.indexOf(b)];
      const props = mesh ? meshProperties(mesh) : undefined;
      return { index, name: b.name, size: props?.size ?? [0, 0, 0], volume: b.volume ?? props?.volume, area: b.area ?? props?.area, faces: b.faces, watertight: props?.watertight ?? false, formats: Object.keys(b.files) };
    });
    let params: (Param & { current: number })[] = [];
    try {
      const text = fs.readFileSync(last.script, 'utf8');
      params = extractParams(text, languageOf(last.script)).map((p) => {
        const v = last.params?.[p.name];
        const current = typeof v === 'number' ? v : p.value;
        return { ...p, current, min: Math.min(p.min, current), max: Math.max(p.max, current) };
      });
    } catch {
      // the script was moved or deleted
    }
    let checks: CheckResult[] | null = null;
    if (this.state.spec) {
      try {
        checks = runChecks(parseSpec(fs.readFileSync(this.state.spec, 'utf8')), { bodies: last.report.bodies, meshes: last.meshes, caps: last.kernel.caps, kernel: last.kernel.label });
      } catch (err) {
        checks = [{ name: 'spec', status: 'fail', detail: (err as Error).message }];
      }
    }
    return {
      seq: this.seq,
      script: this.rel(last.script),
      kernel: last.kernel.label,
      version: last.report.version,
      by: last.by,
      elapsedMs: last.report.elapsedMs,
      bodies,
      params,
      checks,
      spec: this.state.spec ? this.rel(this.state.spec) : null,
      editable: this.state.unchanged(),
      warnings: last.report.warnings,
      slicer: this.slicerName(),
    };
  }

  private allowed(req: http.IncomingMessage, url: URL): boolean {
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return false;
    const origin = req.headers.origin;
    if (origin && origin !== `http://127.0.0.1:${this.port}` && origin !== `http://localhost:${this.port}`) return false;
    return url.searchParams.get('t') === this.token;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
    if (!this.allowed(req, url)) {
      res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden');
      return;
    }
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
    };
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'" }).end(PAGE);
      return;
    }
    if (route === 'GET /api/state') return json(200, this.snapshot());
    if (route === 'GET /api/overlay') return json(200, this.overlayJson());
    if (route === 'GET /api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`event: hello\ndata: ${this.seq}\n\n`);
      this.clients.add(res);
      req.on('close', () => this.clients.delete(res));
      return;
    }
    const file = /^GET \/api\/file\/(\d+)\/(\w+)$/.exec(route);
    if (file) {
      const last = this.state.last;
      const body = last?.report.bodies[Number(file[1])];
      const target = body?.files[file[2]!];
      // Only files this build wrote, inside its output folder.
      if (!last || !target || path.relative(last.outDir, target).startsWith('..') || !fs.existsSync(target)) {
        res.writeHead(404).end();
        return;
      }
      const download = url.searchParams.get('download') === '1';
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
        ...(download ? { 'content-disposition': `attachment; filename="${path.basename(target).replace(/"/g, '')}"` } : {}),
      });
      fs.createReadStream(target).pipe(res);
      return;
    }
    if (route === 'POST /api/slice') {
      const last = this.state.last;
      if (!last) return json(409, { error: 'Nothing has been built yet.' });
      const slicer = findSlicers(this.cadSettings())[0];
      const file = writeBuild3mf(last);
      if (!slicer) return json(404, { error: `No slicer found. Wrote ${this.rel(file)}; set cad.slicer in settings to open it automatically.` });
      const r = await openInSlicer(slicer, file);
      return json(r.ok ? 200 : 500, r.ok ? { opened: this.rel(file), slicer: slicer.name } : { error: `Could not start ${slicer.name}: ${r.error}` });
    }
    if (req.method === 'POST' && (url.pathname === '/api/rebuild' || url.pathname === '/api/save')) {
      const values = await readValues(req);
      if (!values) return json(400, { error: 'Expected {"values": {"name": number}}.' });
      if (url.pathname === '/api/rebuild') {
        const result = await this.state.rebuild(values);
        return json('error' in result ? 409 : 200, 'error' in result ? result : this.snapshot());
      }
      return json(...this.save(values));
    }
    res.writeHead(404).end();
  }

  /** Write the slider values into the script, so the file stays the source of truth. */
  private save(values: Record<string, number>): [number, unknown] {
    const last: LastBuild | undefined = this.state.last;
    if (!last) return [409, { error: 'Nothing has been built yet.' }];
    if (!this.state.unchanged()) return [409, { error: 'The script changed since it was built; not overwriting it.' }];
    const text = fs.readFileSync(last.script, 'utf8');
    const next = applyParams(text, values, languageOf(last.script));
    if (next !== text) fs.writeFileSync(last.script, next);
    // Only numbers at the top level changed, which is what the last build already ran with.
    last.hash = hashFile(last.script);
    return [200, { saved: this.rel(last.script) }];
  }
}

async function readValues(req: http.IncomingMessage): Promise<Record<string, number> | undefined> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 100_000) return undefined;
  }
  try {
    const data = JSON.parse(body) as { values?: unknown };
    if (!data.values || typeof data.values !== 'object') return undefined;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(data.values)) {
      if (!/^[A-Za-z_]\w*$/.test(k) || typeof v !== 'number' || !Number.isFinite(v)) return undefined;
      out[k] = v;
    }
    return out;
  } catch {
    return undefined;
  }
}

// ----------------------------------------------------------------------------- the page

const PAGE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>opencad · live view</title>
<style>
  :root { color-scheme: dark; --bg:#0f1115; --panel:#161a21; --line:#262c36; --text:#e6e9ef; --dim:#8b93a3; --accent:#5aa9ff; --ok:#3ecf8e; --bad:#ff6b6b; --warn:#f5b94a; }
  * { box-sizing: border-box; }
  [hidden] { display:none !important; }
  html, body { margin:0; height:100%; background:var(--bg); color:var(--text); font:13px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  #app { display:flex; height:100%; }
  #stage { flex:1; position:relative; min-width:0; }
  #stage { background: radial-gradient(ellipse 80% 70% at 50% 38%, #2a313d 0%, #171b22 55%, #0d0f13 100%); }
  canvas { width:100%; height:100%; display:block; cursor:grab; }
  canvas:active { cursor:grabbing; }
  #hud { position:absolute; left:16px; top:14px; pointer-events:none; }
  #hud .title { font-size:15px; font-weight:600; }
  #hud .sub { color:var(--dim); }
  #status { position:absolute; left:16px; bottom:14px; padding:5px 10px; border-radius:999px; background:var(--panel); border:1px solid var(--line); color:var(--dim); }
  #status.busy { color:var(--warn); } #status.err { color:var(--bad); }
  #tools { position:absolute; right:14px; top:12px; display:flex; gap:6px; }
  aside { width:330px; background:var(--panel); border-left:1px solid var(--line); overflow:auto; padding:14px 16px 24px; }
  h2 { font-size:11px; letter-spacing:.08em; text-transform:uppercase; color:var(--dim); margin:18px 0 8px; font-weight:600; }
  aside > h2:first-of-type { margin-top:0; }
  .kv { display:grid; grid-template-columns: 1fr auto; gap:3px 10px; }
  .kv span:nth-child(odd) { color:var(--dim); }
  .check { display:flex; gap:8px; padding:3px 0; }
  .check .s { width:14px; flex:none; text-align:center; }
  .pass .s { color:var(--ok); } .fail .s { color:var(--bad); } .skip .s { color:var(--dim); }
  .check .d { color:var(--dim); font-size:12px; }
  .param { margin:10px 0; }
  .param .top { display:flex; justify-content:space-between; align-items:center; }
  .param input[type=number] { width:78px; background:var(--bg); color:var(--text); border:1px solid var(--line); border-radius:6px; padding:2px 6px; text-align:right; }
  .param input[type=range] { width:100%; accent-color:var(--accent); }
  .param .note { color:var(--dim); font-size:12px; }
  button, a.btn { background:#222834; color:var(--text); border:1px solid var(--line); border-radius:7px; padding:6px 10px; font:inherit; cursor:pointer; text-decoration:none; display:inline-block; }
  button:hover, a.btn:hover { border-color:var(--accent); }
  button:disabled { opacity:.45; cursor:default; }
  .row { display:flex; flex-wrap:wrap; gap:6px; }
  .muted { color:var(--dim); }
  .banner { padding:8px 10px; border-radius:8px; background:#2a2015; color:var(--warn); border:1px solid #4a3a1c; margin-bottom:10px; }
  #ovBar { height:12px; border-radius:6px; position:relative; margin:6px 0 2px; }
  #ovBar .lim { position:absolute; top:-3px; bottom:-3px; width:2px; background:#fff; }
  .ovscale { display:flex; justify-content:space-between; font-size:12px; color:var(--dim); }
  #empty { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; color:var(--dim); font-size:15px; }
</style>
</head>
<body>
<div id="app">
  <div id="stage">
    <canvas id="c"></canvas>
    <div id="empty">Waiting for the first build…</div>
    <div id="hud"><div class="title" id="title"></div><div class="sub" id="sub"></div></div>
    <div id="tools"><button id="fit" title="Frame the part">Fit</button><button id="edges" title="Show edges">Edges</button></div>
    <div id="status">connecting…</div>
  </div>
  <aside>
    <div id="banner"></div>
    <div id="overlayBox" hidden><h2 id="ovTitle"></h2><div id="ovBar"></div><div id="ovScale" class="ovscale"></div><div id="ovNote" class="muted"></div>
      <label class="muted"><input type="checkbox" id="ovOn" checked> Show colours</label></div>
    <h2>Part</h2><div class="kv" id="props"></div>
    <div id="checksBox" hidden><h2>Checks <span class="muted" id="specName"></span></h2><div id="checks"></div></div>
    <h2>Parameters</h2><div id="params" class="muted">None found. Top-level numbers in the script (w = 60) become sliders.</div>
    <div class="row" style="margin-top:10px"><button id="save" disabled>Save to script</button><button id="reset" disabled>Reset</button></div>
    <h2>Print</h2><div class="row"><button id="slice" title="Open the part as 3MF in your slicer">Send to slicer</button></div>
    <h2>Download</h2><div class="row" id="downloads"></div>
  </aside>
</div>
<script>
"use strict";
var T = new URLSearchParams(location.search).get("t");
function api(p) { return p + (p.indexOf("?") < 0 ? "?" : "&") + "t=" + T; }
var $ = function (id) { return document.getElementById(id); };

// ---------------------------------------------------------------- math (column-major 4x4)
function persp(fovy, aspect, near, far) { var f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
  return [f/aspect,0,0,0, 0,f,0,0, 0,0,(far+near)*nf,-1, 0,0,2*far*near*nf,0]; }
function lookAt(e, t, u) {
  var z = norm(sub(e, t)), x = norm(cross(u, z)), y = cross(z, x);
  return [x[0],y[0],z[0],0, x[1],y[1],z[1],0, x[2],y[2],z[2],0, -dot(x,e),-dot(y,e),-dot(z,e),1]; }
function mul(a, b) { var o = new Array(16); for (var i = 0; i < 4; i++) for (var j = 0; j < 4; j++) {
  var s = 0; for (var k = 0; k < 4; k++) s += a[k*4+j] * b[i*4+k]; o[i*4+j] = s; } return o; }
function sub(a,b){return [a[0]-b[0],a[1]-b[1],a[2]-b[2]];} function add(a,b){return [a[0]+b[0],a[1]+b[1],a[2]+b[2]];}
function scale(a,s){return [a[0]*s,a[1]*s,a[2]*s];} function dot(a,b){return a[0]*b[0]+a[1]*b[1]+a[2]*b[2];}
function cross(a,b){return [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];}
function norm(a){var l=Math.hypot(a[0],a[1],a[2])||1;return [a[0]/l,a[1]/l,a[2]/l];}

// ---------------------------------------------------------------- STL
function parseStl(buf) {
  var dv = new DataView(buf), n = buf.byteLength >= 84 ? dv.getUint32(80, true) : 0, pos;
  if (n && 84 + n * 50 === buf.byteLength) {
    pos = new Float32Array(n * 9);
    for (var i = 0; i < n; i++) for (var k = 0; k < 9; k++) pos[i*9+k] = dv.getFloat32(84 + i*50 + 12 + k*4, true);
  } else {
    var text = new TextDecoder().decode(buf), re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g, m, arr = [];
    while ((m = re.exec(text))) arr.push(+m[1], +m[2], +m[3]);
    pos = new Float32Array(arr);
  }
  return pos;
}
function buildMesh(pos) {
  var n = pos.length / 9, nor = new Float32Array(pos.length), lo = [1e30,1e30,1e30], hi = [-1e30,-1e30,-1e30];
  var keyOf = function (i) { return Math.round(pos[i]*1e3) + "," + Math.round(pos[i+1]*1e3) + "," + Math.round(pos[i+2]*1e3); };
  var edges = new Map(), fn = [], fa = [], corners = new Map(), keys = new Array(n * 3);
  for (var t = 0; t < n; t++) {
    var b = t*9, a = [pos[b],pos[b+1],pos[b+2]], c1 = [pos[b+3],pos[b+4],pos[b+5]], c2 = [pos[b+6],pos[b+7],pos[b+8]];
    var cr = cross(sub(c1,a), sub(c2,a)), f = norm(cr); fn.push(f); fa.push(Math.hypot(cr[0], cr[1], cr[2]));
    for (var v = 0; v < 3; v++) { for (var d = 0; d < 3; d++) { lo[d] = Math.min(lo[d], pos[b+v*3+d]); hi[d] = Math.max(hi[d], pos[b+v*3+d]); } }
    var ks = [keyOf(b), keyOf(b+3), keyOf(b+6)];
    for (var q2 = 0; q2 < 3; q2++) { keys[t*3+q2] = ks[q2]; var li = corners.get(ks[q2]); if (li) li.push(t); else corners.set(ks[q2], [t]); }
    for (var e = 0; e < 3; e++) { var p = ks[e], q = ks[(e+1)%3], k = p < q ? p + "|" + q : q + "|" + p;
      var rec = edges.get(k); if (!rec) edges.set(k, { a: b + e*3, b: b + ((e+1)%3)*3, faces: [t] }); else rec.faces.push(t); }
  }
  // Smooth shading: each corner takes the area-weighted mean normal of the faces meeting at that point
  // that turn less than ~35 degrees from its own face, so curved surfaces look curved and edges stay crisp.
  for (var t2 = 0; t2 < n; t2++) for (var c3 = 0; c3 < 3; c3++) {
    var own = fn[t2], sum = [0,0,0], around = corners.get(keys[t2*3+c3]);
    for (var r = 0; r < around.length; r++) { var g2 = around[r], ng = fn[g2];
      if (dot(ng, own) > 0.82) { sum[0] += ng[0]*fa[g2]; sum[1] += ng[1]*fa[g2]; sum[2] += ng[2]*fa[g2]; } }
    var sn = (sum[0] || sum[1] || sum[2]) ? norm(sum) : own, o3 = t2*9 + c3*3;
    nor[o3] = sn[0]; nor[o3+1] = sn[1]; nor[o3+2] = sn[2];
  }
  // Feature edges: where two faces meet at more than ~25 degrees (seams of the tessellation are not drawn).
  var lines = [];
  edges.forEach(function (rec) {
    var sharp = rec.faces.length === 2 && dot(fn[rec.faces[0]], fn[rec.faces[1]]) < 0.9;
    if (sharp) lines.push(pos[rec.a],pos[rec.a+1],pos[rec.a+2], pos[rec.b],pos[rec.b+1],pos[rec.b+2]);
  });
  return { pos: pos, nor: nor, lines: new Float32Array(lines), lo: lo, hi: hi, count: n * 3 };
}

// ---------------------------------------------------------------- WebGL
var canvas = $("c"), gl = canvas.getContext("webgl", { antialias: true, stencil: true, alpha: true, premultipliedAlpha: false });
function shader(type, src) { var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; }
function program(vs, fs) { var p = gl.createProgram(); gl.attachShader(p, shader(gl.VERTEX_SHADER, vs)); gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p); return p; }
var shade = program(
  "attribute vec3 p; attribute vec3 n; attribute float s; uniform mat4 m; varying vec3 vn; varying vec3 vp; varying float vs; void main(){ vn=n; vp=p; vs=s; gl_Position=m*vec4(p,1.0); }",
  "precision mediump float; varying vec3 vn; varying vec3 vp; varying float vs; uniform vec3 col; uniform vec3 eye; uniform float ov; uniform float div; uniform float xray;" +
  "vec3 ramp(float t){ t=clamp(t,0.0,1.0); if(div>0.5){ return t<0.5 ? mix(vec3(0.17,0.38,0.85),vec3(0.93,0.93,0.93),t*2.0) : mix(vec3(0.93,0.93,0.93),vec3(0.86,0.16,0.16),t*2.0-1.0); }" +
  " return t<0.25 ? mix(vec3(0.15,0.25,0.85),vec3(0.1,0.7,0.9),t*4.0) : t<0.5 ? mix(vec3(0.1,0.7,0.9),vec3(0.3,0.85,0.35),t*4.0-1.0) : t<0.75 ? mix(vec3(0.3,0.85,0.35),vec3(0.98,0.8,0.15),t*4.0-2.0) : mix(vec3(0.98,0.8,0.15),vec3(0.9,0.15,0.12),t*4.0-3.0); }" +
  "void main(){ if(xray>0.5 && vs<0.52) discard; vec3 n=normalize(vn); vec3 v=normalize(eye-vp); if(dot(n,v)<0.0) n=-n; vec3 col=ov>0.5 ? ramp(vs) : col;" +
  " vec3 l1=normalize(vec3(0.45,-0.55,0.75)); vec3 l2=normalize(vec3(-0.6,0.45,0.35));" +
  " float d=max(dot(n,l1),0.0)*0.75+max(dot(n,l2),0.0)*0.25;" +
  " if(xray>0.5){ gl_FragColor=vec4(mix(vec3(0.95,0.2,0.2),vec3(1.0,0.45,0.35),d),0.85); return; }" +
  // studio light: a sky/ground hemisphere for ambient, a key and a fill light, a soft highlight and a rim
  " vec3 sky=vec3(0.62,0.68,0.78), gnd=vec3(0.22,0.2,0.19); vec3 amb=mix(gnd,sky,0.5+0.5*n.z);" +
  " float key=max(dot(n,l1),0.0), fill=max(dot(n,l2),0.0);" +
  " float spec=pow(max(dot(n,normalize(l1+v)),0.0),60.0)*0.35; float rim=pow(1.0-max(dot(n,v),0.0),3.0);" +
  " vec3 c=ov>0.5 ? col*(0.6+0.4*d)+spec*0.3 : col*(amb*0.5+vec3(1.0,0.97,0.92)*key*0.72+fill*0.18)+spec+sky*rim*0.22;" +
  " gl_FragColor=vec4(pow(clamp(c,0.0,1.0),vec3(0.95)),1.0); }");
var shadowP = program("attribute vec3 p; uniform mat4 m; uniform vec3 L; uniform float z0; void main(){ vec3 q=p-L*((p.z-z0)/L.z); q.z=z0; gl_Position=m*vec4(q,1.0); gl_Position.z-=0.0004*gl_Position.w; }",
  "precision mediump float; uniform float a; void main(){ gl_FragColor=vec4(0.0,0.0,0.0,a); }");
var gridP = program("attribute vec3 p; uniform mat4 m; varying vec2 w; void main(){ w=p.xy; gl_Position=m*vec4(p,1.0); }",
  "precision mediump float; varying vec2 w; uniform vec2 c; uniform float r; uniform vec3 col; void main(){ float f=1.0-smoothstep(r*0.25,r,length(w-c)); gl_FragColor=vec4(col,0.55*f); }");
var flat = program("attribute vec3 p; uniform mat4 m; void main(){ gl_Position=m*vec4(p,1.0); gl_Position.z-=0.0006*gl_Position.w; }",
  "precision mediump float; uniform vec4 col; void main(){ gl_FragColor=col; }");
var COLORS = [[0.36,0.62,0.95],[0.95,0.62,0.30],[0.45,0.80,0.55],[0.85,0.45,0.75],[0.95,0.85,0.40]];
var meshes = [], grid = null, showEdges = true, overlay = null, showOverlay = true;
var cam = { yaw: -0.9, pitch: 0.55, dist: 200, target: [0,0,0], fitted: false, diag: 0 };

function buffer(data) { var b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW); return b; }
function upload(m) { return { pos: buffer(m.pos), nor: buffer(m.nor), lines: buffer(m.lines), nLines: m.lines.length / 3, count: m.count, lo: m.lo, hi: m.hi }; }
function bounds() { var lo=[1e30,1e30,1e30], hi=[-1e30,-1e30,-1e30];
  meshes.forEach(function (m) { for (var d=0; d<3; d++) { lo[d]=Math.min(lo[d],m.lo[d]); hi[d]=Math.max(hi[d],m.hi[d]); } });
  return meshes.length ? { lo: lo, hi: hi } : null; }
function makeGrid(b) {
  var size = Math.max(b.hi[0]-b.lo[0], b.hi[1]-b.lo[1]) * 1.6 + 20, step = Math.pow(10, Math.floor(Math.log10(size / 4)));
  var cx = (b.lo[0]+b.hi[0])/2, cy = (b.lo[1]+b.hi[1])/2, z = b.lo[2], h = Math.ceil(size/2/step)*step, arr = [];
  for (var x = -h; x <= h + 1e-9; x += step) { arr.push(cx+x, cy-h, z, cx+x, cy+h, z); arr.push(cx-h, cy+x, z, cx+h, cy+x, z); }
  return { buf: buffer(new Float32Array(arr)), n: arr.length / 3, c: [cx, cy], r: h, z: z };
}
function diagonal(b) { return Math.hypot(b.hi[0]-b.lo[0], b.hi[1]-b.lo[1], b.hi[2]-b.lo[2]); }
function fit() { var b = bounds(); if (!b) return; cam.diag = diagonal(b);
  cam.target = scale(add(b.lo, b.hi), 0.5); cam.dist = Math.max(cam.diag * 1.5, 10); draw(); }

function draw() {
  var w = canvas.clientWidth * devicePixelRatio, h = canvas.clientHeight * devicePixelRatio;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.clearStencil(0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  if (!meshes.length) return;
  var cp = Math.cos(cam.pitch), eye = add(cam.target, scale([cp*Math.cos(cam.yaw), cp*Math.sin(cam.yaw), Math.sin(cam.pitch)], cam.dist));
  var mvp = mul(persp(0.7, w / h, cam.dist / 100, cam.dist * 20), lookAt(eye, cam.target, [0,0,1]));
  gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
  if (grid) { gl.useProgram(gridP); gl.uniformMatrix4fv(gl.getUniformLocation(gridP, "m"), false, mvp);
    gl.uniform2fv(gl.getUniformLocation(gridP, "c"), grid.c); gl.uniform1f(gl.getUniformLocation(gridP, "r"), grid.r); gl.uniform3fv(gl.getUniformLocation(gridP, "col"), [0.36,0.4,0.48]);
    gl.bindBuffer(gl.ARRAY_BUFFER, grid.buf); var gp = gl.getAttribLocation(gridP, "p"); gl.enableVertexAttribArray(gp); gl.vertexAttribPointer(gp, 3, gl.FLOAT, false, 0, 0); gl.drawArrays(gl.LINES, 0, grid.n);
    // Soft shadow on the ground: the parts flattened along a light from above, four slightly different
    // lights at low strength; the stencil keeps overlapping triangles from darkening twice.
    if (cam.pitch > -0.05) {
      gl.useProgram(shadowP); gl.uniformMatrix4fv(gl.getUniformLocation(shadowP, "m"), false, mvp); gl.uniform1f(gl.getUniformLocation(shadowP, "z0"), grid.z);
      gl.uniform1f(gl.getUniformLocation(shadowP, "a"), 0.09); gl.enable(gl.STENCIL_TEST); gl.stencilFunc(gl.EQUAL, 0, 0xff); gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
      var sp = gl.getAttribLocation(shadowP, "p"), J = [[0.18,-0.22],[0.26,-0.16],[0.12,-0.3],[0.22,-0.28]];
      for (var jj = 0; jj < J.length; jj++) { gl.clear(gl.STENCIL_BUFFER_BIT); gl.uniform3fv(gl.getUniformLocation(shadowP, "L"), [J[jj][0], J[jj][1], 1]);
        meshes.forEach(function (m) { gl.bindBuffer(gl.ARRAY_BUFFER, m.pos); gl.enableVertexAttribArray(sp); gl.vertexAttribPointer(sp, 3, gl.FLOAT, false, 0, 0); gl.drawArrays(gl.TRIANGLES, 0, m.count); }); }
      gl.disable(gl.STENCIL_TEST);
    } }
  gl.depthMask(true); gl.disable(gl.BLEND);
  gl.useProgram(shade);
  gl.uniformMatrix4fv(gl.getUniformLocation(shade, "m"), false, mvp);
  gl.uniform3fv(gl.getUniformLocation(shade, "eye"), eye);
  var ap = gl.getAttribLocation(shade, "p"), an = gl.getAttribLocation(shade, "n"), as = gl.getAttribLocation(shade, "s");
  gl.uniform1f(gl.getUniformLocation(shade, "div"), overlay && overlay.scale === "diverging" ? 1 : 0);
  gl.uniform1f(gl.getUniformLocation(shade, "xray"), 0);
  meshes.forEach(function (m, i) {
    gl.uniform3fv(gl.getUniformLocation(shade, "col"), COLORS[i % COLORS.length]);
    var src = showOverlay && overlay && m.ov ? m.ov : m, sc = showOverlay && overlay ? (m.ov ? m.ov.scalar : m.scalar) : null;
    gl.uniform1f(gl.getUniformLocation(shade, "ov"), sc ? 1 : 0);
    if (sc) { gl.bindBuffer(gl.ARRAY_BUFFER, sc); gl.enableVertexAttribArray(as); gl.vertexAttribPointer(as, 1, gl.FLOAT, false, 0, 0); }
    else { gl.disableVertexAttribArray(as); gl.vertexAttrib1f(as, 0); }
    gl.bindBuffer(gl.ARRAY_BUFFER, src.pos); gl.enableVertexAttribArray(ap); gl.vertexAttribPointer(ap, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, src.nor); gl.enableVertexAttribArray(an); gl.vertexAttribPointer(an, 3, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLES, 0, src.count);
  });
  // X-ray: where parts collide the colliding surfaces are hidden inside each other, so draw the
  // positive (red) part of an x-ray overlay again on top of everything.
  if (showOverlay && overlay && overlay.xray) {
    gl.depthFunc(gl.ALWAYS); gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform1f(gl.getUniformLocation(shade, "xray"), 1);
    meshes.forEach(function (m, i) {
    gl.uniform3fv(gl.getUniformLocation(shade, "col"), COLORS[i % COLORS.length]);
    var src = showOverlay && overlay && m.ov ? m.ov : m, sc = showOverlay && overlay ? (m.ov ? m.ov.scalar : m.scalar) : null;
    gl.uniform1f(gl.getUniformLocation(shade, "ov"), sc ? 1 : 0);
    if (sc) { gl.bindBuffer(gl.ARRAY_BUFFER, sc); gl.enableVertexAttribArray(as); gl.vertexAttribPointer(as, 1, gl.FLOAT, false, 0, 0); }
    else { gl.disableVertexAttribArray(as); gl.vertexAttrib1f(as, 0); }
    gl.bindBuffer(gl.ARRAY_BUFFER, src.pos); gl.enableVertexAttribArray(ap); gl.vertexAttribPointer(ap, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, src.nor); gl.enableVertexAttribArray(an); gl.vertexAttribPointer(an, 3, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLES, 0, src.count);
  });
    gl.uniform1f(gl.getUniformLocation(shade, "xray"), 0);
    gl.depthFunc(gl.LESS); gl.disable(gl.BLEND);
  }
  gl.disableVertexAttribArray(an); gl.disableVertexAttribArray(as);
  if (showEdges) { gl.useProgram(flat); gl.uniformMatrix4fv(gl.getUniformLocation(flat, "m"), false, mvp); gl.uniform4fv(gl.getUniformLocation(flat, "col"), [0.05,0.06,0.08,0.55]); gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    var lp = gl.getAttribLocation(flat, "p");
    meshes.forEach(function (m) { gl.bindBuffer(gl.ARRAY_BUFFER, m.lines); gl.enableVertexAttribArray(lp); gl.vertexAttribPointer(lp, 3, gl.FLOAT, false, 0, 0); gl.drawArrays(gl.LINES, 0, m.nLines); }); gl.disable(gl.BLEND); }
}

// orbit: drag; pan: shift-drag or right-drag; zoom: wheel
var drag = null;
canvas.addEventListener("contextmenu", function (e) { e.preventDefault(); });
canvas.addEventListener("pointerdown", function (e) { drag = { x: e.clientX, y: e.clientY, pan: e.shiftKey || e.button === 2 }; canvas.setPointerCapture(e.pointerId); });
canvas.addEventListener("pointerup", function () { drag = null; });
canvas.addEventListener("pointermove", function (e) {
  if (!drag) return; var dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY;
  if (drag.pan) { var s = cam.dist / canvas.clientHeight * 0.9, cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
    var right = [-sy, cy, 0], up = [-Math.sin(cam.pitch)*cy, -Math.sin(cam.pitch)*sy, Math.cos(cam.pitch)];
    cam.target = add(cam.target, add(scale(right, -dx * s), scale(up, dy * s))); }
  else { cam.yaw -= dx * 0.008; cam.pitch = Math.max(-1.5, Math.min(1.5, cam.pitch + dy * 0.008)); }
  draw(); });
canvas.addEventListener("wheel", function (e) { e.preventDefault(); cam.dist *= Math.exp(e.deltaY * 0.0012); draw(); }, { passive: false });
addEventListener("resize", draw);
$("fit").onclick = fit;
$("edges").onclick = function () { showEdges = !showEdges; draw(); };

// ---------------------------------------------------------------- state and controls
var state = null, values = {}, sent = null, inflight = false, pending = false;
function fmt(n, d) { if (n === undefined || n === null || !isFinite(n)) return "?"; return (+n.toFixed(d === undefined ? 2 : d)).toString(); }
function status(text, cls) { var s = $("status"); s.textContent = text; s.className = cls || ""; }
function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }

function renderPanel() {
  var s = state;
  $("title").textContent = s.script; $("sub").textContent = s.kernel + (s.version ? " " + s.version : "") + " · " + (s.by === "viewer" ? "rebuilt here" : "built by the agent");
  $("banner").innerHTML = s.editable ? "" : '<div class="banner">The script changed since it was built. Ask the agent to build it again to use the sliders.</div>';
  var size = [0,0,0], vol = 0, faces = 0, closed = true;
  s.bodies.forEach(function (b) { vol += b.volume || 0; faces += b.faces || 0; closed = closed && b.watertight; for (var d=0; d<3; d++) size[d] = Math.max(size[d], b.size[d]); });
  var b = bounds(); if (b) size = [b.hi[0]-b.lo[0], b.hi[1]-b.lo[1], b.hi[2]-b.lo[2]];
  $("props").innerHTML = "<span>Size</span><span>" + size.map(function (v) { return fmt(v, 2); }).join(" × ") + " mm</span>" +
    "<span>Volume</span><span>" + fmt(vol / 1000, 2) + " cm³</span>" +
    "<span>Bodies</span><span>" + s.bodies.length + "</span>" + (faces ? "<span>Faces</span><span>" + faces + "</span>" : "") +
    "<span>Closed solid</span><span>" + (closed ? "yes" : '<span style="color:var(--bad)">no</span>') + "</span>";
  $("checksBox").hidden = !s.checks;
  if (s.checks) { $("specName").textContent = s.spec ? "· " + s.spec : "";
    var failed = s.checks.filter(function (c) { return c.status === "fail"; }).length;
    $("checks").innerHTML = s.checks.map(function (c) { return '<div class="check ' + c.status + '"><span class="s">' + (c.status === "pass" ? "✓" : c.status === "fail" ? "✗" : "–") +
      '</span><div><div>' + esc(c.name) + '</div><div class="d">' + esc(c.detail) + "</div></div></div>"; }).join("") +
      '<div class="check"><b style="color:' + (failed ? "var(--bad)" : "var(--ok)") + '">' + (failed ? failed + " failing" : "All checks pass") + "</b></div>"; }
  var dl = [];
  s.bodies.forEach(function (bd) { bd.formats.forEach(function (f) { dl.push('<a class="btn" href="' + api("/api/file/" + bd.index + "/" + f + "?download=1") + '">' + (s.bodies.length > 1 ? esc(bd.name) + " " : "") + f.toUpperCase() + "</a>"); }); });
  $("downloads").innerHTML = dl.join("") || '<span class="muted">No files.</span>';
  $("slice").textContent = s.slicer ? "Open in " + s.slicer : "Send to slicer";
}

function renderParams() {
  var box = $("params"); if (!state.params.length) return;
  box.className = ""; box.innerHTML = "";
  state.params.forEach(function (p) {
    if (!(p.name in values)) values[p.name] = p.current;
    var el = document.createElement("div"); el.className = "param";
    el.innerHTML = '<div class="top"><label>' + esc(p.name) + '</label><input type="number" step="' + p.step + '"></div>' +
      '<input type="range" min="' + p.min + '" max="' + p.max + '" step="' + p.step + '">' + (p.note ? '<div class="note">' + esc(p.note) + "</div>" : "");
    var num = el.querySelector("input[type=number]"), rng = el.querySelector("input[type=range]");
    num.value = rng.value = values[p.name];
    num.disabled = rng.disabled = !state.editable;
    var set = function (v) { v = +v; if (!isFinite(v)) return; values[p.name] = v; num.value = rng.value = v; request(); };
    rng.addEventListener("input", function () { set(rng.value); });
    num.addEventListener("change", function () { if (+num.value > +rng.max) rng.max = num.value; if (+num.value < +rng.min) rng.min = num.value; set(num.value); });
    box.appendChild(el);
  });
  $("reset").disabled = $("save").disabled = !state.editable;
}

function changed() { return state && state.params.some(function (p) { return values[p.name] !== p.value; }); }

function request() {
  if (inflight) { pending = true; return; }
  inflight = true; pending = false; sent = JSON.stringify(values); status("building…", "busy");
  fetch(api("/api/rebuild"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values: values }) })
    .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
    .then(function (r) { if (!r.ok) status(r.j.error, "err"); })
    .catch(function (e) { status(String(e), "err"); })
    .then(function () { inflight = false; if (pending && JSON.stringify(values) !== sent) request(); });
}

$("slice").onclick = function () {
  status("opening the slicer…", "busy");
  fetch(api("/api/slice"), { method: "POST" }).then(function (r) { return r.json(); })
    .then(function (j) { status(j.error ? j.error : "opened in " + j.slicer, j.error ? "err" : ""); });
};
$("reset").onclick = function () { state.params.forEach(function (p) { values[p.name] = p.value; }); renderParams(); request(); };
$("save").onclick = function () {
  fetch(api("/api/save"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values: values }) })
    .then(function (r) { return r.json(); }).then(function (j) { status(j.error ? j.error : "saved to " + j.saved, j.error ? "err" : ""); if (!j.error) load(true); });
};

function load(resetValues) {
  return fetch(api("/api/state")).then(function (r) { return r.json(); }).then(function (s) {
    if (!s) { status("waiting for the first build"); return; }
    var firstOrNew = !state || state.script !== s.script;
    if (resetValues || firstOrNew || s.by !== "viewer") values = {};
    state = s;
    return Promise.all(s.bodies.filter(function (b) { return b.formats.indexOf("stl") >= 0; }).map(function (b) {
      return fetch(api("/api/file/" + b.index + "/stl?v=" + s.seq)).then(function (r) { return r.arrayBuffer(); });
    })).then(function (bufs) {
      meshes = bufs.map(function (buf) { return upload(buildMesh(parseStl(buf))); });
      var bb = bounds(); grid = bb ? makeGrid(bb) : null;
      $("empty").hidden = meshes.length > 0;
      // Keep the user's view while the part changes a little; frame it again when its size changes a lot.
      var grew = bb && cam.diag && Math.abs(diagonal(bb) / cam.diag - 1) > 0.2;
      if (!cam.fitted || firstOrNew || grew) { fit(); cam.fitted = true; }
      renderPanel(); renderParams(); draw(); loadOverlay();
      status((s.by === "viewer" ? "rebuilt" : "built") + " in " + (s.elapsedMs < 1000 ? Math.max(1, Math.round(s.elapsedMs)) + " ms" : fmt(s.elapsedMs / 1000, 1) + " s"));
    });
  });
}

// Colour map from a tool (stress, deviation, interference): values per triangle corner, on the
// body's own mesh or on finer triangles sent with them, normalised here.
function floats(b64) {
  var bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (var k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
  return new Float32Array(bytes.buffer);
}
function loadOverlay() {
  return fetch(api("/api/overlay")).then(function (r) { return r.json(); }).then(function (o) {
    overlay = o;
    meshes.forEach(function (m, i) {
      m.scalar = null; m.ov = null;
      var b = o && o.bodies[i];
      if (!b) return;
      var v = floats(b.values), t = new Float32Array(v.length), span = (o.max - o.min) || 1;
      for (var j = 0; j < v.length; j++) t[j] = (v[j] - o.min) / span;
      if (b.geometry) { var g = buildMesh(floats(b.geometry)); m.ov = { pos: buffer(g.pos), nor: buffer(g.nor), count: g.count, scalar: buffer(t) }; }
      else if (t.length === m.count) m.scalar = buffer(t);
    });
    renderOverlay(); draw();
  });
}
function renderOverlay() {
  var o = overlay;
  $("overlayBox").hidden = !o;
  if (!o) return;
  $("ovTitle").textContent = o.label + " (" + o.unit + ")";
  $("ovBar").style.background = o.scale === "diverging" ? "linear-gradient(90deg,#2b61d9,#eeeeee,#db2929)" : "linear-gradient(90deg,#2640d9,#1ab3e6,#4dd959,#facc26,#e6261f)";
  var lim = "";
  if (o.limit !== null && o.limit > o.min && o.limit < o.max) lim = '<div class="lim" style="left:' + (100 * (o.limit - o.min) / (o.max - o.min)) + '%" title="limit ' + fmt(o.limit, 3) + '"></div>';
  $("ovBar").innerHTML = lim;
  $("ovScale").innerHTML = "<span>" + fmt(o.min, 3) + "</span><span>" + fmt((o.min + o.max) / 2, 3) + "</span><span>" + fmt(o.max, 3) + "</span>";
  $("ovNote").textContent = o.note || "";
}
$("ovOn").addEventListener("change", function () { showOverlay = $("ovOn").checked; draw(); });

var es = new EventSource(api("/api/events"));
es.addEventListener("overlay", function () { loadOverlay(); });
es.addEventListener("hello", function () { load(); });
es.addEventListener("build", function () { load(); });
es.onerror = function () { status("disconnected: is the session still running?", "err"); };
draw();
</script>
</body>
</html>`;
