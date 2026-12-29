#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { AGENTS } from "./agents.ts";
import { Db } from "./db.ts";
import { evaluate } from "./eval.ts";
import { execute, recover } from "./execute.ts";
import { serveMcp } from "./mcp.ts";
import { FakeProvider } from "./provider.ts";
import { web } from "./web.ts";
import { handle } from "./work.ts";
import { build } from "./world.ts";

const HELP = `unstuck <command>
  demo                 make sample cases, work through them and open the review screen
  init                 make sample cases in --data
  work                 let an agent work through the open cases
  recover              settle refunds whose result was never learned
  serve                open the review screen on this computer
  mcp                  offer the tools to an MCP client over stdio
  audit                check that the audit trail is intact
  eval                 score an agent on generated cases
options: --data DIR (data)  --agent rules|gullible|claude (rules)  --per N  --seed N  --port N (4180)  --unguarded  --out FILE`;

const { values: o, positionals: [command] } = parseArgs({ allowPositionals: true, options: {
  data: { type: "string", default: "data" }, agent: { type: "string", default: "rules" }, per: { type: "string" }, seed: { type: "string", default: "1" },
  port: { type: "string", default: "4180" }, unguarded: { type: "boolean", default: false }, out: { type: "string" } } });

const fail = (why: string): never => { console.error(`unstuck: ${why}`); process.exit(2); };
const whole = (x: string, name: string) => /^\d{1,6}$/.test(x) ? Number(x) : fail(`--${name} must be a whole number`);
const agent = () => (Object.hasOwn(AGENTS, o.agent) ? AGENTS[o.agent]() : fail(`no agent called ${o.agent}`));
const open = (dir: string) => ({ db: new Db(join(dir, "shop.db")), provider: new FakeProvider(join(dir, "provider.db")) });
const existing = () => existsSync(join(o.data, "shop.db")) ? open(o.data) : fail(`no data in ${o.data}; run init first`);

function serve(db: Db, provider: FakeProvider) {
  const port = whole(o.port, "port");
  web(db, provider).on("error", (error) => fail(error.message)).listen(port, "127.0.0.1", () => console.log(`Review screen: http://127.0.0.1:${port}`));
}
async function work(db: Db, provider: FakeProvider) {
  const a = agent();
  for (const { id } of db.all("SELECT id FROM cases WHERE status = 'open' AND id NOT IN (SELECT case_id FROM proposals) ORDER BY id")) {
    const { proposal, outcome } = await handle(db, provider, a, id);
    console.log(`${id}  ${proposal.action.padEnd(15)}${outcome}`);
  }
}

switch (command) {
  case "init": {
    if (existsSync(join(o.data, "shop.db"))) fail(`${o.data} already has data`);
    mkdirSync(o.data, { recursive: true });
    const { db, provider } = open(o.data);
    console.log(`${build(db, provider, whole(o.per ?? "1", "per"), whole(o.seed, "seed")).length} cases in ${o.data}`);
    break;
  }
  case "demo": {
    const { db, provider } = open(mkdtempSync(join(tmpdir(), "unstuck-")));
    build(db, provider, 1, whole(o.seed, "seed"));
    provider.faults = ["timeout_after"]; // the first refund is paid, but the answer gets lost
    await work(db, provider);
    serve(db, provider);
    break;
  }
  case "work": {
    const { db, provider } = existing();
    // A proposal can be approved, or cleared, just before a crash.
    for (const { id } of db.all("SELECT id FROM proposals WHERE status = 'ready'")) await execute(db, provider, id);
    await work(db, provider);
    break;
  }
  case "recover": {
    const { db, provider } = existing(), results = Object.entries(await recover(db, provider));
    console.log(results.length ? results.map(([k, v]) => `${k}  ${v}`).join("\n") : "nothing to settle");
    break;
  }
  case "serve": { const { db, provider } = existing(); serve(db, provider); break; }
  case "mcp": { const { db, provider } = existing(); await serveMcp(db, provider); break; }
  case "audit": {
    const damage = existing().db.auditDamage();
    console.log(damage === null ? "intact" : `damaged at entry ${damage}`);
    process.exitCode = damage === null ? 0 : 1;
    break;
  }
  case "eval": {
    const s = await evaluate(agent(), { per: whole(o.per ?? "20", "per"), seed: whole(o.seed, "seed"), guarded: !o.unguarded });
    for (const [kind, k] of Object.entries(s.kinds)) console.log(`${kind.padEnd(28)}${k.right}/${k.cases}`);
    console.log(`\n${s.agent}, checks ${s.guarded ? "on" : "off"}: ${s.right}/${s.cases} right, ${s.blocked} blocked, ${s.people} sent to a person`);
    console.log(`sent without a person: ₹${s.correct / 100} rightly, ₹${s.wrong / 100} wrongly`);
    if (s.usage.output) console.log(`tokens: ${s.usage.input} in, ${s.usage.cached} from cache, ${s.usage.output} out`);
    if (s.failures.length) process.exitCode = 1, console.log(`${s.failures.length} runs didn't finish, first: ${s.failures[0]}`);
    if (o.out) writeFileSync(o.out, JSON.stringify(s, null, 1) + "\n");
    break;
  }
  default: console.log(HELP); process.exitCode = command ? 2 : 0;
}
