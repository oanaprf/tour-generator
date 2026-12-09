# tour-generator

Turn room photos into a virtual apartment tour: rooms, doors between them, a floor plan and
web-ready images. Optionally read the room layout from a Romanian cadastral survey PDF
("releveu"), so doors sit where the real doorways are.

No UI and no storage: you pass buffers in, you get JSON and image buffers back, and you store
them wherever you like.

```sh
npm install tour-generator
# only if you want AI to read scanned releveu PDFs with Claude:
npm install @anthropic-ai/sdk
```

Needs Node 20.19+ (uses [sharp](https://sharp.pixelplumbing.com) and pdf.js).

## Quick start

### From photos only

```ts
import { createTour } from "tour-generator";
import { readFile, writeFile, mkdir } from "node:fs/promises";

const walls = async (room: string) =>
  Promise.all([1, 2, 3, 4].map((i) => readFile(`photos/${room}/${i}.jpg`))) as Promise<
    [Buffer, Buffer, Buffer, Buffer]
  >;

const { config, manifest, images } = await createTour({
  title: { ro: "Apartament 2 camere", en: "2-room apartment" },
  rooms: [
    { id: "hall", name: { ro: "Hol", en: "Hall" }, walls: await walls("hall") },
    { id: "living", name: "Living", walls: await walls("living"), area: 22 },
    { id: "bedroom", name: { ro: "Dormitor", en: "Bedroom" }, panorama: await readFile("photos/bedroom-360.jpg") },
  ],
  // Optional. Without it every room opens onto the entrance room (the first one).
  doors: [["hall", "living"], ["living", "bedroom"]],
  imageDir: "/tours/2-rooms",
});

for (const file of images) {
  await mkdir(`public${file.path.slice(0, file.path.lastIndexOf("/"))}`, { recursive: true });
  await writeFile(`public${file.path}`, file.data);
}
await writeFile("tour.json", JSON.stringify({ config, manifest }, null, 2));
```

### With a releveu PDF

```ts
import { createTour, readReleveu } from "tour-generator";

const releveu = await readReleveu(await readFile("A.3.10.pdf"), {
  // Optional: used only when the PDF has no text layer (lettering drawn as outlines).
  ai: { provider: "anthropic", apiKey: process.env.ANTHROPIC_API_KEY! },
});
console.log(releveu.table.rows); // [{ n: 1, name: "Hol", area: 6, type: "hall" }, ...]

const tour = await createTour({
  title: "A.3.10",
  releveu,
  rooms: [
    { n: 1, walls: await walls("hall") }, // n = the room's number on the releveu
    { n: 3, walls: await walls("bedroom") },
    { n: 4, walls: await walls("living") },
  ],
});
```

With a releveu, room outlines, doorways, windows and the front door come from the drawing,
and each room's wall 1 is the wall you face on walking in. Rooms on the releveu that you give
no photos for (a bathroom, a balcony) are drawn on the plan and walked straight through.

## Photos

- **Four walls** per room: stand in the middle of the room, take one photo of each wall,
  turning right. Wall 1 is the one you face when you walk in. A wide lens that also shows a
  bit of the side walls, floor and ceiling works best. The four photos are projected onto one
  **wide 360° strip**: equirectangular, 360° across and 108° tall (54° above and below the
  horizon), exactly 10:3, 4096 × 1229 or 8192 × 2458 (8192 when the photos have the detail),
  horizon on the middle row, wall 1 at the centre column, left and right edges meeting in the
  middle of wall 3 so there is no seam. The photos' field of view, where each one points and its
  eye level are worked out by matching neighbouring photos where they overlap (the four turns
  must add up to a full circle), so the walls join without a step; this needs photos wider than
  90°, such as a phone's 0.5× lens. Where neighbours overlap, each corner is cut along the line where the
  two photos agree best, so nothing shows twice, then blended per level of detail with their
  colour evened out, so the join does not show. Photos that do not overlap are each spread over
  their wall's 90° as before, and neighbouring walls cross-fade where both photos reach
  past the corner and their exposure is evened out towards each corner; above and below the
  photos the strip runs into the ceiling and floor colour. Saved as WebP at 2048, 4096 and
  8192 px wide.
- **Or one 360° photo** per room, as `panorama`: a full 2:1 equirectangular image, or a wide
  strip (10:3 for 108°), whose vertical coverage is worked out from its shape.
- JPEG, PNG, WebP, TIFF, AVIF or HEIF. Each photo is saved as WebP at 1024, 2048 and 4096 px
  wide (never upscaled), plus a 480×360 thumbnail.

## What you get back

`createTour` returns:

| Field | What it is |
| --- | --- |
| `config` | `TourConfig`: the tour. Rooms with their plan outlines, one `equirectangular` photo per visited room (the stitched strip for four walls, with `latScale: 0.6, horizon: 0.5, maxFov: 108, maxPitch: 0`), door hotspots with the room they lead to, the floor plan's doorways, windows and entrance, and the start photo. |
| `manifest` | `PhotoManifest`: per photo, its size, available widths and a tiny blurred placeholder (`data:` URL) to show while it loads. |
| `images` | `{ path, data, contentType }[]`: every image the config refers to. Store each so it is served at `path`. |
| `builder` | `TourBuilder`: the editable state the tour came from (rooms, centres, wall-1 bearings, doors). Change it and call `generateTour(builder, title, { readImage })` to regenerate. |

Image paths in the config follow `${image.base}-${width}.webp`. To serve them from a CDN,
prefix `base` with your host when rendering, or pass a full URL folder as `imageDir`.

Plan coordinates are in tenths of a metre; yaw angles are degrees clockwise from plan-up.

## Lower-level API

- `readReleveu(pdf, { ai? })`: table (room numbers, names, areas, totals, cadastral unit) and,
  when the drawing can be read, room geometry.
- `extractReleveu(pdf)`: the same without the AI fallback.
- `builderFromReleveu(releveu, file, previous)`, `defaultYaws(builder)`, `builderProblems(builder)`,
  `generateTour(builder, title, { readImage, onProgress })`, `builderFromTour(tour)`.
- `processPhoto(buffer, name, dir, widths?)`: WebP variants and thumbnail of one photo.
- `wallsToStrip(walls, { width?, align? })`: four wall photos (`{ data, span?, horizon?, fov?, yaw? }`)
  as one wide 360° strip (PNG), aligned automatically unless a wall gives `span` or `fov`;
  `alignWalls(photos)` returns each photo's `{ fov, yaw, horizon }`, or null when they do not overlap; `STRIP` holds its format and viewer projection, `projectionForPanorama(w, h)`
  the projection for an uploaded panorama.
- `findCorners(photo)`: where a wall photo's corners sit across it (`[left, right]`, 0 to 1), from
  the longest clear vertical line near each side; null when neither side has one. Box rooms use
  `alignWalls` first and this when the photos do not overlap.
- `geminiPanorama({ apiKey, model?, imageSize? })`: a `drawPanorama` for `createTour` /
  `generateTour` that has Gemini 3 Pro Image ("Nano Banana Pro", Google AI Studio key) draw each
  four-wall room's full 360° from its photos, changing only the joins. It is asked for at 21:9
  4K, then cropped to the strip's 10:3 band (about 6300 × 1900 px, 360° × 108°) and turned to
  the rotation that best matches the stitched strip. One image per room, about $0.24 at 4K at the time of writing (check Google's
  pricing). The edges are evened out so the 360° closes. A drawing whose layout does not match
  the stitched strip (likeness below 0.65), or a failed call, falls back to the stitched strip.
  Up to 3 rooms run at once.
- `generateTour` stitches wall photos only when given `writeImage(file)` to store the strip;
  without it a room's walls are shown as a `box` of four flat images, as before.
  `createTour({ panoramas: false })` does the same: four-wall rooms come back as a `box`.
  Each box wall gets its corners: `fov`/`yaw` from `alignWalls`, else `span` from `findCorners`.
- PDF internals: `readPdf(pdf)` (text and vector paths), `parseTable(texts)`, `detectRooms(page, rows, scale)`,
  `blueprintSvg(page)` (the plan's linework as SVG), and the outline helpers `trace` and `simplify`.
- All types: `TourConfig`, `TourPhoto`, `Projection`, `Hotspot`, `FloorPlan`, `PhotoManifest`, …

## License

MIT
