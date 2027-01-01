import {
  BoxGeometry,
  BufferGeometry,
  ConeGeometry,
  CylinderGeometry,
  ExtrudeGeometry,
  LatheGeometry,
  SphereGeometry,
  Shape,
  TorusGeometry,
  Vector2,
} from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

export interface PieceGeometrySet {
  pawn: BufferGeometry;
  rook: BufferGeometry;
  bishop: BufferGeometry;
  queen: BufferGeometry;
  king: BufferGeometry;
  knight: BufferGeometry;
}

type Point = [radius: number, height: number];

/** Turn a profile into a smooth solid with enough segments for close inspection. */
function lathe(points: Point[], segments = 64): BufferGeometry {
  return new LatheGeometry(points.map(([radius, height]) => new Vector2(radius, height)), segments);
}

/** Merge the parts once; the board still creates one mesh per occupied square. */
function merged(parts: BufferGeometry[], height: number): BufferGeometry {
  // ExtrudeGeometry is non-indexed; the other primitives are indexed. Convert
  // only when a mixed set requires it, keeping the turned pieces compact.
  const needsNonIndexed = parts.some((part) => part.index === null);
  const normalized = needsNonIndexed
    ? parts.map((part) => part.index === null ? part : part.toNonIndexed())
    : parts;
  const geometry = mergeGeometries(normalized, false);
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    part.dispose();
    if (normalized[index] !== part) normalized[index].dispose();
  }
  if (geometry === null) throw new Error("Chess piece geometry could not be merged");
  geometry.computeBoundingBox();
  const bounds = geometry.boundingBox;
  if (bounds === null) throw new Error("Chess piece geometry has no bounds");
  geometry.translate(0, -bounds.min.y, 0);
  geometry.scale(1, height / (bounds.max.y - bounds.min.y), 1);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

function ring(radius: number, tube: number, height: number): BufferGeometry {
  const geometry = new TorusGeometry(radius, tube, 10, 64);
  geometry.rotateX(Math.PI / 2);
  geometry.translate(0, height, 0);
  return geometry;
}

function cylinder(top: number, bottom: number, height: number, segments = 64): BufferGeometry {
  return new CylinderGeometry(top, bottom, height, segments, 1, false);
}

function base(parts: BufferGeometry[]): BufferGeometry[] {
  parts.push(
    lathe([[0, 0], [0.31, 0], [0.37, 0.025], [0.39, 0.06], [0.39, 0.105], [0.365, 0.145], [0.31, 0.17], [0, 0.17]]),
    ring(0.355, 0.018, 0.065),
    cylinder(0.285, 0.325, 0.055).translate(0, 0.19, 0),
    ring(0.292, 0.014, 0.215),
  );
  return parts;
}

function stem(parts: BufferGeometry[], topRadius: number, height: number): void {
  parts.push(
    lathe([
      [0, 0.18],
      [topRadius + 0.045, 0.18],
      [topRadius + 0.035, 0.25],
      [topRadius + 0.018, 0.31],
      [topRadius, height - 0.2],
      [topRadius + 0.015, height - 0.13],
      [topRadius + 0.06, height - 0.08],
      [topRadius + 0.06, height],
      [0, height],
    ]),
    ring(topRadius + 0.018, 0.013, height - 0.19),
    ring(topRadius + 0.052, 0.014, height - 0.055),
  );
}

function pawnGeometry(): BufferGeometry {
  const parts = base([]);
  stem(parts, 0.155, 0.59);
  parts.push(
    lathe([[0, 0.55], [0.19, 0.55], [0.225, 0.59], [0.23, 0.64], [0.205, 0.69], [0.15, 0.715], [0, 0.715]]),
    ring(0.205, 0.018, 0.625),
    new SphereGeometry(0.185, 48, 32).scale(1, 1.04, 1).translate(0, 0.825, 0),
    cylinder(0.07, 0.095, 0.035, 48).translate(0, 0.985, 0),
  );
  return merged(parts, 0.8);
}

