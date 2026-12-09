import { processPhoto, type OutputFile } from "./photos";
import type { Releveu } from "./releveu";
import {
  builderFromReleveu,
  builderProblems,
  generateTour,
  type BuilderRoom,
  type GeneratedTour,
  type GenerateOptions,
  type TourBuilder,
} from "./tour/builder";
import type { BoxWall, Point } from "./tour/types";

export type Text = string | { ro?: string; en?: string };

export interface RoomInput {
  /** Your id for the room, used in `doors` and `entrance`. Defaults to its name, then `room<index>`. */
  id?: string;
  /** With a releveu: the room's number on it. A duplex repeats numbers; they are matched in order. */
  n?: number;
  name?: Text;
  /** Four photos taken from the room's centre, in the order met turning right. */
  walls?: [Buffer, Buffer, Buffer, Buffer];
  /** Per wall photo, where its corners sit across it (0 to 1), e.g. set by hand; null finds them. */
  spans?: ([number, number] | null)[];
  /** One 360° equirectangular photo, used instead of the walls. */
  panorama?: Buffer;
  /** Plan bearing wall 1 faces, degrees clockwise from plan-up. Worked out from the releveu when left out. */
  yaw?: number;
  /** Images-only: floor area in m², sizes the room on the drawn plan. Default 12. */
  area?: number;
}

export interface DoorInput {
  /** Room ids (or names) on each side. */
  a: string;
  b: string;
  /** Where the door marker sits in each room's view, degrees from wall 1's centre, turning right. */
  yawA?: number;
  yawB?: number;
}

export interface CreateTourInput {
  title: Text;
  /** From `readReleveu`. Without it the tour is built from the rooms and doors given here. */
  releveu?: Releveu;
  rooms: RoomInput[];
  /** Images-only: which rooms open onto which. Default: every room opens onto the entrance room. */
  doors?: (DoorInput | [string, string])[];
  /** Images-only: the room the front door opens into, where the tour starts. Default: the first room. */
  entrance?: string;
  /** Folder written into the config's image paths, e.g. "/tours/2-rooms". Default "/tour". */
  imageDir?: string;
  /** Draws each four-wall room's 360° from its photos, e.g. `geminiPanorama`; see GenerateOptions. */
  drawPanorama?: GenerateOptions["drawPanorama"];
  /** False shows four-wall rooms as a `box` of their photos instead of a 360°. Default true. */
  panoramas?: boolean;
  onProgress?: (fraction: number, step: string) => void;
}

export interface CreateTourResult extends GeneratedTour {
  /** Every image the config refers to; store each at its `path`. */
  images: OutputFile[];
  /** The editor state the tour was generated from: rooms, plan layout, doors. */
  builder: TourBuilder;
}

const textOf = (t: Text | undefined, fallback: string) => {
  const o = typeof t === "string" ? { ro: t, en: t } : (t ?? {});
  const en = o.en ?? o.ro ?? fallback;
  return { ro: o.ro ?? en, en };
};
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/**
 * Builds a tour from room photos, and optionally a releveu PDF already read with `readReleveu`.
 * Returns the tour JSON and the images it needs; nothing is written anywhere.
 */
export async function createTour(input: CreateTourInput): Promise<CreateTourResult> {
  const dir = input.imageDir ?? "/tour";
  const progress = input.onProgress ?? (() => {});
  const { builder, targets } = input.releveu ? fromReleveu(input) : fromImagesOnly(input);

  const images: OutputFile[] = [];
  const photoRooms = input.rooms.map((room, i) => ({ room, target: targets[i] }));
  for (const [index, { room, target }] of photoRooms.entries()) {
    progress((index / photoRooms.length) * 0.6, `Processing photos of ${target.name.en}`);
    const name = target.id;
    if (room.panorama) {
      const { image, files } = await processPhoto(room.panorama, `${name}-360`, dir);
      images.push(...files);
      target.panorama = { image };
      target.use = "panorama";
    }
    if (room.walls) {
      if (room.walls.length !== 4) throw new Error(`${target.name.en}: give exactly 4 wall photos`);
      target.walls = await Promise.all(
        room.walls.map(async (wall, w) => {
          const { image, files } = await processPhoto(wall, `${name}-wall${w + 1}`, dir);
          images.push(...files);
          const span = room.spans?.[w];
          return (span ? { ...image, span } : image) as BoxWall;
        }),
      );
      if (!room.panorama) target.use = "walls";
    }
    if (room.yaw !== undefined) target.yaw = room.yaw;
  }

  const problems = builderProblems(builder);
  if (problems.length) throw new Error(problems.join("\n"));
  const byPath = new Map(images.map((f) => [f.path, f.data]));
  const tour = await generateTour(builder, textOf(input.title, "Tour"), {
    readImage: async (path) => {
      const data = byPath.get(path);
      if (!data) throw new Error(`No image at ${path}`);
      return data;
    },
    ...(input.panoramas !== false && {
      writeImage: async (file: OutputFile) => {
        images.push(file);
      },
      drawPanorama: input.drawPanorama,
    }),
    onProgress: (f, step) => progress(0.6 + f * 0.4, step),
  });
  return { ...tour, images, builder };
}

