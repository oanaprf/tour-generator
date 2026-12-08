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
export const PANORAMA_VERSION = 4;

/** Below this likeness to the stitched strip, a drawn 360° has moved the room and is not used. */
export const MIN_LIKENESS = 0.65;

const PROMPT =
  "generate an ultra-wide 360° panoramic POV from a central, eye-level position, with curved perspective distortion and continuous horizontal coverage of the interior. The image includes a soft, muted (pick color from ceiling) band above the ceiling and a band below the floor(same color as the floor), both following irregular, gently curved boundaries that frame the panoramic view. The band should occupy together top-bottom 1/2 of the height of the 360. Do not change any furniture or item in the images, just join them together keeping in mind there should be no duplication at the corners - the join should not be a line, they should continue seamlessly. Resolution should be 4k, aspect ratio 3.336:1, format webp, lossless compression. Make sure the vertical start and end of the 360 blend seamlessly into one of the corners and no duplicate information appears";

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
  const { data, info } = await sharp(image)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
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

/** Crops the drawing to the strip's 10:3 band (360° × 108°), through its middle. */
export async function cropToStrip(image: Buffer): Promise<Buffer> {
  const { width: w, height: h } = await sharp(image).metadata();
  const keep = Math.min(h!, Math.round((w! * 3) / 10));
  return sharp(image)
    .extract({
      left: 0,
      top: Math.round((h! - keep) / 2),
      width: w!,
      height: keep,
    })
    .jpeg({ quality: 95, chromaSubsampling: "4:4:4" })
    .toBuffer();
}

/** Turns a 360° round by `shift` of its width (positive: content moves left). */
export async function turnPanorama(
  image: Buffer,
  shift: number,
): Promise<Buffer> {
  const { data, info } = await sharp(image)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const by = (((Math.round(shift * w) % w) + w) % w) * 3;
  const out = Buffer.alloc(data.length);
  for (let y = 0; y < h; y++) {
    const row = y * w * 3;
    data.copy(out, row, row + by, row + w * 3);
    data.copy(out, row + w * 3 - by, row, row + by);
  }
  return sharp(out, { raw: { width: w, height: h, channels: 3 } })
    .withIccProfile("srgb")
    .jpeg({ quality: 95, chromaSubsampling: "4:4:4" })
    .toBuffer();
}

const FIT_W = 256,
  FIT_H = 77;

function correlation(x: Buffer, y: Buffer, shift: number) {
  let sx = 0,
    sy = 0,
    sxy = 0,
    sxx = 0,
    syy = 0;
  const n = x.length;
  for (let r = 0; r < FIT_H; r++)
    for (let c = 0; c < FIT_W; c++) {
      const a = x[r * FIT_W + c],
        b = y[r * FIT_W + ((c + shift) % FIT_W)];
      sx += a;
      sy += b;
      sxy += a * b;
      sxx += a * a;
      syy += b * b;
    }
  const cov = sxy - (sx * sy) / n;
  return cov / Math.sqrt((sxx - (sx * sx) / n) * (syy - (sy * sy) / n) || 1);
}

/**
 * How alike a drawn 360° is to the stitched strip over the strip's 108° band (correlation of small
 * greyscale copies, −1 to 1), at the turn of the drawing that matches best.
 */
export async function panoramaFit(strip: Buffer, drawn: Buffer) {
  const meta = await sharp(drawn).metadata();
  const w = meta.width!,
    h = meta.height!;
  const cover = Math.min(180, (360 * h) / w);
  const keep = Math.min(h, Math.round((h * STRIP.halfHeight * 2) / cover));
  const band = await sharp(drawn)
    .extract({
      left: 0,
      top: Math.round((h - keep) / 2),
      width: w,
      height: keep,
    })
    .toBuffer();
  const small = (img: Buffer) =>
    sharp(img)
      .resize(FIT_W, FIT_H, { fit: "fill" })
      .greyscale()
      .blur(1.5)
      .raw()
      .toBuffer();
  const [x, y] = await Promise.all([small(strip), small(band)]);
  let best = { likeness: -1, shift: 0 };
  for (let s = 0; s < FIT_W; s++) {
    const likeness = correlation(x, y, s);
    if (likeness > best.likeness) best = { likeness, shift: s / FIT_W };
  }
  return best;
}

/**
 * A `drawPanorama` that has Gemini draw a room's full 360° from its four wall photos, changing
 * only the joins; returned as the strip's 10:3 band with the edges closed.
 */
export function geminiPanorama(options: GeminiPanoramaOptions) {
  const {
    apiKey,
    model = "gemini-3-pro-image-preview",
    imageSize = "4K",
    fetch: call = fetch,
  } = options;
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
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: PROMPT },
                ...photos.map((data) => ({
                  inlineData: { mimeType: "image/jpeg", data },
                })),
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
    if (!res.ok)
      throw new Error(
        `Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`,
      );
    const body = (await res.json()) as {
      candidates?: {
        content?: { parts?: GeminiPart[] };
        finishReason?: string;
      }[];
    };
    const parts = body.candidates?.[0]?.content?.parts ?? [];
    const picture = parts
      .filter((p) => p.inlineData && !p.thought)
      .at(-1)?.inlineData;
    if (!picture) {
      const why =
        body.candidates?.[0]?.finishReason ??
        parts.find((p) => p.text)?.text ??
        "no image";
      throw new Error(`Gemini returned no image: ${String(why).slice(0, 200)}`);
    }
    return cropToStrip(await closeWrap(Buffer.from(picture.data, "base64")));
  };
}
