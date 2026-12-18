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
import { renderPreview } from './render.ts';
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
  /** Where a sticker or an approval from the Board tab goes: the agent's input. */
  onSteer?: (message: string) => void;
  private thumbs = new Map<string, Buffer>();

  constructor(state: CadState, root: string, cadSettings: () => CadSettings | undefined = () => undefined) {
    this.state = state;
    this.root = root;
    this.cadSettings = cadSettings;
  }

  private watch(): void {
    this.state.boardWatchers = this.clients.size;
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
    let offChange: (() => void) | undefined;
    const offBoard = state.onBoard((board) => {
      offChange?.();
      offChange = board.onChange(() => {
        for (const c of this.clients) c.write(`event: board\ndata: ${this.seq}\n\n`);
      });
    });
    state.boardWatchers = this.clients.size;
    return () => {
      offBuild();
      offOverlay();
      offBoard();
      offChange?.();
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
        // The slow checks (FEA, shape alignment) are not re-run on every slider move: CadCheck runs them.
        const spec = parseSpec(fs.readFileSync(this.state.spec, 'utf8'));
        const slow = (['strength', 'reference'] as const).filter((k) => spec[k]);
        for (const k of slow) delete spec[k];
        checks = runChecks(spec, { bodies: last.report.bodies, meshes: last.meshes, caps: last.kernel.caps, kernel: last.kernel.label, baseDir: path.dirname(this.state.spec) });
        for (const k of slow) checks.push({ name: k, status: 'skip', detail: 'not re-run live; the agent re-runs it with CadCheck' });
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
      this.watch();
      req.on('close', () => {
        this.clients.delete(res);
        this.watch();
      });
      return;
    }
    if (route === 'GET /api/board') return json(200, this.boardJson());
    if (route === 'POST /api/board/steer') {
      const input = await readJson(req);
      if (!input || typeof input.kind !== 'string') return json(400, { error: 'Expected {"kind": string, "target"?: string, "text"?: string}.' });
      const board = this.state.boardFor(this.root);
      const r = board.steer({ kind: input.kind, target: typeof input.target === 'string' ? input.target : undefined, text: typeof input.text === 'string' ? input.text.slice(0, 2000) : undefined });
      if ('error' in r) return json(409, r);
      if (!this.onSteer) return json(503, { error: 'The agent is not listening (no session attached).' });
      this.onSteer(r.message);
      return json(200, { sent: r.message });
    }
    const thumb = /^GET \/api\/thumb\/(\d+)$/.exec(route);
    if (thumb) {
      const last = this.state.last;
      const mesh = last?.meshes[Number(thumb[1])];
      if (!last || !mesh) {
        res.writeHead(404).end();
        return;
      }
      const key = `${this.seq}:${thumb[1]}`;
      let png = this.thumbs.get(key);
      if (!png) {
        if (this.thumbs.size > 64) this.thumbs.clear();
        png = renderPreview([mesh], { views: ['iso'], size: 160 });
        this.thumbs.set(key, png);
      }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }).end(png);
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

  /** The board, with each part's body index in the last build (for its thumbnail). */
  boardJson(): object {
    const board = this.state.boardFor(this.root);
    const last = this.state.last;
    const names = last ? last.report.bodies.filter((b) => b.files.stl && fs.existsSync(b.files.stl)).map((b) => b.name.toLowerCase()) : [];
    const parts = board.data.parts.map((p) => {
      const key = (p.body ?? p.name).toLowerCase();
      const i = names.indexOf(key);
      return { ...p, thumb: i >= 0 ? i : null };
    });
    return { ...board.data, parts, seq: this.seq, watching: this.clients.size, listening: Boolean(this.onSteer) };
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

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 20_000) return undefined;
  }
  try {
    const data = JSON.parse(body) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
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

  /* ---------------------------------------------------------------- Board tab */
  #tabs { position:absolute; left:50%; top:12px; transform:translateX(-50%); display:flex; gap:2px; padding:3px; border-radius:10px; background:var(--panel); border:1px solid var(--line); z-index:10; }
  #tabs button { border:0; background:transparent; padding:5px 14px; border-radius:7px; color:var(--dim); }
  #tabs button.on { background:#2a3140; color:var(--text); }
  #tabs .dot { display:inline-block; width:7px; height:7px; border-radius:50%; background:var(--warn); margin-left:6px; vertical-align:middle; }
  #status { z-index:10; }
  #board { position:absolute; inset:0; z-index:5; overflow:auto; color:#22252b; padding:62px 28px 70px;
    background-color:#f6f4ee; background-image:radial-gradient(#d9d5c9 1px, transparent 1.2px); background-size:22px 22px; }
  #board .hand, #board h3 { font-family:"Segoe Print","Bradley Hand","Chalkboard SE","Marker Felt","Comic Sans MS",cursive; }
  #board header { display:flex; flex-wrap:wrap; align-items:flex-end; gap:12px 28px; margin-bottom:18px; }
  #board header .t { font-size:26px; font-weight:700; line-height:1.1; }
  #board header .g { color:#5b6070; max-width:60ch; }
  .phases { display:flex; gap:0; margin-left:auto; }
  .phases span { padding:5px 16px 5px 20px; background:#e6e2d6; color:#6b6f7a; clip-path:polygon(0 0, calc(100% - 10px) 0, 100% 50%, calc(100% - 10px) 100%, 0 100%, 10px 50%); margin-left:-4px; font-weight:600; font-size:12px; }
  .phases span:first-child { clip-path:polygon(0 0, calc(100% - 10px) 0, 100% 50%, calc(100% - 10px) 100%, 0 100%); }
  .phases span.done { background:#cfe9dc; color:#1f7a50; } .phases span.on { background:#22252b; color:#fff; }
  .approve { display:flex; flex-wrap:wrap; gap:10px; align-items:center; padding:12px 14px; margin:0 0 18px; border-radius:10px; background:#fff; border:2px dashed #e0a526; }
  .approve .msg { flex:1; min-width:220px; }
  .approve input { flex:1; min-width:180px; padding:7px 9px; border-radius:7px; border:1px solid #cfcab9; font:inherit; background:#fffdf7; color:#22252b; }
  #board button { background:#fff; color:#22252b; border:1px solid #cfcab9; }
  #board button:hover { border-color:#22252b; }
  #board button.go { background:#22252b; color:#fff; border-color:#22252b; font-weight:600; }
  .cols { display:grid; grid-template-columns:minmax(220px,1fr) minmax(300px,1.5fr) minmax(260px,1.2fr); gap:26px; align-items:start; }
  @media (max-width: 1100px) { .cols { grid-template-columns:1fr; } }
  #board h3 { font-size:17px; margin:0 0 10px; font-weight:700; color:#3a3f4b; }
  #board h3 .n { font-family:ui-sans-serif,system-ui,sans-serif; font-size:12px; color:#8a8f9b; font-weight:500; margin-left:6px; }
  .item { position:relative; padding:10px 12px 10px; margin:0 0 14px; background:#fff; border-radius:8px; box-shadow:0 1px 0 rgba(0,0,0,.04), 0 6px 14px -8px rgba(30,30,20,.35); }
  .item .sk { position:absolute; inset:-1px; border:2px solid #2d3038; border-radius:9px 6px 10px 7px; filter:url(#rough); pointer-events:none; opacity:.85; }
  .item .id { font:600 11px ui-monospace,monospace; color:#8a8f9b; }
  .item .tx { margin:2px 0 4px; }
  .item .sm { font-size:12px; color:#5b6070; }
  .sticky { background:#fff4a3; } .sticky:nth-child(2n) { transform:rotate(-.6deg); } .sticky:nth-child(2n+1) { transform:rotate(.5deg); }
  .sticky.met { background:#d8f3e4; } .sticky.failed { background:#ffd9d6; }
  .stamp { position:absolute; right:10px; top:8px; font:700 13px ui-sans-serif,system-ui,sans-serif; padding:1px 7px; border-radius:5px; border:2px solid currentColor; transform:rotate(-6deg); }
  .stamp.pass { color:#1f8a5a; } .stamp.fail { color:#d43a2f; } .stamp.open { color:#a08a3a; border-style:dashed; }
  .red { color:#d43a2f; font-family:"Segoe Print","Bradley Hand","Chalkboard SE","Comic Sans MS",cursive; font-size:13px; margin-top:4px; }
  .red::before { content:"✎ "; }
  .parts { position:relative; display:grid; grid-template-columns:repeat(auto-fill,minmax(150px,1fr)); gap:34px 30px; }
  .parts svg.links { position:absolute; inset:0; width:100%; height:100%; overflow:visible; pointer-events:none; z-index:0; }
  .part { z-index:1; margin:0; text-align:center; padding:8px 8px 9px; }
  .part img, .part .ph { display:block; width:100%; aspect-ratio:1; object-fit:contain; border-radius:6px; background:#f1efe8; }
  .part .ph { display:flex; align-items:center; justify-content:center; color:#a7a391; font-size:12px; border:1.5px dashed #c9c4b2; }
  .part .nm { font-weight:600; margin-top:6px; }
  .pill { display:inline-block; font-size:11px; padding:0 7px; border-radius:99px; background:#eceae2; color:#5b6070; margin:2px 2px 0; }
  .pill.planned { background:#eceae2; } .pill.modelled { background:#dbe8ff; color:#2457b8; } .pill.checked { background:#cfeedd; color:#1f7a50; } .pill.failed { background:#ffd9d6; color:#c0392b; }
  .pill.bought { background:#efe1ff; color:#6b3fb0; }
  .lnk { position:absolute; z-index:2; transform:translate(-50%,-50%); font-size:11px; background:#f6f4ee; padding:0 5px; border-radius:4px; color:#4a4f5c; white-space:nowrap; max-width:180px; overflow:hidden; text-overflow:ellipsis; }
  .dec .hd { display:flex; gap:7px; align-items:baseline; padding-right:56px; }
  .dec .dia { color:#e0a526; font-size:15px; }
  .dec .ch { font-weight:700; margin:4px 0 2px; }
  .dec .ov { color:#8a8f9b; text-decoration:line-through; font-size:12px; }
  .dec .state { position:absolute; right:10px; top:9px; font-size:11px; }
  .dec.changed .sk { border-color:#e0a526; } .dec.rejected { opacity:.55; }
  .opts { display:flex; flex-wrap:wrap; gap:5px; margin-top:6px; }
  .opts button { padding:2px 8px; font-size:12px; border-radius:99px; }
  .q { background:#e9f2ff; }
  .tags { display:flex; flex-wrap:wrap; gap:4px; margin-top:6px; }
  .tag { font-size:11px; padding:1px 7px; border-radius:4px; background:#ffe08a; color:#5a4300; box-shadow:0 1px 2px rgba(0,0,0,.15); }
  .tag .re { display:block; color:#22252b; font-size:12px; margin-top:2px; }
  .bar { position:absolute; right:6px; bottom:-14px; display:none; gap:3px; z-index:4; }
  .item:hover .bar, .item:focus-within .bar { display:flex; }
  .bar button { padding:1px 7px !important; font-size:11px; border-radius:99px !important; box-shadow:0 2px 6px rgba(0,0,0,.12); }
  .ev { display:flex; flex-wrap:wrap; gap:6px; }
  .ev span { font-size:12px; padding:3px 9px; border-radius:99px; background:#fff; border:1.5px solid #cfcab9; max-width:420px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .ev .pass { border-color:#3ecf8e; } .ev .fail { border-color:#ff6b6b; background:#fff3f2; } .ev .warn { border-color:#f5b94a; }
  .ev b { font-family:ui-monospace,monospace; font-weight:600; color:#8a8f9b; margin-right:5px; }
  .bempty { max-width:560px; margin:70px auto; text-align:center; color:#5b6070; }
  .bempty .hand { font-size:24px; color:#22252b; margin-bottom:8px; }
  .notes li { margin:3px 0; }
  #pop { position:fixed; z-index:20; background:#fff; color:#22252b; border:1px solid #cfcab9; border-radius:9px; padding:8px; box-shadow:0 10px 30px rgba(0,0,0,.25); display:flex; gap:6px; }
  #pop input { width:240px; padding:5px 8px; border:1px solid #cfcab9; border-radius:6px; font:inherit; }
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
    <div id="tabs"><button id="tab3d" class="on">3D</button><button id="tabBoard">Board<span class="dot" id="boardDot" hidden></span></button></div>
    <div id="board" hidden></div>
    <div id="pop" hidden><input id="popText" placeholder="Add a note (optional)"><button id="popSend">Send</button></div>
    <svg width="0" height="0" style="position:absolute" aria-hidden="true"><filter id="rough"><feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="2" seed="7"/><feDisplacementMap in="SourceGraphic" scale="3.2"/></filter></svg>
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


// ---------------------------------------------------------------- Board tab
var board = null, wasWaiting = false;
function esc(x) { return String(x == null ? "" : x).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
function showTab(which) {
  var b = which === "board";
  $("board").hidden = !b; $("tabBoard").className = b ? "on" : ""; $("tab3d").className = b ? "" : "on";
  if (b) renderBoard(); else draw();
}
$("tab3d").onclick = function () { showTab("3d"); };
$("tabBoard").onclick = function () { showTab("board"); };
function loadBoard() {
  return fetch(api("/api/board")).then(function (r) { return r.json(); }).then(function (b) {
    board = b;
    $("boardDot").hidden = !b.waiting;
    if (b.waiting && !wasWaiting) showTab("board");
    wasWaiting = b.waiting;
    if (!$("board").hidden) renderBoard();
  });
}
function steer(target, kind, text) {
  fetch(api("/api/board/steer"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target: target, kind: kind, text: text || undefined }) })
    .then(function (r) { return r.json(); }).then(function (j) { status(j.error ? j.error : "sent to the agent", j.error ? "err" : ""); });
}
var popAt = null;
function ask(target, kind, el, placeholder) {
  popAt = { target: target, kind: kind };
  var r = el.getBoundingClientRect(), p = $("pop");
  p.hidden = false; p.style.left = Math.max(8, Math.min(innerWidth - 330, r.left)) + "px"; p.style.top = (r.bottom + 6) + "px";
  $("popText").placeholder = placeholder || "Add a note (optional)"; $("popText").value = ""; $("popText").focus();
}
function popSend() {
  if (!popAt) return;
  var t = $("popText").value.trim();
  if ((popAt.kind === "note" || popAt.kind === "answer") && !t) return;
  steer(popAt.target, popAt.kind, t); popAt = null; $("pop").hidden = true;
}
$("popSend").onclick = popSend;
$("popText").addEventListener("keydown", function (e) { if (e.key === "Enter") popSend(); if (e.key === "Escape") { popAt = null; $("pop").hidden = true; } });
document.addEventListener("mousedown", function (e) { if (!$("pop").hidden && !$("pop").contains(e.target) && !(e.target.dataset && e.target.dataset.k)) $("pop").hidden = true; });

var STK = { why: "why?", keep: "keep", "not-needed": "not needed", lighter: "lighter", stronger: "stronger", cheaper: "cheaper", note: "note…" };
function bar(id, kinds) {
  if (!board.listening) return "";
  return '<div class="bar">' + kinds.map(function (k) { return '<button data-t="' + esc(id) + '" data-k="' + k + '">' + STK[k] + "</button>"; }).join("") + "</div>";
}
function tags(id) {
  var list = board.stickers.filter(function (s) { return s.target === id; });
  if (!list.length) return "";
  return '<div class="tags">' + list.map(function (s) {
    var label = s.kind === "use" ? "use: " + s.text : s.kind === "answer" ? "answer: " + s.text : s.kind === "note" ? s.text : (STK[s.kind] || s.kind) + (s.text ? ": " + s.text : "");
    return '<span class="tag">' + esc(label) + (s.reply ? '<span class="re">' + esc(s.reply) + "</span>" : "") + "</span>";
  }).join("") + "</div>";
}
function evidence(id) { return board.evidence.filter(function (e) { return e.id === id; })[0]; }
function proofLine(ref) {
  var e = ref && evidence(ref);
  return e ? '<div class="sm">' + esc(e.id + " · " + e.tool + ": " + e.summary) + "</div>" : "";
}
function measuredLine(m) { return m ? '<div class="sm"><b>measured: ' + esc(m) + "</b></div>" : ""; }
function renderBoard() {
  var b = board, el = $("board");
  if (!b) { el.innerHTML = ""; return; }
  var scrollTop = el.scrollTop;
  if (!b.title && !b.requirements.length && !b.parts.length && !b.decisions.length && !b.evidence.length) {
    el.innerHTML = '<div class="bempty"><div class="hand">The design board</div>The agent draws its plan here before it builds: what the part must do, the parts and how they fit, each decision with the check that proves it. Results land here as evidence, and failed claims get the red pen.<br><br>Put a sticker on anything (why?, lighter, not needed…) to steer it.</div>';
    return;
  }
  var idx = ["spec", "model", "check", "make"].indexOf(b.phase), names = { spec: "Spec", model: "Model", check: "Check", make: "Make" };
  var h = "<header><div><div class=\"t hand\">" + esc(b.title || "Untitled design") + "</div>" + (b.goal ? '<div class="g">' + esc(b.goal) + "</div>" : "") + "</div>";
  h += '<div class="phases">' + ["spec", "model", "check", "make"].map(function (p, i) { return '<span class="' + (i < idx ? "done" : i === idx ? "on" : "") + '">' + names[p] + "</span>"; }).join("") + "</div></header>";
  if (b.waiting) {
    h += '<div class="approve"><div class="msg"><b>The plan is ready for you.</b> Approve it, or put stickers on what should change.</div>' +
      (b.listening ? '<input id="apText" placeholder="Anything to add? (optional)"><button class="go" id="apGo">Approve plan</button>' : '<span class="sm">No agent session is attached.</span>') + "</div>";
  }
  h += '<div class="cols">';
  // Requirements
  h += "<section><h3>Must do<span class=\"n\">" + b.requirements.filter(function (r) { return r.status === "met"; }).length + "/" + b.requirements.length + " met</span></h3>";
  b.requirements.forEach(function (r) {
    var st = r.status === "met" ? '<span class="stamp pass">✓</span>' : r.status === "failed" ? '<span class="stamp fail">✗</span>' : '<span class="stamp open">?</span>';
    h += '<div class="item sticky ' + r.status + '"><div class="sk"></div>' + st + '<div class="id">' + esc(r.id) + '</div><div class="tx">' + esc(r.text) + "</div>" +
      (r.verify ? '<div class="sm">proof: ' + esc(r.verify) + "</div>" : '<div class="sm" style="color:#c0392b">no check named</div>') + measuredLine(r.measured) + proofLine(r.proof) +
      (r.redPen ? '<div class="red">' + esc(r.redPen) + "</div>" : "") + tags(r.id) + bar(r.id, ["why", "keep", "not-needed", "note"]) + "</div>";
  });
  if (!b.requirements.length) h += '<div class="sm">No requirements yet.</div>';
  // Parts
  h += "</section><section><h3>Parts<span class=\"n\">" + b.parts.length + "</span></h3><div class=\"parts\" id=\"parts\"><svg class=\"links\" id=\"links\"></svg>";
  b.parts.forEach(function (p) {
    var pic = p.thumb !== null && p.thumb !== undefined ? '<img alt="" src="' + api("/api/thumb/" + p.thumb + "?v=" + b.seq) + '">' : '<div class="ph">' + (p.source === "bought" ? "bought part" : "not built yet") + "</div>";
    h += '<div class="item part" data-part="' + esc(p.id) + '"><div class="sk"></div>' + pic + '<div class="nm">' + esc(p.name) + "</div>" +
      '<div><span class="pill ' + p.status + '">' + p.status + "</span>" + (p.source === "bought" ? '<span class="pill bought">bought</span>' : "") + (p.material ? '<span class="pill">' + esc(p.material) + "</span>" : "") + (p.process ? '<span class="pill">' + esc(p.process) + "</span>" : "") + "</div>" +
      (p.note ? '<div class="sm">' + esc(p.note) + "</div>" : "") + tags(p.id) + bar(p.id, ["why", "lighter", "stronger", "cheaper", "not-needed", "note"]) + "</div>";
  });
  h += "</div>";
  if (!b.parts.length) h += '<div class="sm">No parts yet.</div>';
  if (b.notes.length) h += '<h3 style="margin-top:22px">Notes</h3><ul class="notes sm">' + b.notes.slice(-8).map(function (n) { return "<li>" + esc(n) + "</li>"; }).join("") + "</ul>";
  // Decisions and questions
  h += "</section><section>";
  if (b.questions.length) {
    h += "<h3>Questions</h3>";
    b.questions.forEach(function (q) {
      h += '<div class="item q"><div class="sk"></div><div class="id">' + esc(q.id) + '</div><div class="tx">' + esc(q.text) + "</div>" +
        (q.answer ? '<div class="ch">→ ' + esc(q.answer) + "</div>" : b.listening ? '<div class="opts">' + q.options.map(function (o) { return '<button data-t="' + esc(q.id) + '" data-k="answer" data-v="' + esc(o) + '">' + esc(o) + "</button>"; }).join("") + '<button data-t="' + esc(q.id) + '" data-k="answer">other…</button></div>' : "") + "</div>";
    });
  }
  h += "<h3>Decisions<span class=\"n\">" + b.decisions.length + "</span></h3>";
  b.decisions.forEach(function (d) {
    var proof = d.proof === "pass" ? '<span class="stamp pass" style="top:30px">proven</span>' : d.proof === "fail" ? '<span class="stamp fail" style="top:30px">failed</span>' : "";
    h += '<div class="item dec ' + d.state + '"><div class="sk"></div><span class="pill state">' + d.state + "</span>" + proof +
      '<div class="hd"><span class="dia">◆</span><span class="id">' + esc(d.id) + "</span><b>" + esc(d.title) + "</b></div>" +
      '<div class="ch">' + esc(d.chose) + "</div>" + (d.over.length ? '<div class="ov">' + d.over.map(esc).join(" · ") + "</div>" : "") +
      '<div class="sm" style="margin-top:4px">' + esc(d.why) + "</div>" +
      (d.verify ? '<div class="sm">proof: ' + esc(d.verify) + "</div>" : '<div class="sm" style="color:#c0392b">no check named</div>') + measuredLine(d.measured) + proofLine(d.proofBy) +
      (d.redPen ? '<div class="red">' + esc(d.redPen) + "</div>" : "") +
      (b.listening && d.over.length ? '<div class="opts"><span class="sm">use instead:</span>' + d.over.map(function (o) { return '<button data-t="' + esc(d.id) + '" data-k="use" data-v="' + esc(o) + '">' + esc(o) + "</button>"; }).join("") + "</div>" : "") +
      tags(d.id) + bar(d.id, ["why", "keep", "note"]) + "</div>";
  });
  if (!b.decisions.length) h += '<div class="sm">No decisions yet.</div>';
  h += "</section></div>";
  // Evidence
  if (b.evidence.length) {
    h += '<h3 style="margin-top:26px">Evidence<span class="n">every tool result, newest last</span></h3><div class="ev">' +
      b.evidence.slice(-40).map(function (e) { return '<span class="' + e.verdict + '" title="' + esc(e.tool + ": " + e.summary) + '"><b>' + esc(e.id) + "</b>" + esc(e.tool + " · " + e.summary) + "</span>"; }).join("") + "</div>";
  }
  el.innerHTML = h;
  el.scrollTop = scrollTop;
  if ($("apGo")) $("apGo").onclick = function () { steer("", "approve", $("apText").value.trim()); };
  drawLinks();
}
$("board").addEventListener("click", function (e) {
  var t = e.target.closest && e.target.closest("button[data-k]");
  if (!t) return;
  var k = t.dataset.k, id = t.dataset.t, v = t.dataset.v;
  if (v) return steer(id, k, v);
  if (k === "note") return ask(id, "note", t, "What should change?");
  if (k === "answer") return ask(id, "answer", t, "Your answer");
  ask(id, k, t, "Add a note (optional), Enter to send");
});
function drawLinks() {
  var box = $("parts"), svg = $("links");
  if (!box || !svg || !board) return;
  box.querySelectorAll(".lnk").forEach(function (n) { n.remove(); });
  var o = box.getBoundingClientRect(), paths = "";
  function centre(id) { var n = box.querySelector('[data-part="' + CSS.escape(id) + '"]'); if (!n) return null; var r = n.getBoundingClientRect(); return [r.left - o.left + r.width / 2, r.top - o.top + r.height / 2]; }
  var colours = { fit: "#2457b8", fastener: "#6b3fb0", joint: "#1f7a50", contact: "#8a8f9b", load: "#d43a2f" };
  board.links.forEach(function (l, i) {
    var a = centre(l.from), c = centre(l.to);
    if (!a || !c) return;
    var mx = (a[0] + c[0]) / 2, my = (a[1] + c[1]) / 2, dx = c[0] - a[0], dy = c[1] - a[1], len = Math.hypot(dx, dy) || 1, bend = 18 * (i % 2 ? 1 : -1);
    var qx = mx - dy / len * bend, qy = my + dx / len * bend, col = colours[l.kind] || "#4a4f5c";
    paths += '<path d="M' + a[0] + "," + a[1] + " Q" + qx + "," + qy + " " + c[0] + "," + c[1] + '" fill="none" stroke="' + col + '" stroke-width="2.2" stroke-linecap="round"' + (l.kind === "load" ? ' stroke-dasharray="7 5"' : "") + ' filter="url(#rough)"/>';
    var tag = document.createElement("div");
    tag.className = "lnk"; tag.style.left = (mx + qx) / 2 + "px"; tag.style.top = (my + qy) / 2 + "px"; tag.style.color = col;
    tag.textContent = l.label ? l.kind + ": " + l.label : l.kind; tag.title = tag.textContent;
    box.appendChild(tag);
  });
  svg.innerHTML = paths;
}
addEventListener("resize", function () { if (!$("board").hidden) drawLinks(); });
var es = new EventSource(api("/api/events"));
es.addEventListener("board", function () { loadBoard(); });
es.addEventListener("overlay", function () { loadOverlay(); });
es.addEventListener("hello", function () { load(); loadBoard(); });
es.addEventListener("build", function () { load().then(loadBoard); });
es.onerror = function () { status("disconnected: is the session still running?", "err"); };
draw();
</script>
</body>
</html>`;