function rookGeometry(): BufferGeometry {
  const parts = base([]);
  stem(parts, 0.205, 0.88);
  parts.push(
    lathe([[0, 0.82], [0.27, 0.82], [0.32, 0.86], [0.34, 0.93], [0.34, 1.08], [0.285, 1.08], [0.285, 0.98], [0, 0.98]]),
    ring(0.323, 0.018, 0.87),
    ring(0.323, 0.016, 1.055),
  );
  // Four solid merlons leave readable openings between them.
  for (let index = 0; index < 4; index++) {
    const angle = index * Math.PI / 2;
    const merlon = new BoxGeometry(0.19, 0.19, 0.13, 2, 2, 1);
    merlon.translate(0, 1.15, 0.245);
    merlon.rotateY(angle);
    parts.push(merlon);
    const notch = new SphereGeometry(0.045, 20, 12);
    notch.scale(1.25, 0.45, 0.8);
    notch.translate(0, 1.245, 0.245);
    notch.rotateY(angle);
    parts.push(notch);
  }
  return merged(parts, 1.08);
}

function bishopGeometry(): BufferGeometry {
  const parts = base([]);
  stem(parts, 0.17, 0.79);
  parts.push(
    lathe([[0, 0.73], [0.22, 0.73], [0.27, 0.77], [0.28, 0.82], [0.245, 0.87], [0.18, 0.9], [0, 0.9]]),
    ring(0.25, 0.017, 0.8),
    // The mitre is pinched in front and back, with a raised central ridge.
    new SphereGeometry(0.225, 48, 32).scale(0.78, 1.12, 0.65).translate(0, 1.04, 0),
    new ConeGeometry(0.09, 0.27, 32).translate(0, 1.32, 0),
    new SphereGeometry(0.065, 24, 16).translate(0, 1.47, 0),
  );
  const slit = new BoxGeometry(0.045, 0.22, 0.035, 1, 4, 1);
  slit.rotateZ(-0.42);
  slit.translate(0, 1.07, 0.145);
  parts.push(slit);
  return merged(parts, 1.2);
}

function queenGeometry(): BufferGeometry {
  const parts = base([]);
  stem(parts, 0.19, 0.94);
  parts.push(
    lathe([[0, 0.86], [0.26, 0.86], [0.31, 0.9], [0.32, 0.96], [0.29, 1.01], [0.22, 1.04], [0, 1.04]]),
    ring(0.292, 0.018, 0.9),
    ring(0.292, 0.015, 1.015),
    // A flared crown with nine individually modelled pearls.
    lathe([[0, 1.02], [0.23, 1.02], [0.28, 1.07], [0.29, 1.13], [0.24, 1.16], [0.16, 1.13], [0, 1.12]]),
  );
  for (let index = 0; index < 9; index++) {
    const angle = index * Math.PI * 2 / 9;
    const pearl = new SphereGeometry(0.062, 24, 16);
    pearl.translate(Math.sin(angle) * 0.255, 1.205, Math.cos(angle) * 0.255);
    parts.push(pearl);
    const tip = new ConeGeometry(0.035, 0.12, 20);
    tip.translate(Math.sin(angle) * 0.255, 1.13, Math.cos(angle) * 0.255);
    parts.push(tip);
  }
  parts.push(
    new SphereGeometry(0.12, 32, 20).scale(1, 0.7, 1).translate(0, 1.14, 0),
    new SphereGeometry(0.075, 24, 16).translate(0, 1.29, 0),
  );
  return merged(parts, 1.3);
}

