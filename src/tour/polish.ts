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
export const PANORAMA_VERSION = 2;

/** Below this likeness to the stitched strip, a drawn 360° has moved the room and is not used. */
export const MIN_LIKENESS = 0.65;

const PROMPT = `Create an ultra-wide, seamless, photorealistic 360° panoramic image using the four attached photographs of the same room.
The result must resemble an authentic panoramic photograph captured by a professional 360° real estate virtual-tour camera, not an AI-generated architectural rendering.

**1. SOURCE IMAGE INTERPRETATION**
The four attached photographs were captured from the exact same stationary camera position, rotating clockwise by 90 degrees between each photograph.
- Image 1: 0°
- Image 2: 90°
- Image 3: 180°
- Image 4: 270°
Together, they represent the complete 360° surroundings of a single room.
Treat the photographs as actual photographic source material, not creative or interior design references.

**2. CAMERA POSITION AND POINT OF VIEW**
Maintain one fixed optical center throughout the entire panorama.
The viewer must feel physically positioned in the middle of the room, looking outward in every direction.
Do not move the camera backward to fit more objects into the frame. Do not artificially enlarge, deepen, widen or elongate the room.
Preserve the original camera height, viewing distances, spatial relationships and architectural proportions.
Simulate the perspective of a professional spherical 360° camera.

**3. EXTREME PANORAMIC WIDTH, RESOLUTION AND PROJECTION**
Use the highest available native image processing resolution, targeting a final horizontal width of exactly 3840 pixels.
Maintain the original reference panorama aspect ratio of 2048:614, approximately 3.3355:1 (10:3).
Calculate the final image height proportionally from the target width:
Height = round(3840 × 614 ÷ 2048) = 1151 pixels.
Mandatory final output dimensions:
- Width: 3840 pixels
- Height: 1151 pixels
- Aspect ratio: approximately 3.336:1
- Total resolution: approximately 4.42 megapixels
- File format: WebP
- Compression: lossless
Prioritize maximum native spatial resolution, photographic detail and texture fidelity throughout the entire processing workflow.
Do not deliberately generate a lower-resolution image and simply upscale it to meet the required dimensions.
If the native output resolution differs from the requested dimensions, perform a high-quality proportional resampling and minimal vertical cropping to achieve exactly 3840 × 1151 pixels.
The entire horizontal width must represent exactly 360 degrees of rotation.
Each of the four viewing directions must occupy approximately 25% of the total image width, corresponding to 960 horizontal pixels per 90-degree viewing direction.
Apply spherical equirectangular-style reprojection with natural horizontal compression and panoramic curvature, then vertically crop the result to the specified ultra-wide aspect ratio.
Do not stretch or distort the image to achieve the required dimensions. Do not crop the horizontal field of view.
The room must appear compact, spatially accurate and immersive, rather than stretched into a long rectangular interior.
Horizontal architectural lines, ceiling edges, lighting tracks, cabinetry and floor boundaries should follow the natural curvature of spherical panoramic projection.
Vertical architectural lines must remain upright.
Keep the horizon level and approximately centered vertically.
Do not create a conventional wide-angle photograph, a fisheye photograph, a collage or four photographs placed side by side.

**4. EXACT PANORAMIC COMPOSITION**
Arrange the four photographs continuously from left to right in the following order:
Right half of Image 1 → Image 2 → Image 3 → Image 4 → Left half of Image 1.
Image 3 must occupy the center of the panorama.
Image 2 must be positioned to its left.
Image 4 must be positioned to its right.
Image 1 must be split between the extreme left and right edges.
The extreme left and right edges must connect seamlessly when wrapped around a sphere, completing the full 360° rotation.

**5. SEAMLESS PHOTOGRAPHIC STITCHING**
Identify overlapping areas between neighboring source photographs.
Merge corresponding architectural features and objects so that every corner, object and surface appears only once.
Maintain uninterrupted continuity across:
- Walls and room corners
- Ceiling edges and lighting tracks
- Floorboards and flooring patterns
- Skirting boards
- Doors and windows
- Furniture and cabinetry
- Curtains and decorative objects
- Shadows and reflections
Use geometric reprojection, perspective correction and minimal localized seam blending.
Do not create visible transitions, ghosting, duplicated objects, abrupt texture changes or disconnected architectural lines.

**6. ABSOLUTE SOURCE PRESERVATION**
Preserve the original room exactly as photographed.
Do not redesign, restyle, reinterpret, beautify or improve the interior.
Do not add, remove, replace, relocate or independently resize any objects.
Preserve every original furniture piece, architectural element, material, texture, decoration, appliance, light fixture and exterior view.
Maintain the exact original furniture proportions, room layout and relative object positions.
Only modify the apparent geometry where necessary for spherical projection and photographic stitching.

**7. PHOTOGRAPHIC QUALITY AND REALISM**
Match the visual quality of a professionally stitched, high-resolution 360° real estate photograph.
Preserve the original photographic appearance, including natural imperfections, material grain, subtle texture variations and realistic surface details.
Maintain:
- Natural photographic sharpness
- Accurate material textures
- Realistic wood grain and fabric details
- Original exposure and white balance
- Natural daylight intensity
- Original shadow direction and softness
- Accurate reflections
- Balanced contrast
- Consistent color reproduction
- Realistic highlight and shadow detail
- Subtle photographic softness where present in the original images
Do not artificially enhance the lighting, saturation, contrast or sharpness.
Avoid excessive HDR, cinematic color grading, artificial ambient lighting, glossy CGI surfaces, plastic-looking materials, excessive texture smoothing and oversharpening.
The final image must look like an actual camera capture, not a 3D visualization, computer-generated render or AI-reimagined interior.
Prioritize photographic authenticity and source fidelity over aesthetic perfection.

**8. CEILING AND FLOOR COMPLETION**
Where the source photographs do not provide sufficient vertical coverage, extend only the existing ceiling and floor surfaces.
Match their original colors, materials, lighting and perspective.
Keep these extensions minimal, plain and unobtrusive.
Do not invent additional architectural features, furniture, lighting or decorations.
Maintain the natural panoramic curvature of the ceiling and floor.

**9. FINAL OUTPUT REQUIREMENTS**
Generate one continuous ultra-wide 360° panoramic image.
Aspect ratio: 3.34:1 (approximately 10:3).
Horizontal field of view: 360°.
Projection: vertically cropped spherical equirectangular panorama.
Camera position: fixed, central, stationary.
Quality: professional high-resolution real estate photography.
All four viewing directions must be fully represented.
Perfect horizontal wraparound continuity.
No borders, text, watermarks, visible seams, duplicated objects or invented room elements.
The final result must give the viewer the unmistakable impression of standing inside the original room and rotating a full 360 degrees without moving from the camera position.
The task is photographic stitching and spherical reprojection, not creative image generation.`;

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
 * Crops the drawing to the strip's 10:3 band and turns it half way round, so wall 1 (on the edges
 * in the prompt's layout) is in the centre like the stitched strip.
 */
export async function centreWallOne(image: Buffer): Promise<Buffer> {
  const { data, info } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const keep = Math.min(h, Math.round((w * 3) / 10));
  const top = Math.round((h - keep) / 2);
  const half = Math.floor(w / 2);
  const out = Buffer.alloc(w * keep * 3);
  for (let y = 0; y < keep; y++) {
    const row = (top + y) * w * 3;
    data.copy(out, y * w * 3, row + half * 3, row + w * 3);
    data.copy(out, y * w * 3 + (w - half) * 3, row, row + half * 3);
  }
  return sharp(out, { raw: { width: w, height: keep, channels: 3 } })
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
 * only the joins; returned as the strip's 10:3 band with wall 1 in the centre and the edges closed.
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
    return centreWallOne(await closeWrap(Buffer.from(picture.data, "base64")));
  };
}
