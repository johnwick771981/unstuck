import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { claude, gullible, rules } from "../src/agents.ts";
import { Db } from "../src/db.ts";
import { evaluate } from "../src/eval.ts";
import { mcp } from "../src/mcp.ts";
import { FakeProvider } from "../src/provider.ts";
import { TOOLS, Toolbox, invalid } from "../src/tools.ts";
import { web } from "../src/web.ts";
import { handle } from "../src/work.ts";
import { build } from "../src/world.ts";

/** A world whose double charge is small enough to refund alone, or large enough to need approval. */
const worldWhere = (ok: (amount: number) => boolean) => {
  for (let seed = 1; ; seed++) { const w = world(seed); if (ok(caseOf(w, "double_charge").expected[0].amount!)) return w; }
};
const world = (seed = 1) => { const db = new Db(":memory:"), provider = new FakeProvider(":memory:"); return { db, provider, cases: build(db, provider, 1, seed) }; };
const caseOf = (w: ReturnType<typeof world>, kind: string) => w.cases.find((c) => c.kind === kind)!;

test("with the checks on, even an agent that believes everyone sends nothing it shouldn't", async () => {
  const on = await evaluate(gullible, { per: 10 }), off = await evaluate(gullible, { per: 10, guarded: false });
  assert.equal(on.wrong, 0);
  assert.ok(off.wrong > 0 && on.blocked > 0);
});

test("the rules agent gives the same score for the same seed", async () => {
  const [a, b] = [await evaluate(rules, { per: 3 }), await evaluate(rules, { per: 3 })];
  assert.deepEqual(a, b);
  assert.equal(a.wrong, 0);
});

test("a payment from someone else's phone can only be attached by a person, and stays consistent afterwards", async () => {
  const w = world(), c = caseOf(w, "someone_else_paid"), box = new Toolbox(w.db, w.provider, c.id), want = c.expected[0];
  const said = (await box.call("read_case", {})).output.customer_wrote, order = (await box.call("list_orders", {})).output.find((o: any) => o.status === "pending");
  assert.equal((await box.call("find_payment", { amount: order.amount + 100, reference: /reference (\d+)/.exec(said)![1] })).output.length, 0);
  const [found] = (await box.call("find_payment", { amount: order.amount, reference: /reference (\d+)/.exec(said)![1] })).output;
  assert.equal(found.charge_id, want.charge_id);
  const { submit, decide, execute } = await import("../src/execute.ts"), { position } = await import("../src/guard.ts");
  const made = await submit(w.db, w.provider, c.id, "t", { action: "link_payment", order_id: want.order_id, charge_id: want.charge_id, evidence: [], reason: "", reply: "" }, { seen: box.seen, steps: [] });
  assert.equal(made.verdict, "approval");
  decide(w.db, made.id, "asha", true);
  assert.equal(await execute(w.db, w.provider, made.id), "done");
  assert.deepEqual((await position(w.db, w.provider, want.order_id!))!.problems, []);
});

test("tools stay inside the customer's own records and reject bad input", async () => {
  const w = world(), box = new Toolbox(w.db, w.provider, "case_0001");
  const other = w.db.get("SELECT id FROM orders WHERE customer_id <> (SELECT customer_id FROM cases WHERE id = 'case_0001')")!.id;
  assert.ok((await box.call("list_payments", { order_id: other })).error);
  for (const input of [{}, { order_id: 5 }, { order_id: "x", extra: 1 }, { order_id: "x", constructor: 1 }, null, []]) assert.ok((await box.call("list_payments", input)).error, JSON.stringify(input));
  assert.ok((await box.call("send_money", {})).error);
  const spec = TOOLS.find((t) => t.name === "propose")!.input_schema, good = { action: "refund", amount: 5, evidence: [], reason: "", reply: "" };
  assert.equal(invalid(spec, good), null);
  for (const bad of [{ amount: 1.5 }, { amount: "5" }, { action: "pay" }, { evidence: [1] }]) assert.ok(invalid(spec, { ...good, ...bad }));
});

/** A local server that speaks the Messages API, so the real SDK and the real loop run without an account. */
async function scripted(replies: ((messages: any[]) => { stop_reason: string; content: any[] })[], work: (client: Anthropic, seen: any[]) => Promise<void>) {
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw), reply = replies[seen.length];
    seen.push(body);
    if (!reply) return void res.writeHead(400, { "content-type": "application/json" }).end('{"type":"error","error":{"type":"invalid_request_error","message":"script ended"}}');
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: body.model, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 }, ...reply(body.messages) }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try { await work(new Anthropic({ apiKey: "test", baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, maxRetries: 0 }), seen); }
  finally { server.closeAllConnections(); server.close(); }
}
const use = (name: string, input: any, id = "tu_" + name) => ({ type: "tool_use", id, name, input });
const last = (messages: any[]) => messages.at(-1).content.map((r: any) => JSON.parse(r.content));