function kingGeometry(): BufferGeometry {
  const parts = base([]);
  stem(parts, 0.205, 1.03);
  parts.push(
    lathe([[0, 0.94], [0.28, 0.94], [0.33, 0.99], [0.34, 1.06], [0.3, 1.12], [0.21, 1.15], [0, 1.14]]),
    ring(0.31, 0.019, 0.985),
    ring(0.31, 0.016, 1.105),
    lathe([[0, 1.12], [0.22, 1.12], [0.25, 1.17], [0.22, 1.23], [0.14, 1.25], [0, 1.23]]),
    cylinder(0.105, 0.13, 0.22, 48).translate(0, 1.34, 0),
    new BoxGeometry(0.12, 0.36, 0.12, 2, 4, 2).translate(0, 1.59, 0),
    new BoxGeometry(0.38, 0.12, 0.12, 4, 2, 2).translate(0, 1.65, 0),
    new SphereGeometry(0.09, 24, 16).scale(1, 0.65, 1).translate(0, 1.77, 0),
  );
  return merged(parts, 1.5);
}

function knightGeometry(): BufferGeometry {
  const parts = base([]);
  // A shaped, bevelled neck rather than a flat silhouette.
  const outline = new Shape();
  outline.moveTo(-0.25, 0.16);
  outline.lineTo(0.25, 0.16);
  outline.lineTo(0.24, 0.42);
  outline.lineTo(0.17, 0.63);
  outline.lineTo(0.22, 0.82);
  outline.lineTo(0.34, 0.96);
  outline.lineTo(0.34, 1.13);
  outline.lineTo(0.23, 1.3);
  outline.lineTo(0.04, 1.37);
  outline.lineTo(-0.09, 1.29);
  outline.lineTo(-0.25, 1.16);
  outline.lineTo(-0.37, 1.02);
  outline.lineTo(-0.32, 0.9);
  outline.lineTo(-0.16, 0.84);
  outline.lineTo(-0.2, 0.64);
  outline.lineTo(-0.28, 0.43);
  outline.closePath();
  const neck = new ExtrudeGeometry(outline, {
    depth: 0.25,
    steps: 2,
    bevelEnabled: true,
    bevelThickness: 0.055,
    bevelSize: 0.045,
    bevelSegments: 4,
    curveSegments: 16,
  });
  neck.translate(0, 0, -0.125);
  parts.push(neck);
  // Mane ridges, muzzle planes and ears give the profile its carved depth.
  for (let index = 0; index < 5; index++) {
    const ridge = new BoxGeometry(0.075, 0.16, 0.34, 1, 2, 1);
    ridge.rotateZ(-0.38);
    ridge.translate(-0.19 - index * 0.014, 0.48 + index * 0.145, 0);
    parts.push(ridge);
  }
  const muzzle = new BoxGeometry(0.27, 0.18, 0.31, 3, 2, 2);
  muzzle.rotateZ(0.08);
  muzzle.translate(0.27, 1.075, 0);
  parts.push(muzzle);
  for (const side of [-1, 1]) {
    const nostril = new SphereGeometry(0.047, 20, 12);
    nostril.scale(0.7, 0.65, 1);
    nostril.translate(0.36, 1.09, side * 0.157);
    parts.push(nostril);
    const eye = new SphereGeometry(0.047, 24, 16);
    eye.scale(1, 0.75, 0.35);
    eye.translate(0.17, 1.19, side * 0.19);
    parts.push(eye);
    const ear = new ConeGeometry(0.07, 0.24, 20);
    ear.rotateZ(side * 0.18);
    ear.translate(-0.12 + side * 0.07, 1.35, side * 0.085);
    parts.push(ear);
  }
  // A collar ties the horse head to the circular base.
  parts.push(
    lathe([[0, 0.14], [0.3, 0.14], [0.33, 0.19], [0.3, 0.25], [0.24, 0.29], [0, 0.29]]),
    ring(0.305, 0.017, 0.19),
  );
  return merged(parts, 1.18);
}

/** Build six shared geometries; no per-piece allocations occur while moving. */
export function makePieceGeometries(): PieceGeometrySet {
  return {
    pawn: pawnGeometry(),
    rook: rookGeometry(),
    bishop: bishopGeometry(),
    queen: queenGeometry(),
    king: kingGeometry(),
    knight: knightGeometry(),
  };
}
