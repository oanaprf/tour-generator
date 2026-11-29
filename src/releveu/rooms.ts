import type { PdfPage, Segment, TextItem } from "./pdf";
import type { TableRoom } from "./table";

export type Pt = [x: number, y: number];

export interface DetectedRoom {
  n: number;
  /** Outline in decimetres, walls squared to the axes, origin at the plan's top-left. */
  outline: Pt[];
  /** A point well inside the room, for the camera. */
  centre: Pt;
  /** Area measured from the outline, m². Compared with the table's figure. */
  measured: number;
  /** False when the outline could not be found and a placeholder square stands in for it. */
  found: boolean;
}

export interface Connection {
  a: number;
  b: number;
  /** Where the two rooms meet, in the same space as the outlines. */
  at: Pt;
  /** Length of the opening, m. */
  width: number;
}

export interface ReleveuGeometry {
  /** Plan size in decimetres. */
  width: number;
  height: number;
  /** Degrees the drawing was turned so its walls run along the axes. */
  rotation: number;
  rooms: DetectedRoom[];
  connections: Connection[];
  /** Openings from a room to the outside: glazing, and the front door. */
  exterior: { room: number; at: Pt; width: number }[];
  entrance?: { room: number; at: Pt };
}

/** Grid cells per PDF point. */
const S = 3;
const FREE = 0;
const WALL = 1;
const SOFT = 2;
const NONE = 0;
const OUT = 255;

const POINTS_PER_METRE = 72 / 0.0254;

/**
 * Finds each room's outline and which rooms open onto each other.
 *
 * The drawing is rastered: walls (the heavy lines) are hard barriers, doors, glazing and the
 * dashed open-plan lines are soft ones. Each room is the free area flooded from its circled
 * number. Two rooms are connected where only soft lines stand between them.
 */
