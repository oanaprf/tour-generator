import { createHash } from "node:crypto";
import sharp, { type Sharp } from "sharp";
import type { PhotoImage } from "./tour/types";

/** One file the caller stores, served at `path` (relative to wherever the tour's images live). */
export interface OutputFile {
  path: string;
  data: Buffer;
  contentType: "image/webp";
}

export const VARIANT_WIDTHS = [1024, 2048, 4096];

const safe = (s: string) => s.replace(/[^A-Za-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "") || "photo";
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex").slice(0, 8);

async function decoded(data: Buffer) {
  const image = sharp(data, { limitInputPixels: 120_000_000 }).rotate();
  const meta = await image.metadata().catch(() => null);
  if (!meta?.format || !["png", "jpeg", "webp", "tiff", "avif", "heif"].includes(meta.format))
    throw new Error("Not a supported image (PNG, JPEG, WebP, TIFF, AVIF or HEIF)");
  return image;
}

/**
 * Turns one photo into the WebP sizes the viewer loads (`${base}-${width}.webp`, by default up to
 * 4096 wide, never upscaled) and a 480×360 thumbnail (`${base}-thumb.webp`). The name carries a
 * hash of the pixels.
 */
export async function processPhoto(
  data: Buffer,
  name: string,
  dir = "",
  variantWidths: number[] = VARIANT_WIDTHS,
): Promise<{ image: PhotoImage; files: OutputFile[] }> {
  const { data: raw, info } = await (await decoded(data)).toBuffer({ resolveWithObject: true });
  const widths = [...new Set(variantWidths.map((w) => Math.min(w, info.width)))].sort((a, b) => a - b);
  const base = `${dir.replace(/\/$/, "")}/${safe(name)}-${digest(data)}`;
  const file = async (suffix: string, img: Sharp): Promise<OutputFile> => ({
    path: `${base}-${suffix}.webp`,
    data: await img.toBuffer(),
    contentType: "image/webp",
  });
  const files = await Promise.all([
    ...widths.map((w) => file(String(w), sharp(raw).resize({ width: w }).webp({ quality: 82 }))),
    file("thumb", sharp(raw).resize({ width: 480, height: 360, fit: "cover" }).webp({ quality: 76 })),
  ]);
  return { image: { base, widths, width: info.width, height: info.height }, files };
}
