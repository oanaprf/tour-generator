import sharp, { type Sharp } from "sharp";
import { seamBlend, type Band } from "./seam";

export interface GeminiPolisherOptions {
  /** A Gemini API key (Google AI Studio). */
  apiKey: string;
  /** Default "gemini-3-pro-image-preview" (Nano Banana Pro). */
  model?: string;
  /** Output size asked for: "2K" or "4K" (default). */
  imageSize?: "2K" | "4K";
  /** Below this likeness to the stitched strip (0 to 1), the redraw is rejected. Default 0.6. */
  minLikeness?: number;
  fetch?: typeof fetch;
}

const PROMPT = [
  "This is a 360° equirectangular panorama of one room, stitched from four photos taken from the",
  "middle of the room. Its right edge continues into its left edge. Redraw it as one seamless",
  "photograph of the same room. Keep every object, its position, size, shape and colour, the walls,",
  "windows, doors, ceiling and floor exactly where they are. Only remove visible joins, doubled or",
  "cut-off objects at the joins and colour steps, continuing walls, ceiling and floor naturally.",
  "Do not add, remove or move furniture. Keep the flat grey bands at the top and bottom flat grey.",
].join(" ");

/** Share of the strip's width repeated on the right, so the model sees the wrap-around. */
const WRAP = 0.1;
/** Widest ratio Gemini draws. */
const RATIO = 21 / 9;
const GREY = { r: 128, g: 128, b: 128 };

/** The strip with its first columns repeated on the right, padded grey to 21:9. */
export async function prepareStrip(png: Buffer) {
  const meta = await sharp(png).metadata();
  const width = meta.width!,
    height = meta.height!;
  const extra = Math.round(width * WRAP);
  const wide = width + extra;
  const tall = Math.max(height, Math.round(wide / RATIO));
  const top = Math.floor((tall - height) / 2);
  const head = await sharp(png).extract({ left: 0, top: 0, width: extra, height }).toBuffer();
  const image = await sharp({ create: { width: wide, height: tall, channels: 3, background: GREY } })
    .composite([
      { input: png, left: 0, top },
      { input: head, left: width, top },
    ])
    .jpeg({ quality: 92 })
    .toBuffer();
  return { image, width, height, extra, wide, tall, top };
}

async function band(img: Sharp, left: number, width: number, height: number): Promise<Band> {
  const { data } = await img
    .clone()
    .extract({ left, top: 0, width, height })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { w: width, h: height, px: Float32Array.from(data) };
}

/**
 * Takes the redrawn picture back to the strip: grey padding cut off, the original size, and the
 * repeated columns joined onto the start along the best cut so the 360° closes without a seam.
 */
export async function restoreStrip(drawn: Buffer, prep: Awaited<ReturnType<typeof prepareStrip>>) {
  const { width, height, extra, wide, tall, top } = prep;
  const { data, info } = await sharp(drawn)
    .removeAlpha()
    .resize(wide, tall, { fit: "fill", kernel: "lanczos3" })
    .extract({ left: 0, top, width: wide, height })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const all = sharp(data, { raw: { width: info.width, height, channels: 3 } });
  // The repeated columns run on from the right edge, the originals into the rest of the strip.
  const joined = seamBlend(await band(all, width, extra, height), await band(all, 0, extra, height));
  const out = await all.clone().extract({ left: 0, top: 0, width, height }).raw().toBuffer();
  for (let y = 0; y < height; y++)
    for (let x = 0; x < extra; x++)
      for (let c = 0; c < 3; c++) {
        const v = Math.round(joined.px[(y * extra + x) * 3 + c]);
        out[(y * width + x) * 3 + c] = Math.min(255, Math.max(0, v));
      }
  return sharp(out, { raw: { width, height, channels: 3 } }).withIccProfile("srgb").png().toBuffer();
}

/** How alike two images are in layout: correlation of small greyscale copies, −1 to 1. */
export async function likeness(a: Buffer, b: Buffer) {
  const small = (img: Buffer) =>
    sharp(img).resize(256, 77, { fit: "fill" }).greyscale().blur(1).raw().toBuffer();
  const [x, y] = await Promise.all([small(a), small(b)]);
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

interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType: string; data: string };
}

/**
 * A `polishStrip` that has Gemini redraw each stitched strip as one seamless photo of the room,
 * keeping its layout. Rejects a redraw that strays too far from the strip.
 */
export function geminiPolisher(options: GeminiPolisherOptions) {
  const {
    apiKey,
    model = "gemini-3-pro-image-preview",
    imageSize = "4K",
    minLikeness = 0.6,
    fetch: call = fetch,
  } = options;
  return async (png: Buffer): Promise<Buffer> => {
    const prep = await prepareStrip(png);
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
                { inlineData: { mimeType: "image/jpeg", data: prep.image.toString("base64") } },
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
    const strip = await restoreStrip(Buffer.from(picture.data, "base64"), prep);
    const alike = await likeness(png, strip);
    if (alike < minLikeness) throw new Error(`Gemini changed the room too much (likeness ${alike.toFixed(2)})`);
    return strip;
  };
}