export function detectRooms(page: PdfPage, rows: TableRoom[], scale: number): ReleveuGeometry | null {
  const ptPerM = POINTS_PER_METRE / scale;
  const numbers = new Set(rows.map((r) => r.n));

  // Circled numbers on the drawing: bare integers that are not part of the table.
  const tableLeft = Math.min(
    ...page.texts.filter((t) => /^(Hol|Baie|Dormitor|Living)/i.test(t.str)).map((t) => t.left),
    Infinity,
  );
  const tableRows = page.texts.filter((t) => /^\d{1,2}$/.test(t.str) && t.left < tableLeft);
  const tableY = new Set(tableRows.map((t) => Math.round(t.base)));
  const labels = new Map<number, TextItem>();
  for (const t of page.texts) {
    if (!/^\d{1,2}$/.test(t.str) || !numbers.has(Number(t.str))) continue;
    if (
      tableRows.includes(t) &&
      page.texts.some((o) => o !== t && Math.abs(o.base - t.base) < 3 && /[a-z]{3}/i.test(o.str))
    )
      continue;
    if (!labels.has(Number(t.str))) labels.set(Number(t.str), t);
  }
  void tableY;
  if (labels.size === 0) return null;

  // Work in a window around the drawing.
  const lx = [...labels.values()].map((t) => t.x);
  const ly = [...labels.values()].map((t) => t.y);
  const pad = 5 * ptPerM;
  const x0 = Math.max(0, Math.min(...lx) - pad);
  const y0 = Math.max(0, Math.min(...ly) - pad);
  const x1 = Math.min(page.width, Math.max(...lx) + pad);
  const y1 = Math.min(page.height, Math.max(...ly) + pad);
  const W = Math.ceil((x1 - x0) * S);
  const H = Math.ceil((y1 - y0) * S);
  const grid = new Uint8Array(W * H);
  const gx = (x: number) => Math.round((x - x0) * S);
  const gy = (y: number) => Math.round((y - y0) * S);

  const stamp = (cx: number, cy: number, r: number, v: number) => {
    for (let y = cy - r; y <= cy + r; y++) {
      if (y < 0 || y >= H) continue;
      for (let x = cx - r; x <= cx + r; x++) {
        if (x < 0 || x >= W) continue;
        const i = y * W + x;
        if (v === WALL || grid[i] === FREE) grid[i] = v;
      }
    }
  };
  const draw = ([ax, ay, bx, by]: Segment, r: number, v: number) => {
    const x = gx(ax),
      y = gy(ay),
      dx = gx(bx) - x,
      dy = gy(by) - y;
    const steps = Math.max(Math.abs(dx), Math.abs(dy), 1);
    for (let s = 0; s <= steps; s++)
      stamp(Math.round(x + (dx * s) / steps), Math.round(y + (dy * s) / steps), r, v);
  };

  // Line weights: walls are the heaviest, the dashed open-plan boundary sits just under them.
  const widths = page.strokes.map((s) => Math.round(s.width * 100) / 100);
  const heavy = Math.max(...widths.filter((w) => w < 3));
  const isWall = (w: number) => w >= heavy - 0.05;
  const isDashed = (w: number) => !isWall(w) && w >= heavy - 0.2;
  const angles = new Float64Array(180);
  for (const stroke of page.strokes) {
    const w = Math.round(stroke.width * 100) / 100;
    if (w < 0.3) continue; // hairlines: page furniture
    const b = bounds(stroke.segments);
    // The circle around a room number is not a barrier.
    if (
      stroke.curved &&
      b.w < 22 &&
      b.h < 22 &&
      [...labels.values()].some((t) => Math.hypot(t.x - b.cx, t.y - b.cy) < 6)
    )
      continue;
    for (const seg of stroke.segments) {
      if (isWall(w)) {
        draw(seg, 1, WALL);
        const len = Math.hypot(seg[2] - seg[0], seg[3] - seg[1]);
        // Long runs only: hatching inside thick walls is drawn at the same weight, at its own angle.
        const a = ((Math.atan2(seg[3] - seg[1], seg[2] - seg[0]) * 180) / Math.PI + 360) % 90;
        if (len > 1.2 * ptPerM) angles[Math.round(a * 2) % 180] += len;
      } else draw(seg, isDashed(w) ? 5 : 1, SOFT);
    }
  }

  // Distance from every cell to the nearest wall line, up to D: half the widest doorway.
  // Treating everything within D of a wall as solid closes door gaps that are drawn open.
  const D = Math.round(0.48 * ptPerM * S);
  const near = new Uint8Array(W * H); // 1 = within D of a wall
  {
    let frontier: number[] = [];
    for (let i = 0; i < W * H; i++) if (grid[i] === WALL) ((near[i] = 1), frontier.push(i));
    for (let d = 1; d <= D && frontier.length; d++) {
      const next: number[] = [];
      // Alternate 4- and 8-neighbour steps: close to a round brush.
      const diagonal = d % 2 === 0;
      for (const i of frontier) {
        const x = i % W,
          y = (i / W) | 0;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            if ((!dx && !dy) || (!diagonal && dx && dy)) continue;
            const nx = x + dx,
              ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
            const j = ny * W + nx;
            if (near[j]) continue;
            near[j] = 1;
            next.push(j);
          }
      }
      frontier = next;
    }
  }
  const core = (i: number) => grid[i] === FREE && !near[i];

  // Step 1: flood each room's core from its circled number, and the outside from the window's edge.
  const label = new Uint8Array(W * H);
  const queue = new Int32Array(W * H);
  let tail = 0;
  const flood = (start: number, id: number) => {
    let head = tail;
    queue[tail++] = start;
    label[start] = id;
    while (head < tail) {
      const i = queue[head++];
      const x = i % W;
      for (const j of [i - 1, i + 1, i - W, i + W]) {
        if (j < 0 || j >= W * H || label[j] !== NONE || !core(j)) continue;
        if ((j === i - 1 && x === 0) || (j === i + 1 && x === W - 1)) continue;
        label[j] = id;
        queue[tail++] = j;
      }
    }
  };
  for (let x = 0; x < W; x++)
    for (const i of [x, (H - 1) * W + x]) if (core(i) && label[i] === NONE) flood(i, OUT);
  for (let y = 0; y < H; y++)
    for (const i of [y * W, y * W + W - 1]) if (core(i) && label[i] === NONE) flood(i, OUT);

  const nearest = (cx: number, cy: number, r: number, ok: (i: number) => boolean) => {
    for (let k = 0; k <= r; k++)
      for (let y = cy - k; y <= cy + k; y++)
        for (let x = cx - k; x <= cx + k; x++) {
          if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) !== k) continue;
          const i = y * W + x;
          if (x >= 0 && y >= 0 && x < W && y < H && label[i] === NONE && ok(i)) return i;
        }
    return -1;
  };
  const leaked = new Set<number>();
  for (const [n, t] of labels) {
    const cx = gx(t.x),
      cy = gy(t.y);
    if (label[cy * W + cx] === OUT) {
      leaked.add(n); // the number sits in the open: the room is not closed off from outside
      continue;
    }
    // A room too narrow to have a core still gets its number's own cell to grow from.
    let start = nearest(cx, cy, Math.round(0.7 * ptPerM * S), core);
    if (start < 0) start = nearest(cx, cy, 12, (i) => grid[i] !== WALL);
    if (start < 0) leaked.add(n);
    else flood(start, n);
  }

  // Step 2: grow every area at the same pace through doors, glazing and dashed lines (never through
  // walls) until they meet. Cores already reach to within D of each doorway, so they meet inside it.
  for (let head = 0; head < tail; head++) {
    const i = queue[head];
    const x = i % W;
    for (const j of [i - 1, i + 1, i - W, i + W]) {
      if (j < 0 || j >= W * H || label[j] !== NONE || grid[j] === WALL) continue;
      if ((j === i - 1 && x === 0) || (j === i + 1 && x === W - 1)) continue;
      label[j] = label[i];
      queue[tail++] = j;
    }
  }

  // Deskew: the angle most wall length runs at.
  let peak = 0;
  for (let a = 0; a < 180; a++) if (angles[a] > angles[peak]) peak = a;
  let rotation = peak / 2;
  if (rotation > 45) rotation -= 90;
  const cos = Math.cos((-rotation * Math.PI) / 180),
    sin = Math.sin((-rotation * Math.PI) / 180);
  const dmPerCell = 10 / (ptPerM * S);
  const turn = (x: number, y: number): Pt => [
    (x * cos - y * sin) * dmPerCell,
    (x * sin + y * cos) * dmPerCell,
  ];

  const raw: { n: number; outline: Pt[]; centre: Pt; measured: number; found: boolean }[] = [];
  for (const row of rows) {
    const t = labels.get(row.n);
    if (!t) continue;
    const mask = new Uint8Array(W * H);
    let cells = 0;
    for (let i = 0; i < W * H; i++) if (label[i] === row.n) ((mask[i] = 1), cells++);
    const closed = close(mask, W, H, 2);
    let area = 0;
    for (let i = 0; i < W * H; i++) area += closed[i];
    const measured = area / (ptPerM * S) ** 2;
    const ok = !leaked.has(row.n) && cells > 0 && measured > row.area * 0.6 && measured < row.area * 1.6;
    if (!ok) {
      const half = (Math.sqrt(row.area) * ptPerM * S) / 2;
      const cx = gx(t.x),
        cy = gy(t.y);
      raw.push({
        n: row.n,
        outline: [
          turn(cx - half, cy - half),
          turn(cx + half, cy - half),
          turn(cx + half, cy + half),
          turn(cx - half, cy + half),
        ],
        centre: turn(cx, cy),
        measured: Math.round(measured * 10) / 10,
        found: false,
      });
      continue;
    }
    const outline = simplify(trace(closed, W, H), 0.9 * S).map(([x, y]) => turn(x, y));
    const c = deepest(closed, W, H);
    raw.push({
      n: row.n,
      outline: square(outline),
      centre: turn(c[0], c[1]),
      measured: Math.round(measured * 10) / 10,
      found: true,
    });
  }
  if (raw.length === 0) return null;

  // Openings: where two areas touch.
  const pairs = new Map<string, number[]>();
  for (let i = 0; i < W * H; i++) {
    const a = label[i];
    if (a === NONE || a === OUT) continue;
    for (const j of [i + 1, i + W]) {
      if (j >= W * H || (j === i + 1 && i % W === W - 1)) continue;
      const b = label[j];
      if (b === NONE || b === a) continue;
      const key = b === OUT || a < b ? `${a}:${b}` : `${b}:${a}`;
      const list = pairs.get(key);
      if (list) list.push(i);
      else pairs.set(key, [i]);
    }
  }
  for (let i = 0; i < W * H; i++) {
    // The outside seen from the room's side as well.
    if (label[i] !== OUT) continue;
    for (const j of [i + 1, i + W]) {
      if (j >= W * H || (j === i + 1 && i % W === W - 1)) continue;
      const b = label[j];
      if (b === NONE || b === OUT) continue;
      const list = pairs.get(`${b}:${OUT}`);
      if (list) list.push(j);
      else pairs.set(`${b}:${OUT}`, [j]);
    }
  }
  let connections: Connection[] = [];
  const exterior: ReleveuGeometry["exterior"] = [];
  for (const [key, cellsHit] of pairs) {
    const [a, b] = key.split(":").map(Number);
    for (const cluster of clusters(cellsHit, W, 2 * S)) {
      const width = extent(cluster, W) / (ptPerM * S);
      if (process.env.RELEVEU_DEBUG) console.log("pair", key, cluster.length, width.toFixed(2));
      if (width < 0.45) continue;
      let sx = 0,
        sy = 0;
      for (const i of cluster) ((sx += i % W), (sy += (i / W) | 0));
      const at = turn(sx / cluster.length, sy / cluster.length);
      if (b === OUT) exterior.push({ room: a, at, width: Math.round(width * 100) / 100 });
      else connections.push({ a, b, at, width: Math.round(width * 100) / 100 });
    }
  }

  // One opening per pair of rooms: the widest.
  connections = connections.filter(
    (c) => !connections.some((o) => o !== c && o.a === c.a && o.b === c.b && o.width > c.width),
  );

  // The front door: the opening to outside that the entrance arrow (a small solid shape) points at.
  let entrance: ReleveuGeometry["entrance"];
  let closest = 25;
  for (const f of page.fills) {
    if (f.area < 15 || f.area > 120 || !f.points.every(([x, y]) => x > x0 && x < x1 && y > y0 && y < y1))
      continue;
    const tip = turn(
      gx(f.points.reduce((s, p) => s + p[0], 0) / f.points.length),
      gy(f.points.reduce((s, p) => s + p[1], 0) / f.points.length),
    );
    for (const e of exterior) {
      const d = Math.hypot(e.at[0] - tip[0], e.at[1] - tip[1]);
      if (d < closest) ((closest = d), (entrance = { room: e.room, at: e.at }));
    }
  }

  // Move everything so the plan starts at a small margin from the origin.
  const all = raw.flatMap((r) => r.outline);
  const minX = Math.min(...all.map((p) => p[0])) - 4;
  const minY = Math.min(...all.map((p) => p[1])) - 4;
  const shift = ([x, y]: Pt): Pt => [Math.round((x - minX) * 10) / 10, Math.round((y - minY) * 10) / 10];
  return {
    width: Math.ceil(Math.max(...all.map((p) => p[0])) - minX + 4),
    height: Math.ceil(Math.max(...all.map((p) => p[1])) - minY + 4),
    rotation: Math.round(rotation * 10) / 10,
    rooms: raw.map((r) => ({ ...r, outline: r.outline.map(shift), centre: shift(r.centre) })),
    connections: connections.map((c) => ({ ...c, at: shift(c.at) })),
    exterior: exterior.map((e) => ({ ...e, at: shift(e.at) })),
    entrance: entrance && { room: entrance.room, at: shift(entrance.at) },
  };
}

