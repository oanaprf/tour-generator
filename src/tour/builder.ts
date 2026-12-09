import sharp from "sharp";
import { bearing, normalizeAngle } from "./geometry";
import type {
  BoxWall,
  FloorPlan,
  PhotoImage,
  PhotoManifest,
  Point,
  Projection,
  TourConfig,
  TourPhoto,
} from "./types";
import { alignWalls } from "./align";
import { findCorners } from "./corners";
import { doorsFrom } from "./doors";
import { MIN_LIKENESS, panoramaFit, turnPanorama } from "./polish";
import { projectionForPanorama, STRIP, wallsToStrip } from "./stitch";
import { processPhoto, type OutputFile } from "../photos";
import type { Releveu } from "../releveu";

/** What a generated tour is: the config the viewer plays, and per-photo sizes and placeholders. */
export interface GeneratedTour {
  config: TourConfig;
  manifest: PhotoManifest;
}

export interface GenerateOptions {
  /** Reads an image file by its path, `${base}-${width}.webp`; used for wall photos, colours and blur placeholders. */
  readImage: (path: string) => Promise<Buffer>;
  /**
   * Stores an image the tour needs that was made while generating: the wide 360° strip
   * stitched from a room's four wall photos. Store it so it is served at `path`. Without it,
   * rooms with wall photos are shown as a box of four flat walls instead.
   */
  writeImage?: (file: OutputFile) => Promise<void>;
  /**
   * Draws a four-wall room's full 360° (equirectangular, wall 1 in the middle) from its photos,
   * e.g. `geminiPanorama`. Up to 3 rooms run at once. If it fails, or the drawing does not match
   * the stitched strip's layout, the stitched strip is used.
   */
  drawPanorama?: (walls: Buffer[], room: { id: string; name: string }) => Promise<Buffer>;
  onProgress?: (fraction: number, step: string) => void;
}

export interface BuilderRoom {
  id: string;
  /** Number on the releveu. */
  n: number;
  name: { ro: string; en: string };
  area: number;
  outline: Point[];
  centre: Point;
  /** False when the outline is a placeholder the user should redraw or accept. */
  found: boolean;
  /** Plan bearing wall 1 faces, degrees clockwise from plan-up. The other walls follow turning right. */
  yaw: number;
  /** Wall photos in the order met turning right; null until uploaded. */
  walls: (BoxWall | null)[];
  /** One 360° panorama for the room, used instead of the four wall photos when present. */
  panorama?: RoomPanorama | null;
  /** Which of the two the tour shows when the room has both. A panorama wins unless this says walls. */
  use?: "panorama" | "walls";
  /** The photo's id in the generated tour. Kept for rooms taken over from an existing tour, so links to them still work. */
  photoId?: string;
  /** Skipped: drawn on the plan but not visited. The tour jumps through it to the next room. */
  planOnly?: boolean;
}

export interface RoomPanorama {
  image: PhotoImage;
  /** How the image wraps the view; a plain equirectangular image when left out. */
  projection?: Projection;
  /** Blurred placeholder shown while the image loads. */
  blur?: string;
}

export interface BuilderConnection {
  a: string;
  b: string;
  at: Point;
  width: number;
  /** Where the door marker sits in each room's view, degrees from the image centre. Worked out from `at` when left out. */
  yawA?: number;
  yawB?: number;
}

/** Everything the tour editor holds for one apartment type: the rooms read from the releveu, and their photos. */
export interface TourBuilder {
  releveu: string | null;
  plan: { width: number; height: number };
  rooms: BuilderRoom[];
  connections: BuilderConnection[];
  windows: { room: string; at: Point; width: number }[];
  entrance: { room: string; at: Point } | null;
  /** The plan as an existing tour drew it. Used as is; without it the plan is laid out from the rooms. */
  floorPlan?: FloorPlan | null;
}

const EN: Record<string, string> = {
  hall: "Hall",
  bath: "Bathroom",
  bedroom: "Bedroom",
  living: "Living room",
  kitchen: "Kitchen",
  livingKitchen: "Living room and kitchen",
  dressing: "Dressing room",
  room: "Room",
  kitchenette: "Kitchenette",
  storage: "Storage",
  balcony: "Balcony",
  terrace: "Terrace",
};

const snap90 = (deg: number) => normalizeAngle(Math.round(deg / 90) * 90);

/**
 * Wall 1 of each room is the one you face on walking in: for the entrance room, seen from the
 * front door; for every other room, seen from the door on the way from the entrance.
 */
