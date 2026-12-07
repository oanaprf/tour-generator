import sharp from "sharp";
import { alignWalls } from "./align";
import { seamBlend, type Band } from "./seam";

/**
 * The wide 360° strip the tour viewer plays: all the way round, 108° tall (54° above and below
 * the horizon), equirectangular, 10:3, horizon on the middle row, centre column at yaw 0.
 */
export const STRIP = {
  /** Vertical coverage as a multiple of 180°: 108° / 180°. */
  latScale: 0.6,
  /** Degrees above and below the horizon. */
  halfHeight: 54,
  /** Height = width × 0.3 (360° ÷ 108° = 10:3). */
  ratio: 0.3,
  /** Widths the site serves; the master is the largest of them the photos can fill. */
  widths: [2048, 4096, 8192],
  /** The projection to set on a photo that uses the strip. */
  projection: {
    kind: "equirectangular" as const,
    latScale: 0.6,
    horizon: 0.5,
    maxFov: 108,
    maxPitch: 0,
  },
};

export interface WallInput {
  /** A straight-on photo of the wall from the centre of the room. */
  data: Buffer;
  /** Where the wall's left and right corners sit across the image, 0 to 1. Default [0, 1]. */
  span?: [number, number];
  /** Image row at eye level, 0 (top) to 1 (bottom). Default 0.5. */
  horizon?: number;
  /** Horizontal field of view in degrees. When set, it places the photo instead of `span`. */
  fov?: number;
  /** With `fov`: degrees the photo points right (+) or left (−) of its wall's centre. */
  yaw?: number;
}

export interface StitchOptions {
  /** Width of the strip, a power of two. Default: 8192 when the photos have the detail for it, else 4096. */
  width?: number;
  /**
   * Where neighbouring photos overlap, join them along the cut where they agree best, blended per
   * level of detail, instead of a short cross-fade. Default true.
   */
  seams?: boolean;
  /**
   * Work out each photo's lens and aim from where neighbours overlap (see alignWalls), when no
   * wall gives `span` or `fov`. Default true.
   */
  align?: boolean;
}

export interface Strip {
  /** PNG, sRGB, 8-bit, no alpha. */
  data: Buffer;
  width: number;
  height: number;
}

interface Wall {
  px: Uint8Array;
  w: number;
  h: number;
  /** Column of the wall's centre and pixels per unit of tan(angle), across and down. */
  cx: number;
  cy: number;
  f: number;
  /** Radians the photo points right of its wall's centre. */
  yaw: number;
  /** Per-channel colour at the top and bottom edge of each column, blurred along the edge. */
  top: Float32Array;
  bottom: Float32Array;
}

const QUARTER = Math.PI / 4;
const HALF = Math.PI / 2;
/** Angle before a corner over which a wall cross-fades into the next one where both cover it. */
const BLEND = 0.12;
/** Widest a corner's cut-and-blend band reaches either side of the corner, and its least width. */
const BAND_REACH = (20 * Math.PI) / 180;
const MIN_BAND = (2 * Math.PI) / 180;
/** Kept off each photo's very edge, where resampling has nothing beyond it. */
const EDGE_MARGIN = (0.5 * Math.PI) / 180;
/** Bands at the top and bottom of each photo that stand for the ceiling and floor colour. */
const EDGE_BAND = 0.03;

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Mean colour of rows [y0, y1) per column, then blurred along the row by `radius` columns. */
function edgeColours(px: Uint8Array, w: number, y0: number, y1: number, radius: number) {
  const sums = new Float32Array(w * 3);
  for (let y = y0; y < y1; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      sums[x * 3] += px[i];
      sums[x * 3 + 1] += px[i + 1];
      sums[x * 3 + 2] += px[i + 2];
    }
  const n = Math.max(1, y1 - y0);
  const out = new Float32Array(w * 3);
  for (let c = 0; c < 3; c++) {
    // Running box blur, clamped at the ends.
    let acc = 0;
    const at = (x: number) => sums[Math.min(w - 1, Math.max(0, x)) * 3 + c] / n;
    for (let x = -radius; x <= radius; x++) acc += at(x);
    for (let x = 0; x < w; x++) {
      out[x * 3 + c] = acc / (2 * radius + 1);
      acc += at(x + radius + 1) - at(x - radius);
    }
  }
  return out;
}

