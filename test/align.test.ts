import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import sharp from "sharp";
import { alignWalls, createTour, wallsToStrip } from "../src";

/** A straight-on photo cut from a panorama covering 360° × 90°, as a phone would take it. */
async function shoot(
  pano: { px: Buffer; w: number; h: number },
  {
    fov,
    yaw,
    horizon,
    width = 800,
    height = 500,
  }: {
    fov: number;
    yaw: number;
    horizon: number;
    width?: number;
    height?: number;
  },
) {
  const out = Buffer.alloc(width * height * 3);
  const f = width / 2 / Math.tan((fov * Math.PI) / 360);
  const cx = (width - 1) / 2,
    cy = horizon * height - 0.5;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const X = (x - cx) / f,
        Y = (cy - y) / f;
      const lon = (yaw * Math.PI) / 180 + Math.atan(X);
      const lat = Math.atan(Y / Math.hypot(X, 1));
      const u = (((lon / (2 * Math.PI) + 0.5) % 1) + 1) % 1;
      const v = Math.min(1, Math.max(0, 0.5 - lat / (Math.PI / 2)));
      const sx = Math.min(pano.w - 1, Math.floor(u * pano.w)),
        sy = Math.min(pano.h - 1, Math.floor(v * pano.h));
      pano.px.copy(
        out,
        (y * width + x) * 3,
        (sy * pano.w + sx) * 3,
        (sy * pano.w + sx) * 3 + 3,
      );
    }
  return sharp(out, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function loft() {
  const { data, info } = await sharp(
    await readFile(new URL("./fixtures/loft-360.webp", import.meta.url)),
  )
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { px: data, w: info.width, h: info.height };
}

const SHOTS = [
  { yaw: 3, horizon: 0.5 },
  { yaw: 90 - 4, horizon: 0.53 },
  { yaw: 180 + 2, horizon: 0.48 },
  { yaw: 270 + 5, horizon: 0.51 },
];

test("finds the lens and aim of four overlapping wall photos", async () => {
  const pano = await loft();
  const fov = 104;
  const photos = await Promise.all(
    SHOTS.map((s) => shoot(pano, { fov, ...s })),
  );
  const found = await alignWalls(photos);
  assert.ok(found, "aligned");
  const meanYaw = SHOTS.reduce((s, x, k) => s + x.yaw - 90 * k, 0) / 4;
  const meanHorizon = SHOTS.reduce((s, x) => s + x.horizon, 0) / 4;
  found.forEach((a, k) => {
    assert.ok(Math.abs(a.fov - fov) < 1.5, `fov ${a.fov}`);
    const yaw = SHOTS[k].yaw - 90 * k - meanYaw;
    assert.ok(
      Math.abs(a.yaw - yaw) < 0.75,
      `wall ${k + 1} yaw ${a.yaw}, expected ${yaw}`,
    );
    const horizon = SHOTS[k].horizon - meanHorizon + 0.5;
    assert.ok(
      Math.abs(a.horizon - horizon) < 0.01,
      `wall ${k + 1} horizon ${a.horizon}, expected ${horizon}`,
    );
  });
});

test("gives up on photos that do not overlap", async () => {
  const pano = await loft();
  const photos = await Promise.all(
    SHOTS.map((s) => shoot(pano, { fov: 70, ...s })),
  );
  assert.equal(await alignWalls(photos), null);
});

/** Mean grey-level difference from the panorama the photos were shot from, up to 35° off the horizon. */
async function difference(
  strip: { data: Buffer; width: number; height: number },
  offset: number,
) {
  const want = await sharp(
    await readFile(new URL("./fixtures/loft-360.webp", import.meta.url)),
  )
    .removeAlpha()
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const got = await sharp(strip.data).greyscale().raw().toBuffer();
  const { width: pw, height: ph } = want.info;
  let err = 0,
    n = 0;
  for (let y = 0; y < strip.height; y++) {
    const lat = (0.5 - (y + 0.5) / strip.height) * 108;
    if (Math.abs(lat) > 35) continue;
    const py = Math.round((0.5 - lat / 90) * ph - 0.5);
    for (let x = 0; x < strip.width; x += 2) {
      const lon = ((x + 0.5) / strip.width - 0.5) * 360 + offset;
      const px = Math.floor(((((lon / 360 + 0.5) % 1) + 1) % 1) * pw);
      err += Math.abs(got[y * strip.width + x] - want.data[py * pw + px]);
      n++;
    }
  }
  return err / n;
}

test("aligned walls stitch much closer to the real room than walls taken as 90° each", async () => {
  const pano = await loft();
  const photos = await Promise.all(
    SHOTS.map((s) => shoot(pano, { fov: 104, ...s })),
  );
  const walls = photos.map((data) => ({ data }));
  const offset = SHOTS.reduce((s, x, k) => s + x.yaw - 90 * k, 0) / 4;
  const aligned = await difference(
    await wallsToStrip(walls, { width: 2048 }),
    offset,
  );
  const plain = await difference(
    await wallsToStrip(walls, { width: 2048, align: false }),
    offset,
  );
  assert.ok(
    aligned < 12 && aligned < plain * 0.5,
    `aligned ${aligned}, unaligned ${plain}`,
  );
});

test("box rooms are placed by the alignment of their overlapping photos", async () => {
  const pano = await loft();
  const fov = 104;
  const photos = await Promise.all(SHOTS.map((s) => shoot(pano, { fov, ...s })));
  const { config } = await createTour({
    title: "x",
    panoramas: false,
    rooms: [{ name: "A", walls: photos as [Buffer, Buffer, Buffer, Buffer] }],
  });
  const projection = config.photos[0].projection;
  assert.equal(projection.kind, "box");
  if (projection.kind !== "box") return;
  for (const wall of projection.walls) {
    assert.ok(wall.fov != null && Math.abs(wall.fov - fov) < 1.5, `fov ${wall.fov}`);
    assert.ok(wall.yaw != null && Math.abs(wall.yaw) < 6, `yaw ${wall.yaw}`);
  }
});
