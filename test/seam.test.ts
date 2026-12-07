import assert from "node:assert/strict";
import { test } from "node:test";
import { findSeam, seamBlend, type Band } from "../src/tour/seam";

/** A band with a soft pattern, so there are edges to avoid and blend. */
function band(w: number, h: number, paint: (x: number, y: number) => number): Band {
  const px = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const v = paint(x, y);
      px.set([v, v, v], (y * w + x) * 3);
    }
  return { w, h, px };
}

const texture = (x: number, y: number) => 120 + 40 * Math.sin(x / 7) * Math.cos(y / 11);

test("the cut goes round something only one photo shows", () => {
  const w = 160,
    h = 200;
  // A dark object in the middle of the overlap, seen only in the left photo.
  const object = (x: number, y: number) => x >= 70 && x < 100 && y >= 60 && y < 140;
  const a = band(w, h, (x, y) => (object(x, y) ? 20 : texture(x, y)));
  const b = band(w, h, texture);
  const seam = findSeam(a, b, 16);
  for (let y = 60; y < 140; y++)
    assert.ok(seam[y] <= 70 || seam[y] >= 100, `row ${y} cuts through the object at ${seam[y]}`);
  const out = seamBlend(a, b);
  // Each pixel of the object is either all there or not at all, never half faded.
  for (let y = 70; y < 130; y++)
    for (let x = 75; x < 95; x++) {
      const v = out.px[(y * w + x) * 3];
      const near = Math.min(Math.abs(v - 20), Math.abs(v - texture(x, y)));
      assert.ok(near < 12, `ghost at ${x},${y}: ${v}`);
    }
});

test("a brightness difference fades in without a step", () => {
  const w = 240,
    h = 160;
  const a = band(w, h, texture);
  const b = band(w, h, (x, y) => texture(x, y) * 1.2);
  const out = seamBlend(a, b);
  const at = (p: Float32Array, x: number, y: number) => p[(y * w + x) * 3];
  // The biggest jump between neighbouring columns is no larger than within either photo.
  let steepest = 0,
    within = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x + 1 < w; x++) {
      steepest = Math.max(steepest, Math.abs(at(out.px, x + 1, y) - at(out.px, x, y)));
      within = Math.max(within, Math.abs(at(b.px, x + 1, y) - at(b.px, x, y)));
    }
  assert.ok(steepest <= within * 1.1, `steepest ${steepest}, within a photo ${within}`);
  // The sides match the photos they join.
  for (let y = 0; y < h; y += 10) {
    assert.ok(Math.abs(at(out.px, 0, y) - at(a.px, 0, y)) < 2, "left side is the left photo");
    assert.ok(Math.abs(at(out.px, w - 1, y) - at(b.px, w - 1, y)) < 2, "right side is the right photo");
  }
});
