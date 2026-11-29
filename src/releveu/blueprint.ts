import type { PdfPage } from "./pdf";

/** The plans' pale blue-white linework. */
const LINE = "rgb(214,226,245)";
/** Points: paths closer than this belong to the same cluster. */
const GAP = 1.5;

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const boxOf = (pts: number[][]): Box => ({
  x0: Math.min(...pts.map((p) => p[0])),
  y0: Math.min(...pts.map((p) => p[1])),
  x1: Math.max(...pts.map((p) => p[0])),
  y1: Math.max(...pts.map((p) => p[1])),
});
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/**
 * The unit's drawing cut out of its releveu and restyled like the floor plans: light lines on
 * transparency, to sit on the site's navy. A releveu is one sheet with the drawing, a title
 * block, a room table and a signature box; the drawing is the cluster of touching paths with
 * the most strokes (wall hatching makes it by far the densest). Returns an SVG, or null when
 * the sheet has no drawing to speak of.
 */
export function blueprintSvg(page: PdfPage, width = 1400): string | null {
  // Every path's box, leaving out the sheet's own frame.
  const frame = (b: Box) => b.x1 - b.x0 > 0.9 * page.width || b.y1 - b.y0 > 0.9 * page.height;
  const items = [
    ...page.strokes.map((s, i) => ({
      kind: "stroke" as const,
      i,
      box: boxOf(
        s.segments.flatMap(([a, b, c, d]) => [
          [a, b],
          [c, d],
        ]),
      ),
    })),
    ...page.fills.map((f, i) => ({ kind: "fill" as const, i, box: boxOf(f.points) })),
  ].filter((it) => !frame(it.box));
  if (items.length === 0) return null;

  // Union-find over boxes that touch, sweeping left to right.
  const parent = items.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const order = items.map((_, i) => i).sort((a, b) => items[a].box.x0 - items[b].box.x0);
  for (let n = 0; n < order.length; n++) {
    const a = items[order[n]].box;
    for (let m = n + 1; m < order.length; m++) {
      const b = items[order[m]].box;
      if (b.x0 - GAP > a.x1 + GAP) break;
      if (b.y0 - GAP <= a.y1 + GAP && a.y0 - GAP <= b.y1 + GAP) parent[find(order[n])] = find(order[m]);
    }
  }
  const count = new Map<number, number>();
  for (let i = 0; i < items.length; i++)
    if (items[i].kind === "stroke") count.set(find(i), (count.get(find(i)) ?? 0) + 1);
  const top = [...count].sort((a, b) => b[1] - a[1])[0];
  if (!top || top[1] < 30) return null;
  const members = items.filter((_, i) => find(i) === top[0]);
  const all = members.map((m) => m.box);
  const pad = 6;
  const x0 = Math.min(...all.map((b) => b.x0)) - pad,
    y0 = Math.min(...all.map((b) => b.y0)) - pad;
  const w = Math.max(...all.map((b) => b.x1)) + pad - x0,
    h = Math.max(...all.map((b) => b.y1)) + pad - y0;
  const k = width / w;
  const n = (v: number) => Math.round(v * 100) / 100;

  const parts: string[] = [];
  for (const m of members) {
    if (m.kind === "stroke") {
      const s = page.strokes[m.i];
      const d = s.segments
        .map(([a, b, c, e]) => `M${n((a - x0) * k)},${n((b - y0) * k)}L${n((c - x0) * k)},${n((e - y0) * k)}`)
        .join("");
      parts.push(`<path d="${d}" stroke-width="${n(Math.max(s.width * k, 1.3))}"/>`);
    } else {
      const f = page.fills[m.i];
      parts.push(
        `<polygon points="${f.points.map(([x, y]) => `${n((x - x0) * k)},${n((y - y0) * k)}`).join(" ")}" fill="${LINE}" stroke="none"/>`,
      );
    }
  }
  // Dimensions and room numbers that sit on the drawing.
  for (const t of page.texts) {
    if (t.left < x0 || t.left > x0 + w || t.base < y0 || t.base > y0 + h) continue;
    const x = n((t.left - x0) * k),
      y = n((t.base - y0) * k);
    parts.push(
      `<text x="${x}" y="${y}" font-size="${n(t.size * k)}" transform="rotate(${n(t.angle)} ${x} ${y})" fill="${LINE}" stroke="none">${esc(t.str)}</text>`,
    );
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${Math.round(h * k)}" viewBox="0 0 ${width} ${n(h * k)}" fill="none" stroke="${LINE}" stroke-linecap="round" stroke-linejoin="round" font-family="Arial, Helvetica, sans-serif">${parts.join("")}</svg>`;
}
