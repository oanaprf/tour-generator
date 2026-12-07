import sharp from "sharp";

/** How one wall photo sits in the room: its lens and where it points, found from its neighbours. */
export interface WallAlignment {
  /** Horizontal field of view of the photo, in degrees. */
  fov: number;
  /** Degrees the photo points right (+) or left (−) of its wall's centre. */
  yaw: number;
  /** Image row at eye level, 0 (top) to 1 (bottom). */
  horizon: number;
}

interface Grey {
  px: Float32Array;
  w: number;
  h: number;
}

interface PairFit {
  theta: number;
  dy: number;
  ncc: number;
}

/** Width the photos are compared at; corners only need coarse detail. */
const SIZE = 384;
/** Grid step, in pixels, of the points compared across an overlap. */
const STEP = 2;
const MIN_POINTS = 400;
/** Below this match on any corner, or this far off a full turn, the photos are not trusted. */
const MIN_NCC = 0.35;
const MAX_CLOSURE = 6;
const RAD = Math.PI / 180;

async function grey(data: Buffer): Promise<Grey> {
  const { data: raw, info } = await sharp(data, {
    limitInputPixels: 120_000_000,
  })
    .rotate()
    .resize({ width: SIZE })
    .greyscale()
    .blur(0.8)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { px: Float32Array.from(raw), w: info.width, h: info.height };
}

function bilinear(g: Grey, x: number, y: number) {
  const x0 = Math.floor(x),
    y0 = Math.floor(y);
  const fx = x - x0,
    fy = y - y0;
  const i = y0 * g.w + x0;
  return (
    (g.px[i] * (1 - fx) + g.px[i + 1] * fx) * (1 - fy) +
    (g.px[i + g.w] * (1 - fx) + g.px[i + g.w + 1] * fx) * fy
  );
}

/**
 * How well photo `b` (the next wall, turning right) matches photo `a` when `b` is turned `theta`
 * radians right of `a` and its eye level sits `dy` pixels higher. Normalised cross-correlation.
 */
function pairScore(a: Grey, b: Grey, f: number, theta: number, dy: number) {
  const cx = (b.w - 1) / 2,
    cy = (b.h - 1) / 2;
  const limit = Math.atan((a.w / 2 - 1.5) / f);
  let n = 0,
    sa = 0,
    sb = 0,
    sab = 0,
    saa = 0,
    sbb = 0;
  for (let x = 1; x < b.w * 0.6; x += STEP) {
    const an = Math.atan((x - cx) / f);
    const ak = an + theta;
    if (Math.abs(ak) >= limit) continue;
    const xa = cx + f * Math.tan(ak);
    const ratio = Math.cos(an) / Math.cos(ak);
    for (let y = 1; y < b.h - 1; y += STEP) {
      const ya = cy + dy - (cy - y) * ratio;
      if (ya < 0 || ya > a.h - 2) continue;
      const va = bilinear(a, xa, ya),
        vb = b.px[y * b.w + x];
      n++;
      sa += va;
      sb += vb;
      sab += va * vb;
      saa += va * va;
      sbb += vb * vb;
    }
  }
  if (n < MIN_POINTS) return -1;
  const cov = sab - (sa * sb) / n;
  const va = saa - (sa * sa) / n,
    vb = sbb - (sb * sb) / n;
  if (va < 1e-6 || vb < 1e-6) return -1;
  return cov / Math.sqrt(va * vb);
}