export function defaultYaws(builder: TourBuilder) {
  const start = builder.entrance?.room ?? builder.rooms[0]?.id;
  const from = new Map<string, Point>();
  if (builder.entrance) from.set(builder.entrance.room, builder.entrance.at);
  const queue = start ? [start] : [];
  const seen = new Set(queue);
  while (queue.length) {
    const id = queue.shift()!;
    for (const c of builder.connections) {
      const other = c.a === id ? c.b : c.b === id ? c.a : null;
      if (!other || seen.has(other)) continue;
      seen.add(other);
      from.set(other, c.at);
      queue.push(other);
    }
  }
  for (const room of builder.rooms) {
    const door = from.get(room.id);
    room.yaw = door
      ? snap90(bearing({ x: door[0], y: door[1] }, { x: room.centre[0], y: room.centre[1] }))
      : 0;
  }
}

/** A fresh editor state from an extracted releveu. Photos already uploaded for a room number are kept. */
export function builderFromReleveu(
  releveu: Releveu,
  file: string | null,
  previous: TourBuilder | null,
): TourBuilder {
  const g = releveu.geometry;
  const rows = releveu.table.rows;
  // A duplex lists each level's rooms from 1 again, so the number alone does not identify a room.
  const seen = new Set<number>();
  const firstOf = new Map<number, string>();
  const id = (n: number) => firstOf.get(n)!;
  const side = (area: number) => Math.sqrt(Math.max(area, 1)) * 10;
  let cursor = 4;
  const rooms: BuilderRoom[] = rows.map((row, index) => {
    const roomId = `room${index + 1}`;
    const repeat = seen.has(row.n);
    seen.add(row.n);
    if (!repeat) firstOf.set(row.n, roomId);
    // The drawing's circled numbers can only be matched to the first room carrying each number.
    const found = repeat ? undefined : g?.rooms.find((r) => r.n === row.n);
    const kept = previous?.rooms.find((r) => r.id === roomId && r.n === row.n);
    let outline = found?.outline as Point[] | undefined;
    let centre = found?.centre as Point | undefined;
    if (!outline || !centre) {
      // No drawing to read: lay the rooms out in a row, sized by area, for the user to arrange.
      const s = side(row.area);
      outline = [
        [cursor, 4],
        [cursor + s, 4],
        [cursor + s, 4 + s],
        [cursor, 4 + s],
      ];
      centre = [cursor + s / 2, 4 + s / 2];
      cursor += s + 4;
    }
    return {
      id: roomId,
      n: row.n,
      name: { ro: row.name, en: EN[row.outdoor ?? row.type] ?? row.name },
      area: row.area,
      outline,
      centre,
      found: Boolean(found?.found),
      yaw: 0,
      walls: kept?.walls ?? [null, null, null, null],
    };
  });
  const has = (n: number) => rooms.some((r) => r.n === n);
  const builder: TourBuilder = {
    releveu: file,
    plan: g
      ? { width: g.width, height: g.height }
      : { width: Math.ceil(cursor), height: Math.ceil(Math.max(...rooms.map((r) => r.outline[2][1])) + 4) },
    rooms,
    connections: (g?.connections ?? [])
      .filter((c) => has(c.a) && has(c.b))
      .map((c) => ({ a: id(c.a), b: id(c.b), at: c.at as Point, width: c.width })),
    windows: (g?.exterior ?? [])
      .filter(
        (e) =>
          has(e.room) &&
          !(
            g?.entrance &&
            g.entrance.room === e.room &&
            g.entrance.at[0] === e.at[0] &&
            g.entrance.at[1] === e.at[1]
          ),
      )
      .map((e) => ({ room: id(e.room), at: e.at as Point, width: e.width })),
    entrance:
      g?.entrance && has(g.entrance.room) ? { room: id(g.entrance.room), at: g.entrance.at as Point } : null,
  };
  defaultYaws(builder);
  return builder;
}

/** The panorama a room shows, or null when it shows its four wall photos. */
export const panoramaOf = (room: BuilderRoom) =>
  room.panorama && room.use !== "walls" ? room.panorama : null;

/** What still stops a tour from being generated, in words for the user. */
export function builderProblems(builder: TourBuilder | null): string[] {
  if (!builder || builder.rooms.length === 0) return ["Upload the releveu first."];
  const problems: string[] = [];
  const visited = builder.rooms.filter((r) => !r.planOnly);
  for (const room of visited) {
    const missing = room.walls.filter((w) => !w).length;
    if (missing && !panoramaOf(room)) problems.push(`${room.name.en}: ${missing} of 4 photos missing`);
  }
  if (visited.length > 1)
    for (const room of visited)
      if (doorsFrom(builder, room.id).length === 0)
        problems.push(`${room.name.en} is not connected to any room`);
  return problems;
}

