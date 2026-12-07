import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import sharp from "sharp";
import { createTour, geminiPolisher } from "../src";

/** A 360° strip whose right edge runs on into its left, as a stitched one does. */
const strip = async () =>
  sharp(await readFile(new URL("./fixtures/loft-360.webp", import.meta.url)))
    .removeAlpha()
    .resize(2048, 614, { fit: "fill" })
    .png()
    .toBuffer();

/** Stands in for Gemini: answers with `draw` applied to the image it was sent, at 21:9 "4K". */
function fakeGemini(draw: (sent: Buffer) => Promise<Buffer>, status = 200) {
  const calls: unknown[] = [];
  const call = (async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (status !== 200) return new Response("quota", { status });
    const sent = Buffer.from(body.contents[0].parts[1].inlineData.data, "base64");
    const out = await sharp(await draw(sent)).resize(5040, 2160, { fit: "fill" }).png().toBuffer();
    return Response.json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: out.toString("base64") } }] } }],
    });
  }) as unknown as typeof fetch;
  return { call, calls };
}

async function columns(png: Buffer) {
  const { data, info } = await sharp(png).greyscale().raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => data[y * info.width + x];
  return { at, ...info };
}

test("a faithful redraw comes back the strip's size, closing round without a seam", async () => {
  const input = await strip();
  const gemini = fakeGemini(async (sent) => sent);
  const out = await geminiPolisher({ apiKey: "k", fetch: gemini.call })(input);
  assert.equal(gemini.calls.length, 1);
  const req = gemini.calls[0] as { generationConfig: { imageConfig: { aspectRatio: string; imageSize: string } } };
  assert.deepEqual(req.generationConfig.imageConfig, { aspectRatio: "21:9", imageSize: "4K" });
  const meta = await sharp(out).metadata();
  assert.equal(meta.width, 2048);
  assert.equal(meta.height, 614);
  // Left and right edge columns meet: no bigger step than between neighbouring columns inside.
  const { at, height } = await columns(out);
  let wrap = 0,
    inside = 0;
  for (let y = 0; y < height; y++) {
    wrap += Math.abs(at(0, y) - at(2047, y));
    inside += Math.abs(at(1000, y) - at(1001, y));
  }
  assert.ok(wrap / height < Math.max(8, (inside / height) * 3), `wrap step ${wrap / height}, inside ${inside / height}`);
});

test("a redraw of a different room is rejected", async () => {
  const noise = await sharp({ create: { width: 640, height: 274, channels: 3, background: "#000", noise: { type: "gaussian", mean: 128, sigma: 60 } } })
    .png()
    .toBuffer();
  const gemini = fakeGemini(async () => noise);
  await assert.rejects(geminiPolisher({ apiKey: "k", fetch: gemini.call })(await strip()), /changed the room/);
});

test("an API error is reported", async () => {
  const gemini = fakeGemini(async (sent) => sent, 429);
  await assert.rejects(geminiPolisher({ apiKey: "k", fetch: gemini.call })(await strip()), /Gemini 429/);
});

const wall = (r: number, g: number, b: number) =>
  sharp({ create: { width: 1600, height: 1200, channels: 3, background: { r, g, b } } }).png().toBuffer();

test("each four-wall room's strip goes through polishStrip, and a failure keeps the stitched one", async () => {
  const walls = (await Promise.all([wall(200, 40, 40), wall(40, 200, 40), wall(40, 40, 200), wall(200, 200, 40)])) as [
    Buffer,
    Buffer,
    Buffer,
    Buffer,
  ];
  const seen: string[] = [];
  const white = async (png: Buffer, room: { id: string }) => {
    seen.push(room.id);
    if (room.id === "b") throw new Error("down");
    const { width, height } = await sharp(png).metadata();
    return sharp({ create: { width: width!, height: height!, channels: 3, background: "#ffffff" } }).png().toBuffer();
  };
  const tour = await createTour({
    title: "t",
    rooms: [
      { id: "a", name: "A", walls },
      { id: "b", name: "B", walls },
    ],
    imageDir: "/x",
    polishStrip: white,
  });
  assert.deepEqual(seen.sort(), ["a", "b"]);
  const centre = async (room: string) => {
    const photo = tour.config.photos.find((p) => p.roomId === room)!;
    const file = tour.images.find((f) => f.path === `${photo.image.base}-2048.webp`)!;
    const { data, info } = await sharp(file.data).raw().toBuffer({ resolveWithObject: true });
    const i = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
    return [...data.subarray(i, i + 3)];
  };
  assert.ok((await centre("a")).every((v) => v > 245), "room a uses the polished strip");
  const b = await centre("b");
  assert.ok(b[0] > 150 && b[1] < 90, `room b keeps its stitched strip: ${b}`);
});
