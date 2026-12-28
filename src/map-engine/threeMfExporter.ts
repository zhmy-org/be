import { deflateRawSync } from 'node:zlib';
import type * as THREE from 'three';

export interface ThreeMfPart {
  name: string;
  geometry: THREE.BufferGeometry;
  colorHex?: string;
}

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  data: Buffer;
}

export function buildZipBuffer(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const compressed = deflateRawSync(uncompressed, { level: 6 });
    const crc = crc32(uncompressed);

    // Local file header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5d9b, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12); // mod time
    centralHeader.writeUInt16LE(0x5d9b, 14); // mod date
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // local header offset

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function serializeMeshObject(
  id: number,
  name: string,
  rawGeom: THREE.BufferGeometry,
  materialAttr?: string
): string | null {
  const geom = rawGeom.index ? rawGeom.toNonIndexed() : rawGeom;
  try {
    const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!pos || pos.count < 3) return null;

    const shellAttr = geom.getAttribute('shellId') as THREE.BufferAttribute | undefined;
    const arr = pos.array as ArrayLike<number>;
    const vertMap = new Map<string, number>();
    const triBuckets = new Map<
      string,
      Array<{ v1: number; v2: number; v3: number; key: string }>
    >();
    const verticesXml: string[] = [];

    const canonKey = (a: number, b: number, c: number): string => {
      if (a < b && a < c) return `${a},${b},${c}`;
      if (b < a && b < c) return `${b},${c},${a}`;
      return `${c},${a},${b}`;
    };

    const addVertex = (sid: number, x: number, y: number, z: number): number => {
      const qx = Math.round(x * 1000);
      const qy = Math.round(y * 1000);
      const qz = Math.round(z * 1000);
      const key = `${sid}:${qx},${qy},${qz}`;
      const existing = vertMap.get(key);
      if (existing !== undefined) return existing;
      const idx = verticesXml.length;
      vertMap.set(key, idx);
      verticesXml.push(
        `<vertex x="${(qx / 1000).toFixed(3)}" y="${(qy / 1000).toFixed(3)}" z="${(qz / 1000).toFixed(3)}" />`
      );
      return idx;
    };

    const triCount = Math.floor(pos.count / 3);
    for (let t = 0; t < triCount; t++) {
      const i = t * 9;
      const sid = shellAttr ? Math.round(shellAttr.getX(t * 3)) : 0;
      const v1 = addVertex(sid, arr[i], arr[i + 1], arr[i + 2]);
      const v2 = addVertex(sid, arr[i + 3], arr[i + 4], arr[i + 5]);
      const v3 = addVertex(sid, arr[i + 6], arr[i + 7], arr[i + 8]);
      if (v1 === v2 || v2 === v3 || v1 === v3) continue;

      const key = canonKey(v1, v2, v3);
      const revKey = canonKey(v1, v3, v2);
      const sorted = [v1, v2, v3].sort((a, b) => a - b);
      const bucketKey = `${sorted[0]},${sorted[1]},${sorted[2]}`;
      let bucket = triBuckets.get(bucketKey);
      if (!bucket) {
        bucket = [];
        triBuckets.set(bucketKey, bucket);
      }
      if (bucket.some((e) => e.key === key)) continue;
      const oppIdx = bucket.findIndex((e) => e.key === revKey);
      if (oppIdx !== -1) {
        // Cancel zero-volume back-to-back opposite-winding triangle pair
        bucket.splice(oppIdx, 1);
        continue;
      }
      bucket.push({ v1, v2, v3, key });
    }

    const trianglesXml: string[] = [];
    for (const bucket of triBuckets.values()) {
      for (const e of bucket) {
        trianglesXml.push(`<triangle v1="${e.v1}" v2="${e.v2}" v3="${e.v3}" />`);
      }
    }

    if (trianglesXml.length === 0) return null;
    return [
      `    <object id="${id}" type="model" name="${escapeXml(name)}"${materialAttr ?? ''}>`,
      `      <mesh>`,
      `        <vertices>${verticesXml.join('')}</vertices>`,
      `        <triangles>${trianglesXml.join('')}</triangles>`,
      `      </mesh>`,
      `    </object>`,
    ].join('\n');
  } finally {
    if (geom !== rawGeom) geom.dispose();
  }
}

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />
</Types>
`;

const RELS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" />
</Relationships>
`;

/**
 * Generates a pre-aligned multi-part 3MF archive (Core Spec 2015/02, millimeter units)
 * where Bambu Studio / PrusaSlicer opens Base, Water, Parks, Roads, Buildings, and Markers
 * as individually assignable color parts inside a single locked assembly object.
 */
export function buildMultiPart3mf(parts: ThreeMfPart[], assemblyName: string): Buffer {
  const objectXmls: string[] = [];
  const componentIds: number[] = [];
  const baseMatEntries: Array<{ name: string; displayColor: string }> = [];
  const colorIndexMap = new Map<string, number>();

  const registerColor = (name: string, rawHex?: string): number | null => {
    if (!rawHex || !/^#[0-9a-fA-F]{6}$/.test(rawHex)) return null;
    const norm = `${rawHex.toUpperCase()}FF`;
    const existing = colorIndexMap.get(norm);
    if (existing !== undefined) return existing;
    const idx = baseMatEntries.length;
    colorIndexMap.set(norm, idx);
    baseMatEntries.push({ name: `${name} (${rawHex.toUpperCase()})`, displayColor: norm });
    return idx;
  };

  let nextId = 1;
  for (const part of parts) {
    const pIndex = registerColor(part.name, part.colorHex);
    const matAttr = pIndex !== null ? ` pid="200" pindex="${pIndex}"` : '';
    const objXml = serializeMeshObject(nextId, part.name, part.geometry, matAttr);
    if (!objXml) continue;
    objectXmls.push(objXml);
    componentIds.push(nextId);
    nextId++;
  }

  const baseMaterialsXml =
    baseMatEntries.length > 0
      ? [
          `    <basematerials id="200">`,
          ...baseMatEntries.map(
            (m) => `      <base name="${escapeXml(m.name)}" displaycolor="${m.displayColor}" />`
          ),
          `    </basematerials>`,
        ]
      : [];

  const assemblyId = 100;
  const safeName = escapeXml(assemblyName || 'zmi-radionica-map');
  const componentsXml = componentIds
    .map((id) => `        <component objectid="${id}" />`)
    .join('\n');

  const modelXml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">`,
    `  <metadata name="Title">${safeName}</metadata>`,
    `  <metadata name="Designer">zmi_radionica</metadata>`,
    `  <resources>`,
    ...baseMaterialsXml,
    ...objectXmls,
    `    <object id="${assemblyId}" type="model" name="${safeName}">`,
    `      <components>`,
    componentsXml,
    `      </components>`,
    `    </object>`,
    `  </resources>`,
    `  <build>`,
    `    <item objectid="${assemblyId}" />`,
    `  </build>`,
    `</model>`,
  ].join('\n');

  return buildZipBuffer([
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES_XML, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(RELS_XML, 'utf8') },
    { name: '3D/3dmodel.model', data: Buffer.from(modelXml, 'utf8') },
  ]);
}