/** A segment of the given length centred on `at`, lying across the line from `from` to `at`. */
function across(from: Point, at: Point, metres: number): [Point, Point] {
  const half = (metres * 10) / 2;
  const horizontal = Math.abs(at[1] - from[1]) > Math.abs(at[0] - from[0]);
  return horizontal
    ? [
        [at[0] - half, at[1]],
        [at[0] + half, at[1]],
      ]
    : [
        [at[0], at[1] - half],
        [at[0], at[1] + half],
      ];
}

const round = (p: Point): Point => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10];

/** Average colour of a horizontal band of an image, each channel 0 to 1. */
async function bandColour(file: Buffer, band: "top" | "bottom"): Promise<[number, number, number]> {
  const image = sharp(file);
  const { width = 1, height = 1 } = await image.metadata();
  const h = Math.max(1, Math.round(height * 0.06));
  const { channels } = await image
    .extract({ left: 0, top: band === "top" ? 0 : height - h, width, height: h })
    .stats();
  return [channels[0].mean, channels[1].mean, channels[2].mean].map(
    (v) => Math.round((v / 255) * 1000) / 1000,
  ) as [number, number, number];
}

async function blur(file: Buffer) {
  const data = await sharp(file).resize({ width: 32 }).webp({ quality: 40 }).toBuffer();
  return `data:image/webp;base64,${data.toString("base64")}`;
}

/** Where each wall's corners sit: from the overlaps with its neighbours, else from a corner line. */
async function placeWalls(walls: BoxWall[], files: Buffer[]): Promise<BoxWall[]> {
  if (walls.some((w) => w.span || w.fov != null)) return walls;
  const aligned = await alignWalls(files).catch(() => null);
  if (aligned)
    return walls.map((w, k) => ({
      ...w,
      fov: aligned[k].fov,
      yaw: aligned[k].yaw,
      horizon: w.horizon ?? aligned[k].horizon,
    }));
  const spans = await Promise.all(files.map((f) => findCorners(f).catch(() => null)));
  return walls.map((w, k) => (spans[k] ? { ...w, span: spans[k] } : w));
}

/**
 * Builds the tour from the editor state: one box room per releveu room, its camera at the room's
 * centre, and a door marker towards every room it opens onto, at the bearing of the real doorway.
 */
