import { readTableWithAi, type AiOptions } from "./ai";
import { readPdf } from "./pdf";
import { detectRooms, type ReleveuGeometry } from "./rooms";
import { countRooms, parseTable, type ReleveuTable } from "./table";

export type { ReleveuGeometry, DetectedRoom, Connection, Pt } from "./rooms";
export type { ReleveuTable, TableRoom, RoomType, OutdoorType } from "./table";
export { roomType, countRooms } from "./table";
export { readTableWithAi, type AiOptions } from "./ai";

export interface Releveu {
  /** False when the PDF has no text layer (lettering drawn as outlines): the table must come from AI or by hand. */
  hasText: boolean;
  table: ReleveuTable;
  roomCount: number;
  /** Room outlines and connections, when the drawing could be read. */
  geometry: ReleveuGeometry | null;
}

/** Reads a releveu PDF: the unit's data from its tables, and the room layout from its drawing. */
export async function extractReleveu(data: Uint8Array): Promise<Releveu> {
  const page = await readPdf(data);
  const table = parseTable(page.texts);
  let geometry: ReleveuGeometry | null = null;
  if (table.rows.length) {
    try {
      geometry = detectRooms(page, table.rows, table.scale);
    } catch {
      geometry = null;
    }
  }
  return {
    hasText: page.texts.length > 0 && table.rows.length > 0,
    table,
    roomCount: countRooms(table.rows),
    geometry,
  };
}

export interface ReadReleveuResult extends Releveu {
  /** True when the room table came from the AI model. */
  usedAi: boolean;
  /** Why the AI read failed, when it was tried. */
  aiError?: string;
}

/**
 * Reads a releveu PDF. When it has no text layer and `ai` is given, the room table is read by
 * the model instead; without `ai` such a PDF comes back with `hasText: false` and no rows.
 */
export async function readReleveu(
  data: Uint8Array,
  options: { ai?: AiOptions } = {},
): Promise<ReadReleveuResult> {
  const releveu = await extractReleveu(new Uint8Array(data));
  if (releveu.hasText || !options.ai) return { ...releveu, usedAi: false };
  try {
    const table = await readTableWithAi(Buffer.from(data), options.ai);
    return { ...releveu, table, roomCount: countRooms(table.rows), usedAi: true };
  } catch (e) {
    return { ...releveu, usedAi: false, aiError: e instanceof Error ? e.message : "The AI request failed" };
  }
}
