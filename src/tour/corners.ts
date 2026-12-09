import sharp from "sharp";

/** Width the photo is searched at; a corner line only needs coarse detail. */
const SIZE = 512;
/** Rows searched, as a share of the height: away from ceiling and floor clutter. */
const TOP = 0.15;
const BOTTOM = 0.85;
/** How far in from each side a corner is looked for, as a share of the width. */
const REACH = 0.35;
/** Tilts tried, in degrees, for a phone held slightly crooked. */
const TILTS = [-3, -2, -1, 0, 1, 2, 3];
/** Least edge strength (Sobel, 0–255 grey) for a row to count as on the line. */
const EDGE = 16;
/** Least share of searched rows a line must run through to be taken as a corner. */
const MIN_SCORE = 0.5;

/**
 * Where a wall photo's left and right corners sit across it, 0 to 1, from the longest clear
 * vertical line near each side. A side with no clear line stays at 0 or 1; null when neither has one.
 */
export async function findCorners(photo: Buffer): Promise<[number, number] | null> {
  const { data, info } = await sharp(photo, { limitInputPixels: 120_000_000 })
    .rotate()
    .resize({ width: SIZE })
    .greyscale()
    .blur(1)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width,
    h = info.height;
  const px = (x: number, y: number) => data[y * w + x];

  // A pixel is on a vertical line when its edge is strong and runs up and down, not across.
  const vertical = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const gx =
        px(x + 1, y - 1) + 2 * px(x + 1, y) + px(x + 1, y + 1) -
        px(x - 1, y - 1) - 2 * px(x - 1, y) - px(x - 1, y + 1);
      const gy =
        px(x - 1, y + 1) + 2 * px(x, y + 1) + px(x + 1, y + 1) -
        px(x - 1, y - 1) - 2 * px(x, y - 1) - px(x + 1, y - 1);
      if (Math.abs(gx) > EDGE && Math.abs(gx) > 2 * Math.abs(gy)) vertical[y * w + x] = 1;
    }

  const y0 = Math.round(h * TOP),
    y1 = Math.round(h * BOTTOM);
  const mid = h / 2;
  // Share of rows a line through column x0 (at mid-height), tilted `tilt`, runs along an edge.
  const score = (x0: number, slope: number) => {
    let hits = 0;
    for (let y = y0; y < y1; y++) {
      const x = Math.round(x0 + (y - mid) * slope);
      if (x < 2 || x > w - 3) continue;
      const i = y * w + x;
      if (vertical[i] || vertical[i - 1] || vertical[i + 1]) hits++;
    }
    return hits / (y1 - y0);
  };
  const best = (from: number, to: number) => {
    let found = { x: -1, score: 0 };
    for (let x = from; x <= to; x++)
      for (const t of TILTS) {
        const s = score(x, Math.tan((t * Math.PI) / 180));
        if (s > found.score) found = { x, score: s };
      }
    return found.score >= MIN_SCORE ? (found.x + 0.5) / w : null;
  };

  const left = best(2, Math.floor(w * REACH));
  const right = best(Math.ceil(w * (1 - REACH)), w - 3);
  if (left == null && right == null) return null;
  return [left ?? 0, right ?? 1];
}