export async function generateTour(
  builder: TourBuilder,
  title: { ro: string; en: string },
  { readImage, writeImage, drawPanorama, onProgress }: GenerateOptions,
): Promise<GeneratedTour> {
  const progress = onProgress ?? (() => {});
  const problems = builderProblems(builder);
  if (problems.length) throw new Error(problems[0]);
  const byId = new Map(builder.rooms.map((r) => [r.id, r]));
  const visited = builder.rooms.filter((r) => !r.planOnly);
  const photoId = (roomId: string) => byId.get(roomId)?.photoId ?? `${roomId}-box`;
  const photos: TourPhoto[] = [];
  const manifest: PhotoManifest = {};

  // Each room's 360° is made ahead, a few at a time, since drawing one can take a minute.
  const strips = new Map<string, Promise<{ data: Buffer; projection: Projection }>>();
  if (writeImage) {
    const slot = limiter(drawPanorama ? 3 : 1);
    for (const room of builder.rooms) {
      if (room.planOnly || panoramaOf(room)) continue;
      const walls = room.walls as BoxWall[];
      const at = builder.rooms.indexOf(room) / builder.rooms.length;
      const made = slot(async () => {
        progress(at, `Stitching the 360° view of ${room.name.en}`);
        const largest = await Promise.all(
          walls.map((w) => readImage(`${w.base}-${Math.max(...w.widths)}.webp`)),
        );
        const strip = await wallsToStrip(
          largest.map((data, k) => {
            const { span, horizon, fov, yaw } = walls[k];
            return { data, span, horizon, fov, yaw };
          }),
        );
        const stitched = { data: strip.data, projection: { ...STRIP.projection } as Projection };
        if (!drawPanorama) return stitched;
        progress(at, `Drawing the 360° view of ${room.name.en}`);
        try {
          let drawn = await drawPanorama(largest, { id: room.id, name: room.name.en });
          const fit = await panoramaFit(strip.data, drawn);
          if (fit.likeness < MIN_LIKENESS)
            throw new Error(`it moved the room (likeness ${fit.likeness.toFixed(2)})`);
          // Turned so its walls sit where the stitched strip has them (and the tour starts).
          if (fit.shift) drawn = await turnPanorama(drawn, fit.shift);
          const { width, height } = await sharp(drawn).metadata();
          return { data: drawn, projection: projectionForPanorama(width!, height!) as Projection };
        } catch (e) {
          console.warn(`[tour-generator] ${room.id}: drawn 360° not used, keeping the stitched one:`, e);
          return stitched;
        }
      });
      made.catch(() => undefined);
      strips.set(room.id, made);
    }
  }

  for (const [index, room] of builder.rooms.entries()) {
    if (room.planOnly) continue;
    progress(index / builder.rooms.length, `Preparing ${room.name.en}`);
    const camera = { x: room.centre[0], y: room.centre[1], yaw: room.yaw, hfov: 360 };
    const hotspots = doorsFrom(builder, room.id).map(({ door, to, shift }, i) => {
      const other = byId.get(to)!;
      const yaw =
        (door.a === room.id ? door.yawA : door.yawB) ??
        Math.round(normalizeAngle(bearing(camera, { x: door.at[0], y: door.at[1] }) - room.yaw));
      return {
        id: `h${i + 1}`,
        kind: "door" as const,
        targetId: photoId(other.id),
        label: other.name,
        // Several rooms reached through one doorway sit side by side instead of on top of each other.
        position: { type: "spherical" as const, yaw: normalizeAngle(yaw + shift * 9), pitch: -4 },
      };
    });
    const panorama = panoramaOf(room);
    if (panorama) {
      const { image, projection, blur: placeholder } = panorama;
      photos.push({
        id: photoId(room.id),
        roomId: room.id,
        title: room.name,
        image,
        projection: projection ?? projectionForPanorama(image.width, image.height),
        camera,
        hotspots,
      });
      manifest[photoId(room.id)] = {
        room: room.id,
        source: "admin",
        projection: "equirectangular",
        widths: image.widths,
        width: image.width,
        height: image.height,
        blurDataURL:
          placeholder ??
          (await readImage(`${image.base}-${image.widths[0]}.webp`).then(blur).catch(() => "")),
      };
      continue;
    }
    const walls = room.walls as BoxWall[];
    if (writeImage) {
      // Four wall photos become one wide 360° strip, played like any other panorama.
      progress(index / builder.rooms.length, `Saving the 360° view of ${room.name.en}`);
      const { data: strip, projection } = await strips.get(room.id)!;
      const dir = walls[0].base.slice(0, walls[0].base.lastIndexOf("/"));
      const { image, files } = await processPhoto(
        strip,
        `${room.id}-360`,
        dir,
        STRIP.widths,
      );
      await Promise.all(files.map(writeImage));
      const thumb = files.find((f) => f.path.endsWith("-thumb.webp"))!;
      photos.push({
        id: photoId(room.id),
        roomId: room.id,
        title: room.name,
        image,
        projection,
        camera,
        hotspots,
      });
      manifest[photoId(room.id)] = {
        room: room.id,
        source: "admin",
        projection: "equirectangular",
        widths: image.widths,
        width: image.width,
        height: image.height,
        blurDataURL: await blur(thumb.data),
      };
      continue;
    }
    const files = await Promise.all(walls.map((w) => readImage(`${w.base}-${w.widths[0]}.webp`)));
    const first = files[0];
    const tones = await Promise.all(
      files.map(async (f) => [await bandColour(f, "top"), await bandColour(f, "bottom")]),
    );
    const mean = (k: 0 | 1) =>
      [0, 1, 2].map(
        (c) => Math.round((tones.reduce((s, t) => s + t[k][c], 0) / tones.length) * 1000) / 1000,
      ) as [number, number, number];
    photos.push({
      id: photoId(room.id),
      roomId: room.id,
      title: room.name,
      image: { base: walls[0].base, widths: walls[0].widths, width: walls[0].width, height: walls[0].height },
      projection: { kind: "box", walls: await placeWalls(walls, files), ceiling: mean(0), floor: mean(1) },
      camera,
      hotspots,
    });
    manifest[photoId(room.id)] = {
      room: room.id,
      source: "admin",
      widths: walls[0].widths,
      width: walls[0].width,
      height: walls[0].height,
      blurDataURL: await blur(first),
    };
  }

  progress(0.95, "Laying out the plan");
  const floorPlan: FloorPlan = builder.floorPlan ?? {
    width: builder.plan.width,
    height: builder.plan.height,
    openings: builder.connections.map(
      (c) => across(byId.get(c.a)!.centre, c.at, Math.min(c.width, 1.2)).map(round) as [Point, Point],
    ),
    windows: builder.windows.map(
      (w) => across(byId.get(w.room)!.centre, w.at, w.width).map(round) as [Point, Point],
    ),
    entrance: builder.entrance
      ? (across(byId.get(builder.entrance.room)!.centre, builder.entrance.at, 0.9).map(round) as [
          Point,
          Point,
        ])
      : undefined,
  };
  const startRoom =
    (builder.entrance && !byId.get(builder.entrance.room)?.planOnly ? builder.entrance.room : undefined) ??
    visited.find((r) => /hol|hall/i.test(r.name.ro))?.id ??
    visited.find((r) => /living/i.test(r.name.ro))?.id ??
    visited[0].id;
  const config: TourConfig = {
    version: 1,
    title,
    startPhotoId: photoId(startRoom),
    floorPlan,
    rooms: builder.rooms.map((r) => ({
      id: r.id,
      name: r.name,
      outline: r.outline.map(round),
      ...(r.planOnly ? {} : { defaultPhotoId: photoId(r.id) }),
    })),
    photos,
  };
  progress(1, "Done");
  return { config, manifest };
}

