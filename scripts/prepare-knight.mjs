import fs from 'node:fs';
import { STLLoader } from '../client/node_modules/three/examples/jsm/loaders/STLLoader.js';
import { mergeVertices } from '../client/node_modules/three/examples/jsm/utils/BufferGeometryUtils.js';
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';

const source = process.argv[2];
const destination = process.argv[3];
if (!source || !destination) throw new Error('usage: node scripts/prepare-knight.mjs Horse.stl output.ts');
await MeshoptSimplifier.ready;
const bytes = fs.readFileSync(source);
const input = new STLLoader().parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
// Source STL is Z-up; the web board is Y-up. Center it on X/Z and put its bottom at zero.
input.rotateX(-Math.PI / 2);
input.rotateY(Math.PI / 2);
input.computeBoundingBox();
const box = input.boundingBox;
input.translate(-(box.min.x + box.max.x) / 2, -box.min.y, -(box.min.z + box.max.z) / 2);
input.computeBoundingBox();
const height = input.boundingBox.max.y - input.boundingBox.min.y;
const scale = 1.18 / height;
input.scale(scale, scale, scale);
input.computeBoundingBox();
console.log('full model bounds', input.boundingBox);
// STLLoader retains per-face normals; remove them before welding so shared
// positions become shared vertices and the simplifier can actually collapse.
input.deleteAttribute('normal');
input.deleteAttribute('uv');
const welded = mergeVertices(input, 1e-5);
console.log('welded vertices', welded.attributes.position.count, 'triangles', welded.index.count / 3);
const positions = welded.attributes.position.array;
const targetTriangles = 18000;
const [indices, error] = MeshoptSimplifier.simplify(
  new Uint32Array(welded.index.array), positions, 3, targetTriangles * 3, 0.002,
);
console.log('simplified triangles', indices.length / 3, 'error', error);
const [remap, unique] = MeshoptSimplifier.compactMesh(indices);
const compactPositions = new Float32Array(unique * 3);
for (let i = 0; i < remap.length; i++) {
  const target = remap[i];
  if (target === 0xffffffff) continue;
  for (let axis = 0; axis < 3; axis++) compactPositions[target * 3 + axis] = positions[i * 3 + axis];
}
const { BufferAttribute, BufferGeometry } = await import('../client/node_modules/three/build/three.module.js');
const geometry = new BufferGeometry();
geometry.setAttribute('position', new BufferAttribute(compactPositions, 3));
geometry.setIndex(new BufferAttribute(indices, 1));
geometry.computeVertexNormals();
geometry.computeBoundingBox();
geometry.computeBoundingSphere();
console.log('compact vertices', unique, 'bounds', geometry.boundingBox);
const positionBytes = Buffer.from(compactPositions.buffer);
const indexBytes = Buffer.from(new Uint32Array(indices).buffer);
const module = `// Generated from SteedMaker's Horse_-_no_Support.STL (Thingiverse 34017), CC BY-NC-ND 4.0.\n// Source: https://www.thingiverse.com/thing:34017/files\n// Do not edit by hand; run scripts/prepare-knight.mjs.\nexport const knightPositionBase64 = ${JSON.stringify(positionBytes.toString('base64'))};\nexport const knightIndexBase64 = ${JSON.stringify(indexBytes.toString('base64'))};\n`;
fs.writeFileSync(destination, module);
console.log('wrote', destination, fs.statSync(destination).size, 'bytes');
