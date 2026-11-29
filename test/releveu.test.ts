import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { extractReleveu } from "../src/releveu";

const load = (name: string) =>
  new Uint8Array(readFileSync(new URL(`./fixtures/${name}.pdf`, import.meta.url)));

test("B.7.6: table, totals and cadastral unit", async () => {
  const r = await extractReleveu(load("B.7.6"));
  assert.equal(r.hasText, true);
  assert.deepEqual(
    r.table.rows.map((x) => [x.name, x.outdoor ?? x.type, x.area]),
    [
      ["Hol", "hall", 6.0],
      ["Baie", "bath", 4.7],
      ["Dormitor", "bedroom", 12.8],
      ["Living", "living", 23.0],
      ["Bucatarie", "kitchen", 5.5],
      ["Balcon", "balcony", 9.0],
    ],
  );
  assert.equal(r.table.usable, 52.0);
  assert.equal(r.table.total, 61.0);
  assert.equal(r.table.built, 63.3);
  assert.equal(r.table.cadastralUnit, "U431");
  assert.equal(r.table.code, "B.7.6");
  assert.equal(r.table.wing, "B");
  assert.equal(r.roomCount, 2);
});

test("B.7.6: rooms follow the drawing (a wing turned 38°)", async () => {
  const g = (await extractReleveu(load("B.7.6"))).geometry!;
  assert.equal(g.rotation, -38);
  assert.equal(g.rooms.filter((x) => x.found).length, 6);
  const pairs = g.connections.map((c) => `${c.a}-${c.b}`).sort();
  // Hall to bath, bedroom and living; kitchen open to the living room; both rooms onto the balcony.
  for (const pair of ["1-2", "1-3", "1-4", "3-6", "4-5", "4-6"])
    assert.ok(pairs.includes(pair), `missing ${pair}`);
  assert.equal(g.entrance?.room, 1);
});

test("A.3.10: doors drawn open still separate the rooms", async () => {
  const r = await extractReleveu(load("A.3.10"));
  assert.equal(r.table.usable, 42.6);
  const g = r.geometry!;
  assert.equal(g.rooms.filter((x) => x.found).length, 5);
  for (const room of g.rooms) {
    const row = r.table.rows.find((x) => x.n === room.n)!;
    assert.ok(
      Math.abs(room.measured - row.area) / row.area < 0.2,
      `room ${room.n}: ${room.measured} vs ${row.area}`,
    );
  }
  assert.equal(g.entrance?.room, 1);
});

test("AP2: lettering drawn as outlines has no text to read", async () => {
  const r = await extractReleveu(load("AP2"));
  assert.equal(r.hasText, false);
  assert.equal(r.table.rows.length, 0);
});
