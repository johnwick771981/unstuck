import { createInterface } from "node:readline";
import type { Db } from "./db.ts";
import { execute, submit } from "./execute.ts";
import type { Provider } from "./provider.ts";
import { TOOLS, Toolbox } from "./tools.ts";

const NEXT = { name: "next_case", description: "Start the oldest open case. Call this before the other tools.", input_schema: { type: "object", properties: {}, required: [], additionalProperties: false } };
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/** Offers the same tools to any MCP client over stdio. The checks run here, so the client can't skip them. */
export function mcp(db: Db, provider: Provider) {
  let box: Toolbox | undefined, caseId = "";
  const call = async (name: string, input: any): Promise<{ output: any; error: boolean }> => {
    if (name === "next_case") {
      const row = db.get("SELECT id FROM cases WHERE status = 'open' AND id NOT IN (SELECT case_id FROM proposals) ORDER BY id LIMIT 1");
      if (!row) return { output: { done: "there are no open cases" }, error: false };
      caseId = row.id;
      box = new Toolbox(db, provider, caseId);
      return { output: { case_id: caseId }, error: false };
    }
    if (!box) return { output: { error: "call next_case first" }, error: true };
    const result = await box.call(name, input);
    if (name !== "propose" || result.error) return result;
    const made = await submit(db, provider, caseId, "mcp", box.proposal!, { seen: box.seen, steps: box.steps });
    const outcome = made.verdict === "auto" ? await execute(db, provider, made.id) : made.verdict === "blocked" ? "blocked" : "waiting for a person";
    box = undefined;
    return { output: { outcome, checks: made.checks }, error: false };
  };
  return async (m: any): Promise<object | undefined> => {
    if (typeof m !== "object" || m === null || m.jsonrpc !== "2.0" || typeof m.method !== "string") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
    if (m.id === undefined) return; // a notification
    const ok = (result: object) => ({ jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") return ok({ protocolVersion: VERSIONS.includes(m.params?.protocolVersion) ? m.params.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: "unstuck", version: "0.1.0" } });
    if (m.method === "ping") return ok({});
    if (m.method === "tools/list") return ok({ tools: [NEXT, ...TOOLS].map(({ input_schema, ...t }) => ({ ...t, inputSchema: input_schema })) });
    if (m.method === "tools/call") {
      try {
        const { output, error } = await call(String(m.params?.name), m.params?.arguments ?? {});
        return ok({ content: [{ type: "text", text: JSON.stringify(output) }], isError: error });
      } catch (error) {
        return ok({ content: [{ type: "text", text: String(error) }], isError: true });
      }
    }
    return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown method" } };
  };
}

export async function serveMcp(db: Db, provider: Provider) {
  const answer = mcp(db, provider);
  for await (const line of createInterface({ input: process.stdin })) { // one at a time, in order
    if (!line.trim()) continue;
    let message: unknown;
    try { message = JSON.parse(line); } catch { message = null; }
    const reply = await answer(message);
    if (reply) process.stdout.write(JSON.stringify(reply) + "\n");
  }
}
