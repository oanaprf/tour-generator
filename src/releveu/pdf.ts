import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";

export interface TextItem {
  str: string;
  /** Centre of the text, in page points with the origin top-left (as the page is displayed). */
  x: number;
  y: number;
  /** Left edge and baseline, same space. */
  left: number;
  base: number;
  /** Direction the text runs in, degrees clockwise on screen, and its font size in points. */
  angle: number;
  size: number;
}

export type Segment = [x1: number, y1: number, x2: number, y2: number];

export interface Stroke {
  /** Line width in page points. */
  width: number;
  segments: Segment[];
  /** True when the path contains curves (door swings, label circles). */
  curved: boolean;
}

export interface Fill {
  points: [number, number][];
  area: number;
}

export interface PdfPage {
  width: number;
  height: number;
  texts: TextItem[];
  strokes: Stroke[];
  fills: Fill[];
}

type Matrix = [number, number, number, number, number, number];
const mul = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m: Matrix, x: number, y: number): [number, number] => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
];

const shoelace = (pts: [number, number][]) => {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
};

/** Reads page 1 of a releveu: its text with positions, and every stroked or filled path as line segments. */
export async function readPdf(data: Uint8Array): Promise<PdfPage> {
  const task = getDocument({ data: new Uint8Array(data), useSystemFonts: true, verbosity: 0 });
  const doc = await task.promise;
  try {
    const page = await doc.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    const base = viewport.transform as Matrix;

    const content = await page.getTextContent();
    const texts: TextItem[] = [];
    for (const item of content.items) {
      if (!("str" in item) || !item.str.trim()) continue;
      const m = mul(base, item.transform as Matrix);
      // The run's own axes, so centring works on rotated pages and rotated text alike.
      const len = Math.hypot(m[0], m[1]) || 1;
      const ux = m[0] / len;
      const uy = m[1] / len;
      const h = item.height || len;
      texts.push({
        str: item.str.trim(),
        left: m[4],
        base: m[5],
        angle: (Math.atan2(m[1], m[0]) * 180) / Math.PI,
        size: len,
        x: m[4] + (ux * item.width) / 2 + (uy * h) / 3,
        y: m[5] + (uy * item.width) / 2 - (ux * h) / 3,
      });
    }

    const ops = await page.getOperatorList();
    const strokes: Stroke[] = [];
    const fills: Fill[] = [];
    let ctm = base;
    let lineWidth = 1;
    const stack: { ctm: Matrix; lineWidth: number }[] = [];
    const STROKE = new Set([
      OPS.stroke,
      OPS.closeStroke,
      OPS.fillStroke,
      OPS.eoFillStroke,
      OPS.closeFillStroke,
      OPS.closeEOFillStroke,
    ]);
    const FILL = new Set([
      OPS.fill,
      OPS.eoFill,
      OPS.fillStroke,
      OPS.eoFillStroke,
      OPS.closeFillStroke,
      OPS.closeEOFillStroke,
    ]);

    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const args = ops.argsArray[i];
      if (fn === OPS.save) stack.push({ ctm, lineWidth });
      else if (fn === OPS.restore) {
        const s = stack.pop();
        if (s) ({ ctm, lineWidth } = s);
      } else if (fn === OPS.transform) ctm = mul(ctm, args as Matrix);
      else if (fn === OPS.setLineWidth) lineWidth = args[0];
      else if (fn === OPS.constructPath) {
        const paint = args[0] as number;
        const d = args[1]?.[0] as ArrayLike<number> | undefined;
        if (!d || (!STROKE.has(paint) && !FILL.has(paint))) continue;
        const subpaths: [number, number][][] = [];
        let cur: [number, number][] = [];
        let curved = false;
        let last: [number, number] = [0, 0];
        for (let k = 0; k < d.length;) {
          const op = d[k++];
          if (op === 0) {
            if (cur.length > 1) subpaths.push(cur);
            last = [d[k], d[k + 1]];
            cur = [apply(ctm, last[0], last[1])];
            k += 2;
          } else if (op === 1) {
            last = [d[k], d[k + 1]];
            cur.push(apply(ctm, last[0], last[1]));
            k += 2;
          } else if (op === 2) {
            const [x0, y0] = last;
            const [x1, y1, x2, y2, x3, y3] = [d[k], d[k + 1], d[k + 2], d[k + 3], d[k + 4], d[k + 5]];
            for (let s = 1; s <= 10; s++) {
              const t = s / 10;
              const u = 1 - t;
              cur.push(
                apply(
                  ctm,
                  u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
                  u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
                ),
              );
            }
            last = [x3, y3];
            curved = true;
            k += 6;
          } else if (op === 3) {
            last = [d[k + 2], d[k + 3]];
            cur.push(apply(ctm, last[0], last[1]));
            curved = true;
            k += 4;
          } else if (op === 4) {
            if (cur.length) cur.push(cur[0]);
          } else break;
        }
        if (cur.length > 1) subpaths.push(cur);
        const closing =
          paint === OPS.closeStroke || paint === OPS.closeFillStroke || paint === OPS.closeEOFillStroke;
        if (STROKE.has(paint)) {
          const segments: Segment[] = [];
          for (const sp of subpaths) {
            const pts = closing ? [...sp, sp[0]] : sp;
            for (let j = 1; j < pts.length; j++)
              segments.push([pts[j - 1][0], pts[j - 1][1], pts[j][0], pts[j][1]]);
          }
          const scale = Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]));
          if (segments.length) strokes.push({ width: lineWidth * scale, segments, curved });
        }
        if (FILL.has(paint))
          for (const sp of subpaths) if (sp.length >= 3) fills.push({ points: sp, area: shoelace(sp) });
      }
    }
    return { width: viewport.width, height: viewport.height, texts, strokes, fills };
  } finally {
    await task.destroy();
  }
}