/** Best turn (and eye-level shift) between two neighbouring photos for one assumed lens. */
function fitPair(
  a: Grey,
  b: Grey,
  f: number,
  fov: number,
  around?: PairFit,
): PairFit {
  let best: PairFit = { theta: 0, dy: around?.dy ?? 0, ncc: -1 };
  const lo = around ? around.theta - 1.5 * RAD : 60 * RAD;
  const hi = around ? around.theta + 1.5 * RAD : Math.min(120, fov - 3) * RAD;
  const step = around ? 0.1 * RAD : 1 * RAD;
  for (let theta = lo; theta <= hi; theta += step) {
    const ncc = pairScore(a, b, f, theta, best.dy);
    if (ncc > best.ncc) best = { ...best, theta, ncc };
  }
  if (around) {
    // Then the eye-level shift, coarse to fine.
    for (const [range, step] of [
      [0.1, 0.01],
      [0.01, 0.002],
    ]) {
      const centre = best.dy;
      for (
        let dy = centre - range * a.h;
        dy <= centre + range * a.h;
        dy += step * a.h
      ) {
        const ncc = pairScore(a, b, f, best.theta, dy);
        if (ncc > best.ncc) best = { ...best, dy, ncc };
      }
    }
  }
  return best;
}

interface LensFit {
  fov: number;
  pairs: PairFit[];
  closure: number;
}

function fitLens(photos: Grey[], fov: number, around?: PairFit[]): LensFit {
  const f = photos[0].w / 2 / Math.tan((fov * RAD) / 2);
  const pairs = photos.map((a, k) =>
    fitPair(a, photos[(k + 1) % 4], f, fov, around?.[k]),
  );
  const closure = pairs.reduce((s, p) => s + p.theta, 0) / RAD - 360;
  return { fov, pairs, closure };
}

const trusted = (l: LensFit) => l.pairs.every((p) => p.ncc >= MIN_NCC);

/**
 * Works out the lens and direction of four wall photos, taken from the middle of a room turning
 * right, by matching each pair of neighbours where they overlap; the four turns must add up to a
 * full circle. Null when the photos do not overlap or do not match well enough to trust.
 */
export async function alignWalls(
  photos: Buffer[],
): Promise<WallAlignment[] | null> {
  if (photos.length !== 4) throw new Error("Give exactly 4 wall photos");
  const greys = await Promise.all(photos.map(grey));
  if (greys.some((g) => Math.abs(g.h / g.w - greys[0].h / greys[0].w) > 0.01))
    return null;

  // Coarse: for each lens, the best turns; the right lens is the one whose turns close the circle.
  const coarse: LensFit[] = [];
  for (let fov = 70; fov <= 130; fov += 2) coarse.push(fitLens(greys, fov));
  const usable = coarse.filter(trusted);
  if (!usable.length) return null;
  const start = usable.reduce((a, b) =>
    Math.abs(b.closure) < Math.abs(a.closure) ? b : a,
  );

  // Fine: refine turns and eye levels near that lens.
  let best: LensFit | null = null;
  for (let fov = start.fov - 2; fov <= start.fov + 2; fov += 0.25) {
    const fit = fitLens(greys, fov, start.pairs);
    if (
      trusted(fit) &&
      (!best || Math.abs(fit.closure) < Math.abs(best.closure))
    )
      best = fit;
  }
  if (!best || Math.abs(best.closure) > MAX_CLOSURE) return null;

  // Spread what is left of the closure evenly, then centre the photos on their walls.
  const turn = best.pairs.map((p) => p.theta / RAD - best.closure / 4);
  const heading = [0];
  for (let k = 0; k < 3; k++) heading.push(heading[k] + turn[k]);
  const offsets = heading.map((h, k) => h - 90 * k);
  const meanOffset = offsets.reduce((s, o) => s + o, 0) / 4;

  const h = greys[0].h;
  const drift = best.pairs.reduce((s, p) => s + p.dy, 0) / 4;
  const rows = [0];
  for (let k = 0; k < 3; k++) rows.push(rows[k] - (best.pairs[k].dy - drift));
  const meanRow = rows.reduce((s, r) => s + r, 0) / 4;

  return offsets.map((o, k) => ({
    fov: Math.round(best.fov * 100) / 100,
    yaw: Math.round((o - meanOffset) * 100) / 100,
    horizon: Math.round((0.5 + (rows[k] - meanRow) / h) * 1000) / 1000,
  }));
}
