import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import sharp from "sharp";
import { createTour, readReleveu, type TourConfig } from "../src";

const photo = (r: number, g: number, b: number) =>
  sharp({ create: { width: 1600, height: 1000, channels: 3, background: { r, g, b } } })
    .jpeg()
    .toBuffer();
const walls = async (seed: number) =>
  (await Promise.all([0, 1, 2, 3].map((i) => photo(seed * 40, i * 50, 200)))) as [
    Buffer,
    Buffer,
    Buffer,
    Buffer,
  ];

/** Every visited photo can be reached from the start by following door hotspots. */
function reachable(config: TourConfig) {
  const seen = new Set([config.startPhotoId]);
  const queue = [config.startPhotoId];
  while (queue.length) {
    const id = queue.shift();
    const photo = config.photos.find((p) => p.id === id)!;
    for (const h of photo.hotspots) {
      if (seen.has(h.targetId)) continue;
      seen.add(h.targetId);
      queue.push(h.targetId);
    }
  }
  return seen.size === config.photos.length;
}

test("images only: three rooms around a hall", async () => {
  const { config, manifest, images } = await createTour({
    title: "Demo",
    rooms: [
      { name: "Hol", walls: await walls(1) },
      { name: "Living", walls: await walls(2), area: 22 },
      { name: { ro: "Dormitor", en: "Bedroom" }, panorama: await photo(10, 10, 10) },
    ],
    imageDir: "/tours/demo",
  });
  assert.equal(config.photos.length, 3);
  assert.equal(config.startPhotoId, "hol-box");
  assert.ok(reachable(config));
  assert.equal(config.photos[0].hotspots.length, 2);
  // Four wall photos become one wide 360° strip: 10:3, 108° tall, horizon on the middle row.
  assert.deepEqual(config.photos[0].projection, {
    kind: "equirectangular",
    latScale: 0.6,
    horizon: 0.5,
    maxFov: 108,
    maxPitch: 0,
  });
  assert.equal(config.photos[0].image.width, 4096);
  assert.equal(config.photos[0].image.height, 1229);
  assert.equal(manifest[config.photos[0].id].projection, "equirectangular");
  assert.equal(config.photos[2].projection.kind, "equirectangular");
  for (const p of config.photos) assert.ok(manifest[p.id].blurDataURL.startsWith("data:image/webp"));
  // Every image path the config names is among the returned files.
  const paths = new Set(images.map((f) => f.path));
  for (const p of config.photos) {
    const list = p.projection.kind === "box" ? p.projection.walls : [p.image];
    for (const img of list) for (const w of img.widths) assert.ok(paths.has(`${img.base}-${w}.webp`));
  }
  assert.ok(images.every((f) => f.path.startsWith("/tours/demo/")));
});

test("images only: explicit doors and a missing room", async () => {
  await assert.rejects(
    createTour({ title: "x", rooms: [{ name: "A", walls: await walls(1) }], doors: [["A", "B"]] }),
    /No room "B"/,
  );
});

test("with a releveu: rooms matched by number, the rest walked through", async () => {
  const releveu = await readReleveu(readFileSync(new URL("./fixtures/B.7.6.pdf", import.meta.url)));
  assert.ok(releveu.geometry);
  const { config, builder } = await createTour({
    title: { ro: "2 camere", en: "2 rooms" },
    releveu,
    rooms: [
      { n: 1, walls: await walls(1) },
      { n: 3, walls: await walls(2) },
      { n: 4, walls: await walls(3) },
    ],
  });
  assert.deepEqual(
    config.photos.map((p) => p.title?.ro),
    ["Hol", "Dormitor", "Living"],
  );
  assert.equal(config.rooms.length, releveu.table.rows.length);
  assert.ok(builder.rooms.filter((r) => r.planOnly).length >= 1);
  assert.ok(reachable(config));
  assert.ok(config.floorPlan.openings.length > 0);
});

test("a releveu room missing its photos is reported", async () => {
  const releveu = await readReleveu(readFileSync(new URL("./fixtures/B.7.6.pdf", import.meta.url)));
  await assert.rejects(createTour({ title: "x", releveu, rooms: [{ n: 1 }] }), /photos missing/);
});

test("panoramas: false keeps four-wall rooms as a box", async () => {
  const { config, images } = await createTour({
    title: "x",
    panoramas: false,
    rooms: [{ name: "A", walls: await walls(1) }],
  });
  assert.equal(config.photos[0].projection.kind, "box");
  assert.ok(!images.some((f) => f.path.includes("-360")));
});

test("spans set by hand place the box walls", async () => {
  const spans: [number, number][] = [[0.1, 0.9], [0.2, 0.8], [0, 1], [0.05, 0.95]];
  const { config, builder } = await createTour({
    title: "x",
    panoramas: false,
    rooms: [{ name: "A", walls: await walls(1), spans }],
  });
  const projection = config.photos[0].projection;
  assert.equal(projection.kind, "box");
  if (projection.kind !== "box") return;
  assert.deepEqual(projection.walls.map((w) => w.span), spans);
  assert.ok(projection.walls.every((w) => w.fov == null));
  assert.deepEqual(builder.rooms[0].walls.map((w) => w?.span), spans);
});
