import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { createTour, geminiPanorama, wallsToStrip } from "../src";
import { closeWrap, panoramaFit, turnPanorama } from "../src/tour/polish";

const COLOURS = [
  [200, 40, 40],
  [40, 200, 40],
  [40, 40, 200],
  [200, 200, 40],
] as const;
const wall = (k: number) =>
  sharp({
    create: { width: 1600, height: 1200, channels: 3, background: { r: COLOURS[k][0], g: COLOURS[k][1], b: COLOURS[k][2] } },
  })
    .png()
    .toBuffer();
const fourWalls = async () => (await Promise.all([0, 1, 2, 3].map(wall))) as [Buffer, Buffer, Buffer, Buffer];

/** A drawn 360° as Gemini answers: the strip's layout, taller (21:9), plain above and below. */
async function drawnLike(strip: Buffer) {
  const w = 2100,
    h = 900,
    band = Math.round((h * 108) / 154);
  const middle = await sharp(strip).resize(w, band, { fit: "fill" }).toBuffer();
  return sharp({ create: { width: w, height: h, channels: 3, background: { r: 230, g: 225, b: 220 } } })
    .composite([{ input: middle, left: 0, top: Math.round((h - band) / 2) }])
    .jpeg()
    .toBuffer();
}

/** The same drawing in the prompt's layout: turned half way round, wall 3 in the centre. */
async function halfTurned(img: Buffer) {
  const { width: w, height: h } = await sharp(img).metadata();
  const half = Math.floor(w! / 2);
  const part = (left: number, width: number) =>
    sharp(img).extract({ left, top: 0, width, height: h! }).toBuffer();
  return sharp({ create: { width: w!, height: h!, channels: 3, background: "#000" } })
    .composite([
      { input: await part(half, w! - half), left: 0, top: 0 },
      { input: await part(0, half), left: w! - half, top: 0 },
    ])
    .jpeg()
    .toBuffer();
}

function fakeGemini(answer: () => Promise<Buffer>, status = 200) {
  const calls: { contents: { parts: { text?: string; inlineData?: unknown }[] }[]; generationConfig: unknown }[] = [];
  const call = (async (_url: string, init: { body: string }) => {
    calls.push(JSON.parse(init.body));
    if (status !== 200) return new Response("quota", { status });
    const data = (await answer()).toString("base64");
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/jpeg", data } }] } }] });
  }) as unknown as typeof fetch;
  return { call, calls };
}

test("Gemini gets the four photos and the wall order, and its 360° comes back", async () => {
  const walls = await fourWalls();
  const strip = (await wallsToStrip(walls.map((data) => ({ data })))).data;
  const gemini = fakeGemini(async () => halfTurned(await drawnLike(strip)));
  const out = await geminiPanorama({ apiKey: "k", fetch: gemini.call })(walls);
  const req = gemini.calls[0];
  assert.deepEqual(req.generationConfig, {
    responseModalities: ["IMAGE"],
    imageConfig: { aspectRatio: "21:9", imageSize: "4K" },
  });
  assert.equal(req.contents[0].parts.filter((p) => p.inlineData).length, 4);
  assert.match(req.contents[0].parts[0].text!, /no duplication at the corners/);
  const meta = await sharp(out).metadata();
  assert.deepEqual([meta.width, meta.height], [2100, 630], "cropped to the strip's 10:3");
  const fit = await panoramaFit(strip, out);
  assert.ok(fit.likeness > 0.9 && Math.abs(fit.shift - 0.5) < 0.01, JSON.stringify(fit));
  const turned = await turnPanorama(out, fit.shift);
  assert.equal((await panoramaFit(strip, turned)).shift, 0, "turning puts the walls back in place");
});

test("an API error is reported", async () => {
  const gemini = fakeGemini(fourWalls as never, 429);
  await assert.rejects(geminiPanorama({ apiKey: "k", fetch: gemini.call })(await fourWalls()), /Gemini 429/);
});

test("the edges are evened out so the 360° closes", async () => {
  const w = 400,
    h = 50;
  const px = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) px.fill(x < w / 2 ? 80 : 160, (y * w + x) * 3, (y * w + x) * 3 + 3);
  const img = await sharp(px, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const { data } = await sharp(await closeWrap(img)).greyscale().raw().toBuffer({ resolveWithObject: true });
  const at = (x: number) => data[25 * w + x];
  assert.ok(Math.abs(at(0) - at(w - 1)) < 8, `edges ${at(0)} and ${at(w - 1)}`);
  assert.ok(Math.abs(at(100) - 80) < 6 && Math.abs(at(300) - 160) < 6, "the middle is untouched");
});

test("a drawn 360° is used when it matches the stitch; otherwise the stitch is kept", async () => {
  const walls = await fourWalls();
  const strip = (await wallsToStrip(walls.map((data) => ({ data })))).data;
  const noise = await sharp({ create: { width: 2100, height: 900, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 60 } } })
    .jpeg()
    .toBuffer();
  const seen: string[] = [];
  const tour = await createTour({
    title: "t",
    rooms: [
      { id: "a", name: "A", walls },
      { id: "b", name: "B", walls },
      { id: "c", name: "C", walls },
    ],
    imageDir: "/x",
    drawPanorama: async (photos, room) => {
      seen.push(room.id);
      assert.equal(photos.length, 4);
      if (room.id === "b") return noise;
      if (room.id === "c") throw new Error("down");
      return drawnLike(strip);
    },
  });
  assert.deepEqual(seen.sort(), ["a", "b", "c"]);
  const photo = (id: string) => tour.config.photos.find((p) => p.roomId === id)!;
  const lat = (id: string) => (photo(id).projection as { latScale?: number }).latScale ?? 1;
  assert.equal(photo("a").image.width, 2100, "room a uses the drawn 360°");
  assert.ok(lat("a") > 0.8, "with the drawing's taller coverage");
  assert.equal(lat("b"), 0.6, "room b keeps the stitched strip");
  assert.equal(lat("c"), 0.6, "room c keeps the stitched strip");
});