function bounds(segments: Segment[]) {
  let ax = Infinity,
    ay = Infinity,
    bx = -Infinity,
    by = -Infinity;
  for (const [x1, y1, x2, y2] of segments) {
    ax = Math.min(ax, x1, x2);
    ay = Math.min(ay, y1, y2);
    bx = Math.max(bx, x1, x2);
    by = Math.max(by, y1, y2);
  }
  return { w: bx - ax, h: by - ay, cx: (ax + bx) / 2, cy: (ay + by) / 2 };
}

/** Dilate then erode by r cells: heals the slits that dimension lines cut into a room. */
function close(mask: Uint8Array, W: number, H: number, r: number) {
  const pass = (src: Uint8Array, grow: boolean) => {
    let cur = src;
    for (let k = 0; k < r; k++) {
      const next = new Uint8Array(cur);
      for (let y = 1; y < H - 1; y++)
        for (let x = 1; x < W - 1; x++) {
          const i = y * W + x;
          const any = cur[i - 1] | cur[i + 1] | cur[i - W] | cur[i + W];
          const every = cur[i - 1] & cur[i + 1] & cur[i - W] & cur[i + W];
          if (grow) {
            if (any) next[i] = 1;
          } else if (!every) next[i] = 0;
        }
      cur = next;
    }
    return cur;
  };
  return pass(pass(mask, true), false);
}

