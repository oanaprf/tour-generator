import { z } from "zod";
import { roomType, type ReleveuTable } from "./table";

export interface AiOptions {
  provider: "anthropic" | "openai";
  apiKey: string;
  /** Defaults to claude-opus-5-5, or gpt-4o for OpenAI. */
  model?: string;
}

/** Used only when a releveu has no text layer: the model reads the same table a person would. */
const Schema = z.object({
  code: z.string().nullable().describe("Unit code from the address or table title, e.g. A.P.2"),
  wing: z.enum(["A", "B"]).nullable().describe("Corp"),
  floor: z.string().nullable().describe("Etaj, as written"),
  cadastralUnit: z.string().nullable().describe("Cod unitate individuală, e.g. U231"),
  rows: z
    .array(z.object({ n: z.number(), name: z.string(), area: z.number() }))
    .describe("Every row of the room table"),
  usable: z.number().nullable().describe("Total suprafață utilă, m²"),
  total: z.number().nullable().describe("Suprafață totală, m²"),
  built: z.number().nullable().describe("Suprafață construită, m²"),
});

const PROMPT = `This is a Romanian cadastral survey sheet ("releveu") for one unit of a building. Read the room table and the header, and return them exactly as printed. Areas are in square metres with a decimal point. Keep the room names in Romanian as written. Use null for anything the sheet does not show; do not estimate.`;

const JSON_SCHEMA = z.toJSONSchema(Schema);

async function viaAnthropic(key: string, pdf: Buffer, model = "claude-opus-5-5") {
  // Optional peer dependency: only loaded when an Anthropic key is given.
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const { zodOutputFormat } = await import("@anthropic-ai/sdk/helpers/zod");
  const client = new Anthropic({ apiKey: key });
  const response = await client.messages.parse({
    model,
    max_tokens: 16000,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") },
          },
          { type: "text", text: PROMPT },
        ],
      },
    ],
    output_config: { format: zodOutputFormat(Schema) },
  });
  if (response.stop_reason === "refusal" || !response.parsed_output)
    throw new Error("The model returned no data");
  return response.parsed_output;
}

async function viaOpenAI(key: string, pdf: Buffer, model = "gpt-4o") {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "file",
              file: {
                filename: "releveu.pdf",
                file_data: `data:application/pdf;base64,${pdf.toString("base64")}`,
              },
            },
            { type: "text", text: PROMPT },
          ],
        },
      ],
      response_format: {
        type: "json_schema",
        json_schema: { name: "releveu", strict: true, schema: JSON_SCHEMA },
      },
    }),
  });
  if (!res.ok) throw new Error(`OpenAI answered ${res.status}`);
  const body = (await res.json()) as { choices: { message: { content: string } }[] };
  return Schema.parse(JSON.parse(body.choices[0].message.content));
}

/** Reads a releveu's room table with an AI model, for PDFs that have no text layer. */
export async function readTableWithAi(pdf: Buffer, ai: AiOptions): Promise<ReleveuTable> {
  const out =
    ai.provider === "anthropic"
      ? await viaAnthropic(ai.apiKey, pdf, ai.model)
      : await viaOpenAI(ai.apiKey, pdf, ai.model);
  return {
    scale: 100,
    code: out.code ?? undefined,
    wing: out.wing ?? undefined,
    floor: out.floor ?? undefined,
    cadastralUnit: out.cadastralUnit ?? undefined,
    usable: out.usable ?? undefined,
    total: out.total ?? undefined,
    built: out.built ?? undefined,
    rows: out.rows.map((r) => ({ ...r, ...roomType(r.name) })),
  };
}
