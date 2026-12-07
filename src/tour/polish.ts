import sharp from "sharp";
import { STRIP } from "./stitch";

export interface GeminiPanoramaOptions {
  /** A Gemini API key (Google AI Studio). */
  apiKey: string;
  /** Default "gemini-3-pro-image-preview" (Nano Banana Pro). */
  model?: string;
  /** Output size asked for: "2K" or "4K" (default). */
  imageSize?: "2K" | "4K";
  fetch?: typeof fetch;
}

/** Changes whenever the drawing asked for changes, so cached drawings can be told apart. */
export const PANORAMA_VERSION = 1;

/** Below this likeness to the stitched strip, a drawn 360° has moved the room and is not used. */
export const MIN_LIKENESS = 0.65;

const PROMPT = [
  "These four photos were taken from one spot in the middle of a room, turning right by a quarter",
  "turn each time: photo 1 is wall 1, photo 2 wall 2, photo 3 wall 3, photo 4 wall 4.",
  "Neighbouring photos overlap: the right edge of one photo and the left edge of the next show the",
  "same corner of the room.",
  "Create the full 360° equirectangular panorama that a 360° camera on that spot would take: the",
  "whole width is 360°, the horizon runs across the middle, wall 1 is in the centre, wall 2 to its",
  "right, wall 4 to its left, and wall 3 is split between the right and left edges, which must meet",
  "seamlessly.",
  "Use the photos exactly as they are: do not change, move, resize, add or remove anything in the",
  "room. Change only the joins: where neighbouring photos overlap, merge them so each corner and",
  "everything near it appears once, with ceiling light tracks, the ceiling edge, skirting and floor",
  "continuing unbroken.",
  "Above and below what the photos show, continue the ceiling and floor plainly.",
].join(" ");

/** Share of the width at each edge over which the colour step where the 360° closes is evened out. */
const WRAP_EASE = 0.03;

interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType: string; data: string };
}

/**
 * Evens out the colour where the left and right edges meet: per row, the difference between the
 * last and first columns is shared out over a few percent of the width on either side.
 */
export async function closeWrap(image: Buffer): Promise<Buffer> {
  const { data, info } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const ease = Math.max(2, Math.round(w * WRAP_EASE));
  const edge = 3;
  for (let y = 0; y < h; y++)
    for (let c = 0; c < 3; c++) {
      let left = 0,
        right = 0;
      for (let x = 0; x < edge; x++) {
        left += data[(y * w + x) * 3 + c];
        right += data[(y * w + w - 1 - x) * 3 + c];
      }
      const step = (left - right) / edge / 2;
      for (let x = 0; x < ease; x++) {
        const t = 1 - x / ease;
        const share = t * t * step;
        const l = (y * w + x) * 3 + c,
          r = (y * w + w - 1 - x) * 3 + c;
        data[l] = Math.min(255, Math.max(0, Math.round(data[l] - share)));
        data[r] = Math.min(255, Math.max(0, Math.round(data[r] + share)));
      }
    }
  return sharp(data, { raw: { width: w, height: h, channels: 3 } })
    .withIccProfile("srgb")
    .jpeg({ quality: 95, chromaSubsampling: "4:4:4" })
    .toBuffer();
}

/**
 * How alike a drawn 360° is to the stitched strip, over the strip's 108° band: correlation of
 * small greyscale copies, −1 to 1. A drawing that moved or rearranged the room scores low.
 */
export async function panoramaLikeness(strip: Buffer, drawn: Buffer) {
  const meta = await sharp(drawn).metadata();
  const w = meta.width!,
    h = meta.height!;
  const cover = Math.min(180, (360 * h) / w);
  const keep = Math.min(h, Math.round((h * STRIP.halfHeight * 2) / cover));
  const band = await sharp(drawn)
    .extract({ left: 0, top: Math.round((h - keep) / 2), width: w, height: keep })
    .toBuffer();
  const small = (img: Buffer) =>
    sharp(img).resize(256, 77, { fit: "fill" }).greyscale().blur(1.5).raw().toBuffer();
  const [x, y] = await Promise.all([small(strip), small(band)]);
  let sx = 0,
    sy = 0,
    sxy = 0,
    sxx = 0,
    syy = 0;
  const n = x.length;
  for (let i = 0; i < n; i++) {
    sx += x[i];
    sy += y[i];
    sxy += x[i] * y[i];
    sxx += x[i] * x[i];
    syy += y[i] * y[i];
  }
  const cov = sxy - (sx * sy) / n;
  return cov / Math.sqrt((sxx - (sx * sx) / n) * (syy - (sy * sy) / n) || 1);
}

/**
 * A `drawPanorama` that has Gemini draw a room's full 360° from its four wall photos, changing
 * only the joins, at 21:9 (360° × about 154°). The edges are evened out so the 360° closes.
 */
export function geminiPanorama(options: GeminiPanoramaOptions) {
  const { apiKey, model = "gemini-3-pro-image-preview", imageSize = "4K", fetch: call = fetch } = options;
  return async (walls: Buffer[]): Promise<Buffer> => {
    if (walls.length !== 4) throw new Error("Give exactly 4 wall photos");
    const photos = await Promise.all(
      walls.map(async (w) =>
        (
          await sharp(w, { limitInputPixels: 120_000_000 })
            .rotate()
            .resize({ width: 1536, withoutEnlargement: true })
            .jpeg({ quality: 90 })
            .toBuffer()
        ).toString("base64"),
      ),
    );
    const res = await call(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: PROMPT },
                ...photos.map((data) => ({ inlineData: { mimeType: "image/jpeg", data } })),
              ],
            },
          ],
          generationConfig: {
            responseModalities: ["IMAGE"],
            imageConfig: { aspectRatio: "21:9", imageSize },
          },
        }),
      },
    );
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as {
      candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
    };
    const parts = body.candidates?.[0]?.content?.parts ?? [];
    const picture = parts.filter((p) => p.inlineData && !p.thought).at(-1)?.inlineData;
    if (!picture) {
      const why = body.candidates?.[0]?.finishReason ?? parts.find((p) => p.text)?.text ?? "no image";
      throw new Error(`Gemini returned no image: ${String(why).slice(0, 200)}`);
    }
    return closeWrap(Buffer.from(picture.data, "base64"));
  };
}
