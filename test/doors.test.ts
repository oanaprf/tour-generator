import assert from "node:assert/strict";
import { test } from "node:test";
import { doorsFrom } from "../src/tour/doors";

const room = (id: string, planOnly = false) => ({
  id,
  n: 1,
  name: { ro: id, en: id },
  area: 10,
  outline: [],
  centre: [0, 0] as [number, number],
  found: true,
  yaw: 0,
  walls: [null, null, null, null],
  planOnly,
});
const link = (a: string, b: string) => ({ a, b, at: [0, 0] as [number, number], width: 0.9 });
const plan = (skip: string[]) => ({
  releveu: null,
  plan: { width: 10, height: 10 },
  // living - hall - bedroom, hall - bath, bedroom - balcony
  rooms: ["living", "hall", "bedroom", "bath", "balcony"].map((id) => room(id, skip.includes(id))),
  connections: [
    link("living", "hall"),
    link("hall", "bedroom"),
    link("hall", "bath"),
    link("bedroom", "balcony"),
  ],
  windows: [],
  entrance: null,
});
const to = (b: ReturnType<typeof plan>, id: string) =>
  doorsFrom(b, id)
    .map((d) => d.to)
    .sort();

test("with no room skipped, doors lead to the rooms next door", () => {
  assert.deepEqual(to(plan([]), "living"), ["hall"]);
  assert.deepEqual(to(plan([]), "hall"), ["bath", "bedroom", "living"]);
});

test("a skipped hall is walked through to the rooms beyond it", () => {
  const b = plan(["hall"]);
  assert.deepEqual(to(b, "living"), ["bath", "bedroom"]);
  assert.deepEqual(to(b, "bath"), ["bedroom", "living"]);
  assert.deepEqual(to(b, "bedroom"), ["balcony", "bath", "living"]);
});

test("two skipped rooms in a row are both walked through", () => {
  assert.deepEqual(to(plan(["hall", "bedroom"]), "living"), ["balcony", "bath"]);
});

test("a skipped dead end leads nowhere", () => {
  assert.deepEqual(to(plan(["balcony"]), "bedroom"), ["hall"]);
});