const mean = (cols: Float32Array) => {
  const m = [0, 0, 0];
  const n = cols.length / 3;
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) m[c] += cols[i * 3 + c] / n;
  return m;
};

/**
 * Samples wall k's photo looking `phi` radians right of its centre and `rise` up per unit of
 * horizontal distance (tan of the pitch). Returns false when that direction is off the photo's
 * sides; above or below the photo it continues into the ceiling or floor colour, the way the
 * box room viewer draws it.
 */
function sample(
  wall: Wall,
  tanPhi: number,
  secPhi: number,
  rise: number,
  plain: { ceiling: number[]; floor: number[] },
  out: Float32Array,
): boolean {
  const x = wall.cx + tanPhi * wall.f;
  if (x < -0.5 || x > wall.w - 0.5) return false;
  const y = wall.cy - rise * secPhi * wall.f;
  const { px, w, h } = wall;
  const xc = Math.min(w - 1, Math.max(0, x));
  if (y >= 0 && y <= h - 1) {
    const x0 = Math.min(w - 2, Math.floor(xc)),
      y0 = Math.min(h - 2, Math.floor(y));
    const fx = xc - x0,
      fy = y - y0;
    const i00 = (y0 * w + x0) * 3,
      i10 = i00 + 3,
      i01 = i00 + w * 3,
      i11 = i01 + 3;
    for (let c = 0; c < 3; c++)
      out[c] =
        (px[i00 + c] * (1 - fx) + px[i10 + c] * fx) * (1 - fy) +
        (px[i01 + c] * (1 - fx) + px[i11 + c] * fx) * fy;
    return true;
  }
  const above = y < 0;
  // How far past the photo's edge, as a fraction of its height, as in the box viewer.
  const beyond = (above ? -y : y - (h - 1)) / h;
  const edge = above ? wall.top : wall.bottom;
  const col = Math.round(xc) * 3;
  const flat = above ? plain.ceiling : plain.floor;
  const t = smoothstep(0, 0.2, beyond);
  const far = Math.min(1, beyond);
  const shade = above ? 1 - far * 0.06 : 1 - far * 0.22;
  for (let c = 0; c < 3; c++) out[c] = (edge[col + c] * (1 - t) + flat[c] * t) * shade;
  return true;
}

/** Centre column, pixels per unit of tan(angle) and aim of a photo `width` pixels wide. */
function lens(wall: WallInput, width: number) {
  if (wall.fov != null) {
    const f = width / 2 / Math.tan((wall.fov * Math.PI) / 360);
    return { cx: width / 2, f, yaw: ((wall.yaw ?? 0) * Math.PI) / 180 };
  }
  const [s0, s1] = wall.span ?? [0, 1];
  return { cx: ((s0 + s1) / 2) * width, f: ((s1 - s0) / 2) * width, yaw: 0 };
}

/** An angle brought into [−π, π). */
const wrap = (a: number) => a - 2 * Math.PI * Math.floor((a + Math.PI) / (2 * Math.PI));

const clampGain = (g: number) => Math.min(1.33, Math.max(0.75, g));

/**
 * Projects four straight-on wall photos, taken from the centre of the room turning right, onto
 * one wide 360° strip (see STRIP). Wall 1's centre is the centre column. Each photo is placed by
 * the room's geometry, so straight lines stay straight in the viewer, neighbouring walls
 * cross-fade where both photos reach past the corner, their exposure is evened out across each
 * corner, and the parts above and below the photos run into the ceiling and floor colour.
 * The left and right edges meet in the middle of wall 3, so the seam is invisible.
 */
