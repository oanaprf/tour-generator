import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { projectionForPanorama, wallsToStrip } from "../src";

const COLOURS = [
  [200, 40, 40],
  [40, 200, 40],
  [40, 40, 200],
  [200, 200, 40],
] as const;
const wall = async (k: number, width = 1600, height = 1200) => ({
  data: await
  sharp({
    create: { width, height, channels: 3, background: { r: COLOURS[k][0], g: COLOURS[k][1], b: COLOURS[k][2] } },
  })
    .png()
    .toBuffer(),
});

async function pixels(data: Buffer) {
  const { data: px, info } = await sharp(data).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => [...px.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
  return { at, info };
}

test("four walls make a 10:3 strip, wall 1 in the centre, turning right", async () => {
  const strip = await wallsToStrip(await Promise.all([0, 1, 2, 3].map((k) => wall(k))));
  assert.equal(strip.width, 4096);
  assert.equal(strip.height, 1229);
  const meta = await sharp(strip.data).metadata();
  assert.equal(meta.space, "srgb");
  assert.equal(meta.channels, 3);
  assert.equal(meta.hasAlpha, false);
  const { at } = await pixels(strip.data);
  const mid = Math.floor(strip.height / 2);
  const near = (a: number[], b: readonly number[]) => a.every((v, i) => Math.abs(v - b[i]) <= 3);
  assert.ok(near(at(2048, mid), COLOURS[0]), "wall 1 at yaw 0");
  assert.ok(near(at(3072, mid), COLOURS[1]), "wall 2 at yaw 90, to the right");
  assert.ok(near(at(0, mid), COLOURS[2]), "wall 3 behind, on both edges");
  assert.ok(near(at(4095, mid), COLOURS[2]));
  assert.ok(near(at(1024, mid), COLOURS[3]), "wall 4 at yaw -90");
});

test("detailed photos give an 8192 strip, and the width can be chosen", async () => {
  const big = await wallsToStrip(await Promise.all([0, 1, 2, 3].map((k) => wall(k, 4096, 3072))));
  assert.deepEqual([big.width, big.height], [8192, 2458]);
  const set = await wallsToStrip(await Promise.all([0, 1, 2, 3].map((k) => wall(k))), { width: 2048 });
  assert.deepEqual([set.width, set.height], [2048, 614]);
  await assert.rejects(wallsToStrip(await Promise.all([0, 1, 2, 3].map((k) => wall(k))), { width: 3000 }));
});

test("an uploaded panorama's projection follows its shape", () => {
  assert.deepEqual(projectionForPanorama(4096, 2048), { kind: "equirectangular" });
  assert.deepEqual(projectionForPanorama(3619, 1086), {
    kind: "equirectangular",
    latScale: 0.6,
    horizon: 0.5,
    maxFov: 108,
    maxPitch: 0,
  });
});
