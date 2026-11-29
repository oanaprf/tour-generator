import type { TextItem } from "./pdf";

export type RoomType =
  | "hall"
  | "bath"
  | "bedroom"
  | "living"
  | "kitchen"
  | "livingKitchen"
  | "dressing"
  | "room"
  | "kitchenette"
  | "storage";
export type OutdoorType = "balcony" | "terrace";

export interface TableRoom {
  /** Row number in the table: the same number is circled inside the room on the drawing. */
  n: number;
  name: string;
  area: number;
  type: RoomType;
  outdoor?: OutdoorType;
}

export interface ReleveuTable {
  code?: string;
  wing?: "A" | "B";
  /** Floor as the releveu words it ("7", "parter"). */
  floor?: string;
  cadastralUnit?: string;
  /** Metres per drawn metre: 100 for "Scara 1:100". */
  scale: number;
  rows: TableRoom[];
  usable?: number;
  total?: number;
  built?: number;
}

const plain = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/** Maps the surveyor's Romanian room name onto the site's room types. */
export function roomType(name: string): { type: RoomType; outdoor?: OutdoorType } {
  const n = plain(name);
  if (/\b(balcon|logie|loggia)/.test(n)) return { type: "room", outdoor: "balcony" };
  if (/\bteras/.test(n)) return { type: "room", outdoor: "terrace" };
  if (/living|camera de zi|sufragerie/.test(n) && /bucatar|chicinet|kitchen/.test(n))
    return { type: "livingKitchen" };
  if (/chicinet/.test(n)) return { type: "kitchenette" };
  if (/bucatar/.test(n)) return { type: "kitchen" };
  if (/living|camera de zi|sufragerie/.test(n)) return { type: "living" };
  if (/dormitor/.test(n)) return { type: "bedroom" };
  if (/\b(baie|bai|wc|grup sanitar|g\.?\s?s\.?|dus)\b/.test(n)) return { type: "bath" };
  if (/dressing/.test(n)) return { type: "dressing" };
  if (/debara|depozit|camara/.test(n)) return { type: "storage" };
  if (/\b(hol|vestibul|antreu|windfang|degajament|coridor)/.test(n)) return { type: "hall" };
  return { type: "room" };
}

const num = (s: string) => Number(s.replace(",", "."));

/** Groups text into lines by baseline, each sorted left to right. */
function lines(texts: TextItem[]) {
  const sorted = [...texts].sort((a, b) => a.base - b.base || a.left - b.left);
  const out: TextItem[][] = [];
  for (const t of sorted) {
    const line = out[out.length - 1];
    if (line && Math.abs(line[0].base - t.base) < 3) line.push(t);
    else out.push([t]);
  }
  // A wide gap means two unrelated blocks share a baseline (the room table and the signature box).
  const split: TextItem[][] = [];
  for (const line of out) {
    line.sort((a, b) => a.left - b.left);
    let cur: TextItem[] = [];
    for (const t of line) {
      if (cur.length && t.left - cur[cur.length - 1].left > 150) (split.push(cur), (cur = []));
      cur.push(t);
    }
    split.push(cur);
  }
  return split;
}

/** Reads the room table, the totals and the header of a releveu from its text layer. */
export function parseTable(texts: TextItem[]): ReleveuTable {
  const table: ReleveuTable = { scale: 100, rows: [] };
  for (const line of lines(texts)) {
    const text = line.map((t) => t.str).join(" ");
    const p = plain(text);
    let m: RegExpMatchArray | null;
    if ((m = p.match(/scara\s*1\s*:\s*(\d+)/))) table.scale = Number(m[1]);
    if ((m = text.match(/\bU(\d{1,4})\b/)) && !table.cadastralUnit) table.cadastralUnit = `U${m[1]}`;
    if ((m = text.match(/Corp\s+([AB])\b/i))) table.wing = m[1].toUpperCase() as "A" | "B";
    if ((m = p.match(/\betaj\s+([\w-]+)/))) table.floor = m[1];
    else if (/\bparter\b/.test(p) && !table.floor) table.floor = "parter";
    if ((m = text.match(/\bap\.?\s*([A-Z][\w.]*\d)/i)) && !table.code) table.code = m[1];
    if ((m = p.match(/utila\s*=?\s*([\d.,]+)/))) table.usable = (table.usable ?? 0) + num(m[1]);
    else if ((m = p.match(/suprafata\s+totala\s*=?\s*([\d.,]+)/))) table.total = num(m[1]);
    else if ((m = p.match(/construita\s*=?\s*([\d.,]+)/))) table.built = num(m[1]);
    else {
      // A table row is a number, a name and an area, in that order. Dimension figures from the
      // drawing can share the baseline, before or after it, so look for the pattern anywhere.
      for (let i = 0; i + 2 < line.length; i++) {
        if (!/^\d{1,2}$/.test(line[i].str) || !/[a-zA-Z]{2}/.test(line[i + 1].str)) continue;
        let j = i + 1;
        while (j < line.length && !/^[\d.,]+$/.test(line[j].str)) j++;
        if (j >= line.length || line[j].left - line[i].left > 220) continue;
        const name = line
          .slice(i + 1, j)
          .map((t) => t.str)
          .join(" ");
        table.rows.push({ n: Number(line[i].str), name, area: num(line[j].str), ...roomType(name) });
        break;
      }
    }
  }
  table.rows.sort((a, b) => a.n - b.n);
  if (table.usable !== undefined) table.usable = Math.round(table.usable * 100) / 100;
  return table;
}

/** Bedrooms and living rooms: what a listing calls "camere". */
export const countRooms = (rows: TableRoom[]) =>
  rows.filter((r) => !r.outdoor && ["bedroom", "living", "livingKitchen", "room"].includes(r.type)).length;
