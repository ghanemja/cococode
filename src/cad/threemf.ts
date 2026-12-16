/**
 * 3MF from a mesh, so every kernel can hand a slicer the format Bambu Studio, PrusaSlicer, OrcaSlicer
 * and Cura prefer (units in the file, no ambiguity about millimetres). A 3MF is a zip of three small
 * XML files; this writes it with Node's zlib, no dependencies.
 */
import * as zlib from 'node:zlib';
import type { Mesh } from './mesh.ts';

/** Weld vertices that coincide (to 1e-6 mm) and drop degenerate triangles. */
function indexed(mesh: Mesh): { vertices: number[]; triangles: number[] } {
  const map = new Map<string, number>();
  const vertices: number[] = [];
  const triangles: number[] = [];
  const t = mesh.tris;
  for (let i = 0; i < mesh.count; i++) {
    const ids: number[] = [];
    for (let v = 0; v < 3; v++) {
      const o = i * 9 + v * 3;
      const key = `${Math.round(t[o]! * 1e6)},${Math.round(t[o + 1]! * 1e6)},${Math.round(t[o + 2]! * 1e6)}`;
      let id = map.get(key);
      if (id === undefined) {
        id = vertices.length / 3;
        map.set(key, id);
        vertices.push(t[o]!, t[o + 1]!, t[o + 2]!);
      }
      ids.push(id);
    }
    if (ids[0] !== ids[1] && ids[1] !== ids[2] && ids[0] !== ids[2]) triangles.push(ids[0]!, ids[1]!, ids[2]!);
  }
  return { vertices, triangles };
}

const num = (n: number) => String(Number(n.toFixed(6)));
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function modelXml(meshes: { name: string; mesh: Mesh }[]): string {
  const objects: string[] = [];
  const items: string[] = [];
  meshes.forEach(({ name, mesh }, i) => {
    const { vertices, triangles } = indexed(mesh);
    const vs: string[] = [];
    for (let k = 0; k < vertices.length; k += 3) vs.push(`<vertex x="${num(vertices[k]!)}" y="${num(vertices[k + 1]!)}" z="${num(vertices[k + 2]!)}"/>`);
    const ts: string[] = [];
    for (let k = 0; k < triangles.length; k += 3) ts.push(`<triangle v1="${triangles[k]}" v2="${triangles[k + 1]}" v3="${triangles[k + 2]}"/>`);
    objects.push(`<object id="${i + 1}" type="model" name="${esc(name)}"><mesh><vertices>${vs.join('')}</vertices><triangles>${ts.join('')}</triangles></mesh></object>`);
    items.push(`<item objectid="${i + 1}"/>`);
  });
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">' +
    '<metadata name="Application">opencad</metadata>' +
    `<resources>${objects.join('')}</resources><build>${items.join('')}</build></model>\n`
  );
}

const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>\n';

const RELS =
  '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>\n';

/** A zip archive of the given files, deflated. */
export function zip(files: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const deflated = zlib.deflateRawSync(f.data);
    const crc = zlib.crc32(f.data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // utf-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date: 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(deflated.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(deflated.length, 20);
    central.writeUInt32LE(f.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, deflated);
    centrals.push(central, name);
    offset += local.length + name.length + deflated.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** A 3MF file holding these meshes as separate objects. */
export function threeMf(meshes: { name: string; mesh: Mesh }[]): Buffer {
  return zip([
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) },
    { name: '_rels/.rels', data: Buffer.from(RELS) },
    { name: '3D/3dmodel.model', data: Buffer.from(modelXml(meshes)) },
  ]);
}
