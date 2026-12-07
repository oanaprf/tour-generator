/**
 * Joining two overlapping views of the same corner: a cut along the line where they agree best,
 * then a blend per level of detail, so nothing shows twice and the join is not visible.
 * Images are RGB, Float32, row-major, `w × h`.
 */

export interface Band {
  w: number;
  h: number;
  /** RGB per pixel, 0 to 255. */
  px: Float32Array;
}

/** Most levels of detail blended; the coarsest spreads colour over about 2^LEVELS pixels. */
const LEVELS = 6;
/** Extra cost of a diagonal step, so the cut runs straight through plain areas. */
const TURN = 6;

/**
 * Column of the cut on each row: the cheapest top-to-bottom path through where `a` and `b`
 * differ, moving at most one column per row. It avoids differences and edges, keeps clear of
 * the band's sides, and leans towards the middle column when it can.
 */
export function findSeam(a: Band, b: Band, margin = 0): Int32Array {
  const { w, h } = a;
  const cost = new Float32Array(w * h);
  const lum = (p: Float32Array, i: number) => p[i * 3] * 0.3 + p[i * 3 + 1] * 0.59 + p[i * 3 + 2] * 0.11;
  const keep = Math.min(margin, Math.floor((w - 1) / 2));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let d = 0;
      for (let c = 0; c < 3; c++) d += Math.abs(a.px[i * 3 + c] - b.px[i * 3 + c]);
      // Crossing an edge in either image shows as a step even where the images agree.
      const r = x + 1 < w ? i + 1 : i,
        u = y + 1 < h ? i + w : i;
      const edge =
        Math.abs(lum(a.px, r) - lum(a.px, i)) +
        Math.abs(lum(a.px, u) - lum(a.px, i)) +
        Math.abs(lum(b.px, r) - lum(b.px, i)) +
        Math.abs(lum(b.px, u) - lum(b.px, i));
      const lean = (Math.abs(x - (w - 1) / 2) / w) * 4;
      cost[i] = d + 0.5 * edge + lean + (x < keep || x >= w - keep ? 1e6 : 0);
    }
  // Cumulative cost, then walk back up from the cheapest bottom cell.
  const acc = new Float32Array(cost);
  for (let y = 1; y < h; y++)
    for (let x = 0; x < w; x++) {
      const above = (y - 1) * w;
      let m = acc[above + x];
      if (x > 0) m = Math.min(m, acc[above + x - 1] + TURN);
      if (x + 1 < w) m = Math.min(m, acc[above + x + 1] + TURN);
      acc[y * w + x] += m;
    }
  const seam = new Int32Array(h);
  let best = 0;
  for (let x = 1; x < w; x++) if (acc[(h - 1) * w + x] < acc[(h - 1) * w + best]) best = x;
  seam[h - 1] = best;
  for (let y = h - 2; y >= 0; y--) {
    const x = seam[y + 1];
    let pick = x;
    for (const nx of [x - 1, x + 1])
      if (nx >= 0 && nx < w && acc[y * w + nx] + TURN < acc[y * w + pick]) pick = nx;
    seam[y] = pick;
  }
  return seam;
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** Blurs with [1 4 6 4 1] / 16 and keeps every second pixel each way. */
function down(src: Float32Array, w: number, h: number, ch: number) {
  const W = Math.ceil(w / 2),
    H = Math.ceil(h / 2);
  const k = [1, 4, 6, 4, 1];
  const tmp = new Float32Array(W * h * ch);
  for (let y = 0; y < h; y++)
    for (let X = 0; X < W; X++)
      for (let c = 0; c < ch; c++) {
        let s = 0;
        for (let t = -2; t <= 2; t++) {
          const x = Math.min(w - 1, Math.max(0, 2 * X + t));
          s += k[t + 2] * src[(y * w + x) * ch + c];
        }
        tmp[(y * W + X) * ch + c] = s / 16;
      }
  const out = new Float32Array(W * H * ch);
  for (let Y = 0; Y < H; Y++)
    for (let X = 0; X < W; X++)
      for (let c = 0; c < ch; c++) {
        let s = 0;
        for (let t = -2; t <= 2; t++) {
          const y = Math.min(h - 1, Math.max(0, 2 * Y + t));
          s += k[t + 2] * tmp[(y * W + X) * ch + c];
        }
        out[(Y * W + X) * ch + c] = s / 16;
      }
  return { px: out, w: W, h: H };
}