/** Outer boundary of the largest blob, walking cell corners with the area on the right. */
export function trace(mask: Uint8Array, W: number, H: number): Pt[] {
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < W && y < H ? mask[y * W + x] : 0);
  let sx = -1,
    sy = -1;
  outer: for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++)
      if (mask[y * W + x]) {
        sx = x;
        sy = y;
        break outer;
      }
  if (sx < 0) return [];
  // Start at the top-left corner of the first filled cell, heading right.
  const pts: Pt[] = [];
  let x = sx,
    y = sy,
    dx = 1,
    dy = 0;
  for (let guard = 0; guard < 4 * W * H; guard++) {
    pts.push([x, y]);
    // Cells ahead-left and ahead-right of the corner, relative to the heading.
    const left = dx === 1 ? at(x, y - 1) : dx === -1 ? at(x - 1, y) : dy === 1 ? at(x, y) : at(x - 1, y - 1);
    const right = dx === 1 ? at(x, y) : dx === -1 ? at(x - 1, y - 1) : dy === 1 ? at(x - 1, y) : at(x, y - 1);
    if (left)
      [dx, dy] = [dy, -dx]; // turn left
    else if (!right) [dx, dy] = [-dy, dx]; // turn right
    x += dx;
    y += dy;
    if (x === sx && y === sy && dx === 1 && dy === 0) break;
    if (x === sx && y === sy && pts.length > 2) break;
  }
  return pts;
}