/** The editor state, and the builder room each input room fills, in input order. */
type Start = { builder: TourBuilder; targets: BuilderRoom[] };

function fromReleveu(input: CreateTourInput): Start {
  const releveu = input.releveu!;
  if (!releveu.table.rows.length)
    throw new Error("The releveu has no room table: read it with an AI key, or leave it out");
  const builder = builderFromReleveu(releveu, null, null);
  const free = [...builder.rooms];
  const targets = input.rooms.map((room, i) => {
    const at =
      room.n !== undefined
        ? free.findIndex((r) => r.n === room.n)
        : room.name !== undefined
          ? free.findIndex((r) => slug(r.name.ro) === slug(textOf(room.name, "").ro))
          : -1;
    if (at < 0)
      throw new Error(`Room ${i + 1}: no room ${room.n ?? JSON.stringify(room.name) ?? ""} on the releveu`);
    const [target] = free.splice(at, 1);
    if (room.name !== undefined) target.name = textOf(room.name, target.name.en);
    return target;
  });
  // Rooms on the releveu with no photos are drawn on the plan and walked through.
  for (const room of free) room.planOnly = true;
  return { builder, targets };
}

function fromImagesOnly(input: CreateTourInput): Start {
  if (!input.rooms.length) throw new Error("Give at least one room");
  const used = new Set<string>();
  let cursor = 4;
  const rooms: BuilderRoom[] = input.rooms.map((room, i) => {
    const name = textOf(room.name, `Room ${i + 1}`);
    let id = room.id ?? (slug(name.en) || `room${i + 1}`);
    if (used.has(id)) id = `${id}-${i + 1}`;
    used.add(id);
    const area = room.area ?? 12;
    const s = Math.sqrt(area) * 10;
    const outline: Point[] = [
      [cursor, 4],
      [cursor + s, 4],
      [cursor + s, 4 + s],
      [cursor, 4 + s],
    ];
    const centre: Point = [cursor + s / 2, 4 + s / 2];
    cursor += s + 4;
    return { id, n: i + 1, name, area, outline, centre, found: false, yaw: 0, walls: [null, null, null, null] };
  });
  const find = (ref: string) => {
    const room = rooms.find((r) => r.id === ref) ?? rooms.find((r) => slug(r.name.en) === slug(ref) || slug(r.name.ro) === slug(ref));
    if (!room) throw new Error(`No room "${ref}"`);
    return room;
  };
  const hub = input.entrance ? find(input.entrance) : rooms[0];
  const pairs: DoorInput[] = input.doors
    ? input.doors.map((d) => (Array.isArray(d) ? { a: d[0], b: d[1] } : d))
    : rooms.filter((r) => r !== hub).map((r) => ({ a: hub.id, b: r.id }));
  // Without a plan, a room's doors are spread around it; you enter facing wall 1, the way in behind you.
  const count = new Map<string, number>();
  for (const d of pairs) for (const id of [find(d.a).id, find(d.b).id]) count.set(id, (count.get(id) ?? 0) + 1);
  const next = new Map<string, number>();
  const yawFor = (id: string) => {
    const k = next.get(id) ?? 0;
    next.set(id, k + 1);
    const n = count.get(id) ?? 1;
    return id === hub.id ? Math.round((k * 360) / n) : n === 1 ? 180 : Math.round(180 + (k * 360) / n) % 360;
  };
  const connections = pairs.map((d) => {
    const a = find(d.a),
      b = find(d.b);
    const at: Point = [(a.centre[0] + b.centre[0]) / 2, (a.centre[1] + b.centre[1]) / 2];
    return { a: a.id, b: b.id, at, width: 0.9, yawA: d.yawA ?? yawFor(a.id), yawB: d.yawB ?? yawFor(b.id) };
  });
  const builder: TourBuilder = {
    releveu: null,
    plan: { width: Math.ceil(cursor), height: Math.ceil(Math.max(...rooms.map((r) => r.outline[2][1])) + 4) },
    rooms,
    connections,
    windows: [],
    entrance: { room: hub.id, at: hub.centre },
    floorPlan: {
      width: Math.ceil(cursor),
      height: Math.ceil(Math.max(...rooms.map((r) => r.outline[2][1])) + 4),
      openings: [],
      windows: [],
    },
  };
  return { builder, targets: rooms };
}