/** Bilinear enlargement of a `w × h` level back to `W × H`. */
function up(src: Float32Array, w: number, h: number, W: number, H: number, ch: number) {
  const out = new Float32Array(W * H * ch);
  for (let Y = 0; Y < H; Y++) {
    const y = Math.min(h - 1, Math.max(0, (Y + 0.5) / 2 - 0.5));
    const y0 = Math.min(h - 1, Math.floor(y)),
      y1 = Math.min(h - 1, y0 + 1),
      fy = y - y0;
    for (let X = 0; X < W; X++) {
      const x = Math.min(w - 1, Math.max(0, (X + 0.5) / 2 - 0.5));
      const x0 = Math.min(w - 1, Math.floor(x)),
        x1 = Math.min(w - 1, x0 + 1),
        fx = x - x0;
      for (let c = 0; c < ch; c++) {
        const v =
          (src[(y0 * w + x0) * ch + c] * (1 - fx) + src[(y0 * w + x1) * ch + c] * fx) * (1 - fy) +
          (src[(y1 * w + x0) * ch + c] * (1 - fx) + src[(y1 * w + x1) * ch + c] * fx) * fy;
        out[(Y * W + X) * ch + c] = v;
      }
    }
  }
  return out;
}

/**
 * Joins `a` (left) and `b` (right) along `seam`: fine detail switches at the cut so nothing is
 * doubled, while colour and light blend over a wide area so there is no step.
 */
export function blendAlong(a: Band, b: Band, seam: Int32Array, levels = LEVELS): Band {
  const { w, h } = a;
  const n = Math.max(1, Math.min(levels, Math.floor(Math.log2(Math.min(w, h) / 4))));
  const mask = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) mask[y * w + x] = x < seam[y] ? 1 : x === seam[y] ? 0.5 : 0;

  // Gaussian levels of both images and the mask.
  const ga = [{ px: a.px, w, h }],
    gb = [{ px: b.px, w, h }],
    gm = [{ px: mask, w, h }];
  for (let l = 0; l < n; l++) {
    const p = ga[l];
    ga.push(down(p.px, p.w, p.h, 3));
    gb.push(down(gb[l].px, p.w, p.h, 3));
    gm.push(down(gm[l].px, p.w, p.h, 1));
  }
  // Coarsest level blended as is, then each finer level's detail added back.
  const top = ga[n];
  let img = new Float32Array(top.w * top.h * 3);
  for (let i = 0; i < top.w * top.h; i++)
    for (let c = 0; c < 3; c++) {
      const m = gm[n].px[i];
      img[i * 3 + c] = ga[n].px[i * 3 + c] * m + gb[n].px[i * 3 + c] * (1 - m);
    }
  for (let l = n - 1; l >= 0; l--) {
    const { w: W, h: H } = ga[l];
    const below = ga[l + 1];
    const upA = up(ga[l + 1].px, below.w, below.h, W, H, 3);
    const upB = up(gb[l + 1].px, below.w, below.h, W, H, 3);
    const next = up(img, below.w, below.h, W, H, 3);
    for (let i = 0; i < W * H; i++) {
      const m = gm[l].px[i];
      for (let c = 0; c < 3; c++) {
        const j = i * 3 + c;
        next[j] += (ga[l].px[j] - upA[j]) * m + (gb[l].px[j] - upB[j]) * (1 - m);
      }
    }
    img = next;
  }
  return { w, h, px: img };
}

/**
 * Evens out the photos' colour across the band: per row, the typical difference between them
 * (a median, so one object seen by only one photo does not count) is shared out gradually, so
 * the left side stays as the left photo, the right side as the right one, and they agree between.
 */
export function matchColour(a: Band, b: Band): [Band, Band] {
  const { w, h } = a;
  const diff = new Float32Array(h * 3);
  const column = new Float32Array(w);
  for (let y = 0; y < h; y++)
    for (let c = 0; c < 3; c++) {
      for (let x = 0; x < w; x++) column[x] = a.px[(y * w + x) * 3 + c] - b.px[(y * w + x) * 3 + c];
      column.sort();
      diff[y * 3 + c] = column[w >> 1];
    }
  // Smoothed down the band, so the correction has no detail of its own.
  const radius = Math.max(2, Math.round(h / 40));
  const even = new Float32Array(h * 3);
  for (let y = 0; y < h; y++)
    for (let c = 0; c < 3; c++) {
      let sum = 0,
        n = 0;
      for (let t = Math.max(0, y - radius); t <= Math.min(h - 1, y + radius); t++) {
        sum += diff[t * 3 + c];
        n++;
      }
      even[y * 3 + c] = sum / n;
    }
  const left = new Float32Array(a.px),
    right = new Float32Array(b.px);
  for (let x = 0; x < w; x++) {
    const r = smooth(w > 1 ? x / (w - 1) : 0.5);
    for (let y = 0; y < h; y++)
      for (let c = 0; c < 3; c++) {
        const i = (y * w + x) * 3 + c,
          d = even[y * 3 + c];
        left[i] -= r * d;
        right[i] += (1 - r) * d;
      }
  }
  return [
    { w, h, px: left },
    { w, h, px: right },
  ];
}

/** Colour evened out, the cut, then the blend; margin keeps the cut clear of the sides. */
export function seamBlend(a: Band, b: Band): Band {
  const [left, right] = matchColour(a, b);
  const levels = Math.max(1, Math.min(LEVELS, Math.floor(Math.log2(Math.min(a.w, a.h) / 4))));
  const margin = Math.min(Math.floor(a.w / 4), 2 ** levels);
  return blendAlong(left, right, findSeam(left, right, margin), levels);
}