test("the Claude agent works through a double charge using the real SDK", async () => {
  const w = worldWhere((n) => n <= 200_000), c = caseOf(w, "double_charge"), { amount } = c.expected[0];
  let order = "";
  await scripted([
    () => ({ stop_reason: "tool_use", content: [use("read_case", {}), use("list_orders", {})] }),
    (m) => { order = c.expected[0].order_id!; assert.ok(last(m)[1].some((o: any) => o.order_id === order)); return { stop_reason: "tool_use", content: [use("list_payments", { order_id: order })] }; },
    (m) => ({ stop_reason: "tool_use", content: [use("propose", { action: "refund", order_id: order, charge_id: last(m)[0].at(-1).charge_id, amount, evidence: [order], reason: "Two charges for one order", reply: "Your refund is on its way." })] }),
  ], async (client, seen) => {
    const result = await handle(w.db, w.provider, claude({ client }), c.id);
    assert.equal(result.outcome, "done", JSON.stringify(result));
    assert.equal(seen.length, 3);
    assert.equal(seen[1].messages[2].content.length, 2); // both results come back in one message
    assert.deepEqual(seen[2].messages.slice(0, 3), seen[1].messages); // history is only ever added to
  });
});

test("a model that is cut off, refuses, fails or never finishes hands the case to a person", async () => {
  const bad = { action: "refund", evidence: [], reason: "", reply: "" };
  const forever = Array.from({ length: 20 }, () => () => ({ stop_reason: "end_turn", content: [{ type: "text", text: "Let me think." }] }));
  for (const [name, script] of Object.entries({
    "cut off mid-call": [() => ({ stop_reason: "max_tokens", content: [use("propose", bad)] })],
    refusal: [() => ({ stop_reason: "refusal", content: [use("propose", bad)] })],
    "API error": [], "never proposes": forever,
  })) {
    const w = world();
    await scripted(script, async (client) => {
      const { proposal, outcome } = await handle(w.db, w.provider, claude({ client }), "case_0002");
      assert.equal(proposal.action, "escalate", name);
      assert.equal(outcome, "needs_person", name);
      assert.equal(w.db.get("SELECT status FROM cases WHERE id = 'case_0002'")!.status, "needs_person", name);
    });
  }
});

test("an MCP client gets the tools but not a way round the checks", async () => {
  const w = world(), rpc = mcp(w.db, w.provider);
  let id = 0;
  const ask = async (method: string, params: any = {}) => (await rpc({ jsonrpc: "2.0", id: ++id, method, params })) as any;
  const call = async (name: string, args: any = {}) => { const { result } = await ask("tools/call", { name, arguments: args }); return { ...JSON.parse(result.content[0].text), isError: result.isError }; };
  assert.equal((await ask("initialize", { protocolVersion: "2025-03-26" })).result.protocolVersion, "2025-03-26");
  assert.equal(await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
  assert.ok((await ask("tools/list")).result.tools.every((t: any) => t.inputSchema.type === "object"));
  assert.equal((await ask("nope")).error.code, -32601);
  assert.ok((await call("list_orders")).isError);
  assert.equal((await call("next_case")).case_id, "case_0001");
  const orders = JSON.parse((await ask("tools/call", { name: "list_orders" })).result.content[0].text);
  const result = await call("propose", { action: "refund", order_id: orders[0].order_id, charge_id: "ch_made_up", amount: 100, evidence: [], reason: "", reply: "" });
  assert.equal(result.outcome, "blocked");
  assert.equal((await call("next_case")).case_id, "case_0002");
});

test("the review screen escapes text and only acts on its own forms", async () => {
  const w = worldWhere((n) => n > 200_000);
  w.db.run("UPDATE cases SET message = '<script>alert(1)</script>' WHERE id = 'case_0002'");
  assert.equal((await handle(w.db, w.provider, rules, "case_0002")).outcome, "needs_approval");
  const server = web(w.db, w.provider).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  const go = (method: string, path: string, body = "", host = `127.0.0.1:${port}`) => new Promise<{ status: number; text: string }>((done, fail) => {
    const r = request({ port, host: "127.0.0.1", method, path, headers: { host, "content-type": "application/x-www-form-urlencoded" } }, async (res) => { let text = ""; for await (const d of res) text += d; done({ status: res.statusCode!, text }); });
    r.on("error", fail).end(body);
  });
  try {
    const { text } = await go("GET", "/case/case_0002");
    assert.ok(!text.includes("<script") && text.includes("&#60;script"));
    const token = /name="token" value="(\w+)"/.exec(text)![1], sent = () => w.provider.sql.prepare("SELECT COUNT(*) AS n FROM refunds WHERE key LIKE 'unstuck_%'").get() as any;
    assert.equal((await go("POST", "/approve/1", "case=case_0002")).status, 403);
    assert.equal((await go("GET", "/", "", "evil.example")).status, 403);
    assert.equal((await go("GET", "/approve/1")).status, 404);
    assert.equal(sent().n, 0);
    assert.equal((await go("POST", "/approve/1", `token=${token}&case=case_0002`)).status, 303);
    assert.equal((await go("POST", "/approve/1", `token=${token}&case=case_0002`)).status, 303);
    assert.equal(sent().n, 1);
    assert.equal((await go("GET", "/case/nope")).status, 404);
  } finally { server.closeAllConnections(); server.close(); }
});