/** Douglas–Peucker on a closed ring. */
export function simplify(ring: Pt[], eps: number): Pt[] {
  if (ring.length < 4) return ring;
  // Split at the point farthest from the first, so both halves are open polylines.
  let far = 0,
    best = 0;
  for (let i = 1; i < ring.length; i++) {
    const d = Math.hypot(ring[i][0] - ring[0][0], ring[i][1] - ring[0][1]);
    if (d > best) ((best = d), (far = i));
  }
  const dp = (pts: Pt[]): Pt[] => {
    if (pts.length < 3) return pts;
    const [ax, ay] = pts[0],
      [bx, by] = pts[pts.length - 1];
    const len = Math.hypot(bx - ax, by - ay) || 1;
    let idx = 0,
      max = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = Math.abs((by - ay) * pts[i][0] - (bx - ax) * pts[i][1] + bx * ay - by * ax) / len;
      if (d > max) ((max = d), (idx = i));
    }
    if (max <= eps) return [pts[0], pts[pts.length - 1]];
    return [...dp(pts.slice(0, idx + 1)).slice(0, -1), ...dp(pts.slice(idx))];
  };
  return [...dp(ring.slice(0, far + 1)).slice(0, -1), ...dp([...ring.slice(far), ring[0]]).slice(0, -1)];
}