export async function wallsToStrip(input: WallInput[], options: StitchOptions = {}): Promise<Strip> {
  if (input.length !== 4) throw new Error("Give exactly 4 wall photos");
  const placed = input.some((w) => w.span || w.fov != null);
  const aligned =
    options.align !== false && !placed ? await alignWalls(input.map((w) => w.data)) : null;
  const walls = aligned
    ? input.map((w, k) => ({
        ...w,
        fov: aligned[k].fov,
        yaw: aligned[k].yaw,
        horizon: w.horizon ?? aligned[k].horizon,
      }))
    : input;
  const metas = await Promise.all(
    walls.map((w) => sharp(w.data, { limitInputPixels: 120_000_000 }).rotate().metadata()),
  );
  // Pixels per radian at the centre of each wall: the detail the photo carries.
  const density = walls.map(
    (wall, k) => lens(wall, metas[k].autoOrient?.width ?? metas[k].width ?? 1).f,
  );
  const W =
    options.width ??
    (Math.min(...density) * 2 * Math.PI >= 6144 ? 8192 : 4096);
  if (W & (W - 1)) throw new Error("The strip width must be a power of two");
  const H = Math.round(W * STRIP.ratio);
  const target = W / (2 * Math.PI);

  // Decode each photo, shrinking it to about the strip's detail so sampling does not alias.
  const decoded: Wall[] = await Promise.all(
    walls.map(async (wall, k) => {
      const horizon = wall.horizon ?? 0.5;
      const scale = Math.min(1, (target * 1.25) / density[k]);
      let image = sharp(wall.data, { limitInputPixels: 120_000_000 })
        .rotate()
        .toColourspace("srgb")
        .removeAlpha();
      const width = metas[k].autoOrient?.width ?? metas[k].width ?? 1;
      if (scale < 1) image = image.resize({ width: Math.max(2, Math.round(width * scale)) });
      const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
      const px = new Uint8Array(data.buffer, data.byteOffset, data.length);
      const w = info.width,
        h = info.height;
      const band = Math.max(1, Math.round(h * EDGE_BAND));
      const radius = Math.max(2, Math.round(w * 0.03));
      const { cx, f, yaw } = lens(wall, w);
      return {
        px,
        w,
        h,
        cx: cx - 0.5,
        cy: horizon * h - 0.5,
        f,
        yaw,
        top: edgeColours(px, w, 0, band, radius),
        bottom: edgeColours(px, w, h - band, h, radius),
      };
    }),
  );
  const average = (key: "top" | "bottom") => {
    const ms = decoded.map((d) => mean(d[key]));
    return [0, 1, 2].map((c) => ms.reduce((s, m) => s + m[c], 0) / ms.length);
  };
  const plain = { ceiling: average("top"), floor: average("bottom") };

  // Exposure at each corner: the mean colour just inside it on either side, over the rows both
  // photos cover. Each side is scaled to meet halfway.
  const tmp = new Float32Array(3);
  const cornerMean = (wall: Wall, wallPhi: number) => {
    const m = [0, 0, 0];
    let n = 0;
    const phi = wallPhi - wall.yaw;
    for (let i = 0; i <= 40; i++) {
      const rise = -0.35 + (i / 40) * 0.7;
      const t = Math.tan(phi),
        s = 1 / Math.cos(phi);
      const y = wall.cy - rise * s * wall.f;
      if (y < 0 || y > wall.h - 1) continue;
      if (!sample(wall, t, s, rise, plain, tmp)) continue;
      for (let c = 0; c < 3; c++) m[c] += tmp[c];
      n++;
    }
    return n ? m.map((v) => v / n) : null;
  };
  const inset = QUARTER - 0.03;
  const gains = decoded.map(() => ({ left: [1, 1, 1], right: [1, 1, 1] }));
  for (let k = 0; k < 4; k++) {
    const next = (k + 1) % 4;
    const a = cornerMean(decoded[k], inset),
      b = cornerMean(decoded[next], -inset);
    if (!a || !b) continue;
    for (let c = 0; c < 3; c++) {
      const meet = (a[c] + b[c]) / 2;
      gains[k].right[c] = clampGain(meet / Math.max(1, a[c]));
      gains[next].left[c] = clampGain(meet / Math.max(1, b[c]));
    }
  }

  // The middle of each photo stays as shot; towards each corner its exposure eases to meet the
  // neighbouring wall's.
  const gainAt = (k: number, phi: number, c: number) => {
    const g = phi > 0 ? gains[k].right[c] : gains[k].left[c];
    return 1 + (g - 1) * smoothstep(QUARTER * 0.25, QUARTER, Math.abs(phi));
  };

  // Where each pair of neighbours overlaps, in the left wall's angles: those corners are joined
  // by a cut instead of the cross-fade.
  const reach = decoded.map((d) => ({
    left: Math.atan((-0.5 - d.cx) / d.f) + d.yaw,
    right: Math.atan((d.w - 0.5 - d.cx) / d.f) + d.yaw,
  }));
  const bands = [0, 1, 2, 3].map((j) => {
    if (options.seams === false) return null;
    const n = (j + 1) % 4;
    const a0 = Math.max(QUARTER - BAND_REACH, reach[n].left + HALF + EDGE_MARGIN);
    const a1 = Math.min(QUARTER + BAND_REACH, reach[j].right - EDGE_MARGIN);
    if (a1 - a0 < MIN_BAND) return null;
    const column = (a: number) => {
      const lon = wrap(j * HALF + a);
      return (lon / (2 * Math.PI) + 0.5) * W - 0.5;
    };
    const x0 = Math.ceil(column(a0)),
      x1 = Math.floor(column(a1)) + 1;
    return x1 - x0 >= 8 ? { j, n, x0, x1 } : null;
  });

  // Per column: which wall, the angle from its centre, and the gain there.
  const colWall = new Int8Array(W);
  const colTan = new Float64Array(W);
  const colSec = new Float64Array(W);
  const colFade = new Float32Array(W);
  const colGain = new Float32Array(W * 3);
  for (let x = 0; x < W; x++) {
    const lon = ((x + 0.5) / W - 0.5) * 2 * Math.PI;
    const q = Math.floor(lon / HALF + 0.5);
    const phi = lon - q * HALF;
    const k = ((q % 4) + 4) % 4;
    colWall[x] = k;
    colTan[x] = Math.tan(phi - decoded[k].yaw);
    colSec[x] = 1 / Math.cos(phi - decoded[k].yaw);
    const corner = phi > 0 ? k : (k + 3) % 4;
    colFade[x] = bands[corner] ? 0 : 0.5 * smoothstep(QUARTER - BLEND, QUARTER, Math.abs(phi));
    for (let c = 0; c < 3; c++) colGain[x * 3 + c] = gainAt(k, phi, c);
  }

  // Clamped on write: a Buffer would wrap 256 round to 0.
  const out = new Uint8ClampedArray(W * H * 3);
  const a = new Float32Array(3),
    b = new Float32Array(3);
  const halfHeight = (STRIP.halfHeight * Math.PI) / 180;
  for (let y = 0; y < H; y++) {
    const lat = (0.5 - (y + 0.5) / H) * 2 * halfHeight;
    const rise = Math.tan(lat);
    for (let x = 0; x < W; x++) {
      const k = colWall[x];
      const i = (y * W + x) * 3;
      const own = sample(decoded[k], colTan[x], colSec[x], rise, plain, a);
      if (own) for (let c = 0; c < 3; c++) a[c] *= colGain[x * 3 + c];
      const fade = colFade[x];
      let mixed = false;
      if (fade > 0 || !own) {
        // Near a corner, blend in the neighbouring wall's view where its photo reaches.
        const lon = ((x + 0.5) / W - 0.5) * 2 * Math.PI;
        const phi = lon - Math.floor(lon / HALF + 0.5) * HALF;
        const side = phi > 0 ? 1 : -1;
        const n = (k + side + 4) % 4;
        const nphi = phi - side * HALF;
        const aim = nphi - decoded[n].yaw;
        if (sample(decoded[n], Math.tan(aim), 1 / Math.cos(aim), rise, plain, b)) {
          for (let c = 0; c < 3; c++) b[c] *= gainAt(n, nphi, c);
          const t = own ? fade : 1;
          for (let c = 0; c < 3; c++) out[i + c] = Math.round(a[c] * (1 - t) + b[c] * t);
          mixed = true;
        }
      }
      if (mixed) continue;
      if (own) for (let c = 0; c < 3; c++) out[i + c] = Math.round(a[c]);
      else {
        // Neither photo reaches this direction (a photo narrower than its wall): the plain
        // ceiling, wall or floor colour, so there is no hole.
        const flat = rise > 0.25 ? plain.ceiling : rise < -0.25 ? plain.floor : [
          (plain.ceiling[0] + plain.floor[0]) / 2,
          (plain.ceiling[1] + plain.floor[1]) / 2,
          (plain.ceiling[2] + plain.floor[2]) / 2,
        ];
        for (let c = 0; c < 3; c++) out[i + c] = Math.round(flat[c]);
      }
    }
  }

  // Each overlapping corner: both photos rendered over the band, joined along the best cut.
  for (const band of bands) {
    if (!band) continue;
    const { j, n, x0, x1 } = band;
    const bw = x1 - x0;
    const left: Band = { w: bw, h: H, px: new Float32Array(bw * H * 3) };
    const right: Band = { w: bw, h: H, px: new Float32Array(bw * H * 3) };
    for (let bx = 0; bx < bw; bx++) {
      const lon = ((x0 + bx + 0.5) / W - 0.5) * 2 * Math.PI;
      const pj = wrap(lon - j * HALF),
        pn = pj - HALF;
      const tj = Math.tan(pj - decoded[j].yaw),
        sj = 1 / Math.cos(pj - decoded[j].yaw);
      const tn = Math.tan(pn - decoded[n].yaw),
        sn = 1 / Math.cos(pn - decoded[n].yaw);
      for (let y = 0; y < H; y++) {
        const rise = Math.tan((0.5 - (y + 0.5) / H) * 2 * halfHeight);
        const hasA = sample(decoded[j], tj, sj, rise, plain, a);
        const hasB = sample(decoded[n], tn, sn, rise, plain, b);
        const i = (y * bw + bx) * 3;
        for (let c = 0; c < 3; c++) {
          const va = a[c] * gainAt(j, pj, c),
            vb = b[c] * gainAt(n, pn, c);
          left.px[i + c] = hasA ? va : vb;
          right.px[i + c] = hasB ? vb : va;
        }
      }
    }
    const joined = seamBlend(left, right);
    for (let y = 0; y < H; y++)
      for (let bx = 0; bx < bw; bx++)
        for (let c = 0; c < 3; c++)
          out[(y * W + x0 + bx) * 3 + c] = Math.round(joined.px[(y * bw + bx) * 3 + c]);
  }

  const data = await sharp(Buffer.from(out.buffer), { raw: { width: W, height: H, channels: 3 } })
    .withIccProfile("srgb")
    .png({ compressionLevel: 3 })
    .toBuffer();
  return { data, width: W, height: H };
}

/**
 * The projection for an uploaded panorama, from its shape: a 2:1 image covers 180° vertically,
 * a 10:3 strip 108°, horizon on the middle row either way.
 */
export function projectionForPanorama(width: number, height: number) {
  const latScale = Math.min(1, (2 * height) / width);
  if (latScale > 0.98) return { kind: "equirectangular" as const };
  const degrees = Math.round(latScale * 180);
  return {
    kind: "equirectangular" as const,
    latScale: Math.round(latScale * 1000) / 1000,
    horizon: 0.5,
    maxFov: Math.min(degrees, 108),
    maxPitch: 0,
  };
}
