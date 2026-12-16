/**
 * Sending a part to a slicer: write the last build as one 3MF and open it in Bambu Studio,
 * OrcaSlicer, PrusaSlicer, Cura or SuperSlicer, whichever is installed (or `cad.slicer` in settings).
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CadSettings } from './kernel.ts';
import { threeMf } from './threemf.ts';
import type { LastBuild } from './tools.ts';

export interface Slicer {
  name: string;
  /** Command and arguments; the file path is appended. */
  command: string[];
}

interface Known {
  name: string;
  mac: string;
  bins: string[];
  win: string[];
}

const KNOWN: Known[] = [
  { name: 'Bambu Studio', mac: 'BambuStudio', bins: ['bambu-studio', 'BambuStudio'], win: ['Bambu Studio/bambu-studio.exe'] },
  { name: 'OrcaSlicer', mac: 'OrcaSlicer', bins: ['orca-slicer', 'OrcaSlicer'], win: ['OrcaSlicer/orca-slicer.exe'] },
  { name: 'PrusaSlicer', mac: 'PrusaSlicer', bins: ['prusa-slicer', 'PrusaSlicer'], win: ['Prusa3D/PrusaSlicer/prusa-slicer.exe'] },
  { name: 'Cura', mac: 'UltiMaker Cura', bins: ['cura', 'UltiMaker-Cura'], win: ['UltiMaker Cura/UltiMaker-Cura.exe'] },
  { name: 'SuperSlicer', mac: 'SuperSlicer', bins: ['superslicer', 'SuperSlicer'], win: ['SuperSlicer/superslicer.exe'] },
];

function onPath(bin: string): boolean {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { stdio: 'ignore' });
  return r.status === 0;
}

/** Installed slicers, best known first; one from settings comes first of all. */
export function findSlicers(cad: CadSettings | undefined): Slicer[] {
  const out: Slicer[] = [];
  const configured = cad?.slicer;
  if (configured) {
    const command = Array.isArray(configured) ? configured : [configured];
    if (command.length) out.push({ name: path.basename(command[0]!), command });
  }
  for (const k of KNOWN) {
    if (process.platform === 'darwin') {
      for (const dir of ['/Applications', path.join(process.env.HOME ?? '', 'Applications')]) {
        if (fs.existsSync(path.join(dir, `${k.mac}.app`))) {
          out.push({ name: k.name, command: ['open', '-a', path.join(dir, `${k.mac}.app`)] });
          break;
        }
      }
    } else if (process.platform === 'win32') {
      for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean) as string[]) {
        const exe = k.win.map((w) => path.join(base, w)).find((p) => fs.existsSync(p));
        if (exe) {
          out.push({ name: k.name, command: [exe] });
          break;
        }
      }
    } else {
      const bin = k.bins.find(onPath);
      if (bin) out.push({ name: k.name, command: [bin] });
    }
  }
  return out;
}

/** Write every body of the last build into one 3MF (one object per body). */
export function writeBuild3mf(last: LastBuild): string {
  const base = path.basename(last.script, path.extname(last.script)).replace(/[^\w.-]/g, '_') || 'part';
  const file = path.join(last.outDir, `${base}.3mf`);
  const bodies = last.report.bodies.filter((b) => b.files.stl && fs.existsSync(b.files.stl));
  fs.mkdirSync(last.outDir, { recursive: true });
  fs.writeFileSync(file, threeMf(bodies.map((b, i) => ({ name: b.name, mesh: last.meshes[i]! })).filter((m) => m.mesh)));
  return file;
}

/** Open a file in a slicer; resolves when it has started (or failed to). */
export function openInSlicer(slicer: Slicer, file: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(slicer.command[0]!, [...slicer.command.slice(1), file], { stdio: 'ignore', detached: true });
    } catch (err) {
      resolve({ ok: false, error: (err as Error).message });
      return;
    }
    child.once('error', (err) => resolve({ ok: false, error: err.message }));
    child.once('spawn', () => {
      child.unref();
      resolve({ ok: true });
    });
  });
}
