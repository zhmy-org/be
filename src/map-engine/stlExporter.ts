import * as THREE from 'three';

/**
 * Serializes one or more Z-up millimeter BufferGeometries into a Binary STL Buffer.
 * Reserved strictly for ADMIN / OPERATOR fabrication exports.
 */
export function buildBinaryStl(
  geometries: THREE.BufferGeometry[],
  headerNote = 'zmi_radionica 3D Map STL (mm)'
): Buffer {
  let totalTriangles = 0;
  const nonIndexed: THREE.BufferGeometry[] = [];
  const toDispose: THREE.BufferGeometry[] = [];

  for (const g of geometries) {
    const pos = g.getAttribute('position');
    if (!pos || pos.count < 3) continue;
    if (g.index) {
      const ni = g.toNonIndexed();
      nonIndexed.push(ni);
      toDispose.push(ni);
      totalTriangles += Math.floor(ni.getAttribute('position').count / 3);
    } else {
      nonIndexed.push(g);
      totalTriangles += Math.floor(pos.count / 3);
    }
  }

  const bufferLength = 84 + totalTriangles * 50;
  const buffer = Buffer.alloc(bufferLength);

  // 80-byte ASCII header
  const headerBytes = Buffer.from(headerNote.slice(0, 79), 'utf8');
  headerBytes.copy(buffer, 0);

  // Triangle count (uint32 LE)
  buffer.writeUInt32LE(totalTriangles, 80);

  let offset = 84;
  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const cb = new THREE.Vector3();
  const ab = new THREE.Vector3();

  for (const g of nonIndexed) {
    const pos = g.getAttribute('position');
    const count = pos.count;
    for (let i = 0; i + 2 < count; i += 3) {
      vA.fromBufferAttribute(pos, i);
      vB.fromBufferAttribute(pos, i + 1);
      vC.fromBufferAttribute(pos, i + 2);

      cb.subVectors(vC, vB);
      ab.subVectors(vA, vB);
      cb.cross(ab).normalize();

      buffer.writeFloatLE(cb.x, offset);
      buffer.writeFloatLE(cb.y, offset + 4);
      buffer.writeFloatLE(cb.z, offset + 8);

      buffer.writeFloatLE(vA.x, offset + 12);
      buffer.writeFloatLE(vA.y, offset + 16);
      buffer.writeFloatLE(vA.z, offset + 20);

      buffer.writeFloatLE(vB.x, offset + 24);
      buffer.writeFloatLE(vB.y, offset + 28);
      buffer.writeFloatLE(vB.z, offset + 32);

      buffer.writeFloatLE(vC.x, offset + 36);
      buffer.writeFloatLE(vC.y, offset + 40);
      buffer.writeFloatLE(vC.z, offset + 44);

      buffer.writeUInt16LE(0, offset + 48);
      offset += 50;
    }
  }

  for (const g of toDispose) {
    g.dispose();
  }

  return buffer;
}
