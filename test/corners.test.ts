import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { findCorners } from "../src";

/** A wall between two side walls, the corners at the given columns of an 800 px photo. */
const room = (left: number, right: number) => {
  const w = 800,
    h = 500;
  const px = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const v = x < left ? 150 : x < right ? 200 : 130;
      px.fill(v, (y * w + x) * 3, (y * w + x) * 3 + 3);
    }
  return sharp(px, { raw: { width: w, height: h, channels: 3 } }).jpeg().toBuffer();
};

test("finds both corners of a wall photo", async () => {
  const found = await findCorners(await room(150, 650));
  assert.ok(found, "found");
  assert.ok(Math.abs(found[0] - 150 / 800) < 0.01, `left ${found[0]}`);
  assert.ok(Math.abs(found[1] - 650 / 800) < 0.01, `right ${found[1]}`);
});

test("keeps the edge on a side with no corner", async () => {
  const found = await findCorners(await room(120, 800));
  assert.ok(found);
  assert.ok(Math.abs(found[0] - 120 / 800) < 0.01, `left ${found[0]}`);
  assert.equal(found[1], 1);
});

test("no corners in a plain photo", async () => {
  assert.equal(await findCorners(await room(0, 800)), null);
});