/** Snaps nearly horizontal and vertical edges to the axes, so a deskewed room has true right angles. */
function square(ring: Pt[]): Pt[] {
  const out = ring.map((p) => [...p] as Pt);
  const n = out.length;
  for (let pass = 0; pass < 2; pass++)
    for (let i = 0; i < n; i++) {
      const a = out[i],
        b = out[(i + 1) % n];
      const dx = Math.abs(b[0] - a[0]),
        dy = Math.abs(b[1] - a[1]);
      if (dy < dx * 0.12) a[1] = b[1] = (a[1] + b[1]) / 2;
      else if (dx < dy * 0.12) a[0] = b[0] = (a[0] + b[0]) / 2;
    }
  return out;
}

/** The cell farthest from the room's edge. */
function deepest(mask: Uint8Array, W: number, H: number): Pt {
  const dist = new Int32Array(W * H).fill(-1);
  let frontier: number[] = [];
  for (let i = 0; i < W * H; i++) if (!mask[i]) ((dist[i] = 0), frontier.push(i));
  // Only the ring around the mask matters, but a full BFS is cheap at this size.
  let last = 0;
  while (frontier.length) {
    const next: number[] = [];
    for (const i of frontier) {
      const x = i % W;
      for (const j of [i - 1, i + 1, i - W, i + W]) {
        if (j < 0 || j >= W * H || dist[j] >= 0) continue;
        if ((j === i - 1 && x === 0) || (j === i + 1 && x === W - 1)) continue;
        dist[j] = dist[i] + 1;
        next.push(j);
        last = j;
      }
    }
    frontier = next;
  }
  return [last % W, (last / W) | 0];
}

/** Groups cells that lie within `gap` of each other. */
function clusters(cells: number[], W: number, gap: number): number[][] {
  const pts = cells.map((i) => [i % W, (i / W) | 0, i] as const);
  const group = new Int32Array(pts.length).fill(-1);
  const out: number[][] = [];
  for (let s = 0; s < pts.length; s++) {
    if (group[s] >= 0) continue;
    const id = out.length;
    const members = [pts[s][2]];
    group[s] = id;
    const stack = [s];
    while (stack.length) {
      const k = stack.pop()!;
      for (let j = 0; j < pts.length; j++) {
        if (group[j] >= 0) continue;
        if (Math.abs(pts[j][0] - pts[k][0]) <= gap && Math.abs(pts[j][1] - pts[k][1]) <= gap) {
          group[j] = id;
          members.push(pts[j][2]);
          stack.push(j);
        }
      }
    }
    out.push(members);
  }
  return out;
}

/** The longest span of a cluster, in cells. */
function extent(cells: number[], W: number) {
  let ax = Infinity,
    ay = Infinity,
    bx = -Infinity,
    by = -Infinity;
  for (const i of cells) {
    const x = i % W,
      y = (i / W) | 0;
    ax = Math.min(ax, x);
    ay = Math.min(ay, y);
    bx = Math.max(bx, x);
    by = Math.max(by, y);
  }
  return Math.hypot(bx - ax, by - ay);
}