/**
 * Editor state for a tour that was made by hand, with no releveu: its rooms as they are, each
 * holding the photo it already has, and the same doors between them. Generating from it
 * reproduces the tour, so photos can then be replaced room by room.
 */
export function builderFromTour({ config, manifest }: GeneratedTour): TourBuilder {
  const roomOf = new Map(config.photos.map((p) => [p.id, p.roomId]));
  const rooms: BuilderRoom[] = config.rooms.map((room, index) => {
    const photo =
      config.photos.find((p) => p.id === (room.defaultPhotoId ?? "")) ??
      config.photos.find((p) => p.roomId === room.id);
    const xs = room.outline.map((p) => p[0]),
      ys = room.outline.map((p) => p[1]);
    const box = photo?.projection.kind === "box" ? photo.projection : null;
    return {
      id: room.id,
      n: index + 1,
      name: { en: room.name.en, ro: room.name.ro ?? room.name.en },
      area: Math.round(((Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys))) / 10) / 10,
      outline: room.outline,
      centre: photo
        ? [photo.camera.x, photo.camera.y]
        : [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2],
      found: true,
      yaw: photo?.camera.yaw ?? 0,
      walls: box ? box.walls.slice(0, 4) : [null, null, null, null],
      panorama:
        photo && !box
          ? { image: photo.image, projection: photo.projection, blur: manifest[photo.id]?.blurDataURL }
          : null,
      photoId: photo?.id,
      planOnly: !photo,
    };
  });
  const byId = new Map(rooms.map((r) => [r.id, r]));
  const connections: BuilderConnection[] = [];
  for (const photo of config.photos)
    for (const spot of photo.hotspots) {
      const a = photo.roomId,
        b = roomOf.get(spot.targetId);
      if (!b || a === b || !byId.has(a) || !byId.has(b)) continue;
      const yaw = spot.position?.type === "spherical" ? spot.position.yaw : undefined;
      const existing = connections.find((c) => (c.a === a && c.b === b) || (c.a === b && c.b === a));
      if (existing) {
        if (existing.a === a) existing.yawA ??= yaw;
        else existing.yawB ??= yaw;
        continue;
      }
      const ca = byId.get(a)!.centre,
        cb = byId.get(b)!.centre;
      connections.push({ a, b, at: [(ca[0] + cb[0]) / 2, (ca[1] + cb[1]) / 2], width: 0.9, yawA: yaw });
    }
  const start = roomOf.get(config.startPhotoId) ?? rooms[0]?.id;
  return {
    releveu: null,
    plan: { width: config.floorPlan.width, height: config.floorPlan.height },
    rooms,
    connections,
    windows: [],
    entrance: start ? { room: start, at: byId.get(start)!.centre } : null,
    floorPlan: config.floorPlan,
  };
}

/** Runs at most `n` of the given tasks at once. */
function limiter(n: number) {
  let running = 0;
  const queue: (() => void)[] = [];
  return <T>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        running++;
        task()
          .then(resolve, reject)
          .finally(() => {
            running--;
            queue.shift()?.();
          });
      };
      if (running < n) run();
      else queue.push(run);
    });
}
