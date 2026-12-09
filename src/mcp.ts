import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { PromptStore, Prompt } from "./store.js";

const text = (obj: unknown) => ({
  content: [{ type: "text" as const, text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }],
});
const notFound = (id: string) => ({
  isError: true,
  content: [{ type: "text" as const, text: `Prompt "${id}" nicht gefunden.` }],
});
const meta = ({ content: _c, ...m }: Prompt) => m;

export function buildServer(store: PromptStore): McpServer {
  const server = new McpServer({ name: "prompt-vault", version: "1.0.0" });

  server.registerTool(
    "save_prompt",
    {
      description: "Speichert einen neuen Prompt mit Titel, Text und optionalen Tags im Prompt Vault.",
      inputSchema: {
        title: z.string().min(1).describe("Titel des Prompts"),
        content: z.string().min(1).describe("Der Prompt-Text"),
        tags: z.array(z.string()).optional().describe("Tags zur Einordnung"),
        description: z.string().optional().describe("Kurzbeschreibung"),
      },
    },
    async (a) => text(await store.create(a)),
  );

  server.registerTool(
    "get_prompt",
    {
      description: "Ruft einen Prompt anhand seiner ID inklusive Text ab.",
      inputSchema: { id: z.string().describe("ID des Prompts") },
    },
    async ({ id }) => {
      const p = await store.get(id);
      return p ? text(p) : notFound(id);
    },
  );

  server.registerTool(
    "search_prompts",
    {
      description:
        "Sucht Prompts per Suchtext und/oder Tags (alle Tags müssen passen). Liefert nur Metadaten ohne Text.",
      inputSchema: {
        query: z.string().optional().describe("Suchtext in Titel, Beschreibung, Text und Tags"),
        tags: z.array(z.string()).optional().describe("Tags, die alle zutreffen müssen"),
      },
    },
    async ({ query, tags }) => text((await store.list({ query, tags })).map(meta)),
  );

  server.registerTool(
    "update_prompt",
    {
      description: "Ändert einen vorhandenen Prompt teilweise. Übergebene Tags ersetzen die bisherigen.",
      inputSchema: {
        id: z.string().describe("ID des Prompts"),
        title: z.string().optional(),
        content: z.string().optional(),
        tags: z.array(z.string()).optional(),
        description: z.string().optional(),
      },
    },
    async ({ id, ...patch }) => {
      const p = await store.update(id, patch);
      return p ? text(p) : notFound(id);
    },
  );

  server.registerTool(
    "delete_prompt",
    {
      description: "Löscht einen Prompt anhand seiner ID.",
      inputSchema: { id: z.string().describe("ID des Prompts") },
    },
    async ({ id }) => ((await store.delete(id)) ? text(`Prompt "${id}" gelöscht.`) : notFound(id)),
  );

  server.registerTool(
    "list_tags",
    {
      description: "Listet alle vorhandenen Tags mit der Anzahl der Prompts.",
      inputSchema: {},
    },
    async () => text(await store.tags()),
  );

  return server;
}

export function mcpHandler(store: PromptStore) {
  return async (req: Request, res: Response) => {
    const server = buildServer(store);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error("MCP-Fehler:", e);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Interner Fehler" }, id: null });
      }
    }
  };
}

export const methodNotAllowed = (_req: Request, res: Response) => {
  res
    .status(405)
    .set("Allow", "POST")
    .json({ jsonrpc: "2.0", error: { code: -32000, message: "Methode nicht erlaubt." }, id: null });
};
