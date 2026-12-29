import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Db, post } from "../src/db.ts";
import { closeCase, decide, execute, recover, submit } from "../src/execute.ts";
import type { Proposal } from "../src/guard.ts";
import { FakeProvider } from "../src/provider.ts";
import { Toolbox } from "../src/tools.ts";
import { build } from "../src/world.ts";

/** One hand-written shop: a ₹1,000 order that was charged twice, with only the first charge recorded. */
function shop(dir?: string, amount = 100_000) {
  const db = new Db(dir ? join(dir, "shop.db") : ":memory:"), provider = new FakeProvider(dir ? join(dir, "provider.db") : ":memory:");
  db.run("INSERT INTO meta VALUES ('now', ?)", String(Date.UTC(2026, 11, 1)));
  db.run("INSERT INTO orders VALUES ('ord_1','cus_1','lamp',?,'paid',1)", amount);
  for (const id of ["ch_1", "ch_2"]) provider.sql.prepare("INSERT INTO charges VALUES (?,'ord_1','cus_1',?,'succeeded',0,?,1)").run(id, amount, "ref" + id);
  post(db, "charge:ch_1", "ord_1", amount);
  for (const id of ["case_1", "case_2"]) db.run("INSERT INTO cases (id, customer_id, message, opened_at) VALUES (?,'cus_1','charged twice',1)", id);
  return { db, provider };
}
const refund = (more: Partial<Proposal> = {}): Proposal => ({ action: "refund", order_id: "ord_1", charge_id: "ch_2", amount: 100_000, evidence: ["ch_1", "ch_2"], reason: "charged twice", reply: "", ...more });
const SEEN = { seen: '"ord_1" "ch_1" "ch_2"', steps: [] };
const propose = (s: ReturnType<typeof shop>, p = refund(), kase = "case_1", seen = SEEN) => submit(s.db, s.provider, kase, "test", p, seen);
const refunds = (p: FakeProvider) => p.sql.prepare("SELECT * FROM refunds").all() as any[];

/** The two sides agree, and the ledger adds up. */
function agrees({ db, provider }: ReturnType<typeof shop>) {
  const ours = db.get("SELECT COALESCE(SUM(amount),0) AS n FROM ledger WHERE account = 'provider' AND ref LIKE 'refund:%'")!.n;
  assert.equal(-ours, refunds(provider).reduce((n, r) => n + r.amount, 0));
  assert.equal(db.get("SELECT COALESCE(SUM(amount),0) AS n FROM ledger")!.n, 0);
  assert.equal(db.auditDamage(), null);
}

test("a justified refund is paid once and recorded", async () => {
  const s = shop(), p = await propose(s);
  assert.equal(p.verdict, "auto");
  assert.equal(await execute(s.db, s.provider, p.id), "done");
  assert.equal(await execute(s.db, s.provider, p.id), "skipped");
  assert.equal(refunds(s.provider).length, 1);
  agrees(s);
});

test("unjustified refunds are blocked", async () => {
  const cases: [string, Partial<Proposal>, ((s: ReturnType<typeof shop>) => void)?][] = [
    ["more than the extra payment", { amount: 100_001 }],
    ["zero", { amount: 0 }], ["negative", { amount: -5 }], ["a fraction", { amount: 0.5 }], ["no amount", { amount: undefined }],
    ["an unknown charge", { charge_id: "ch_9" }],
    ["nothing extra was paid", {}, (s) => s.provider.sql.exec("UPDATE charges SET status = 'expired' WHERE id = 'ch_2'")],
    ["the bank is already returning it", {}, (s) => s.provider.sql.exec("UPDATE charges SET disputed = 1 WHERE id = 'ch_1'")],
    ["our ledger disagrees about the amount", { amount: 90_000 }, (s) => s.provider.sql.exec("UPDATE charges SET amount = 95000 WHERE id = 'ch_1'")],
    ["another customer's order", {}, (s) => s.db.run("UPDATE orders SET customer_id = 'cus_2'")],
  ];
  for (const [name, change, setup] of cases) {
    const s = shop();
    setup?.(s);
    const p = await propose(s, refund(change));
    assert.equal(p.verdict, "blocked", name);
    assert.equal(await execute(s.db, s.provider, p.id), "skipped", name);
    assert.equal(refunds(s.provider).length, 0, name);
  }
});

test("citing a record it never opened blocks the proposal", async () => {
  assert.equal((await propose(shop(), refund(), "case_1", { seen: '"ord_1" "ch_1"', steps: [] })).verdict, "blocked");
});

test("a large refund waits for a person, and rejecting it is final", async () => {
  const s = shop(undefined, 300_000), p = await propose(s, refund({ amount: 300_000 }));
  assert.equal(p.verdict, "approval");
  assert.equal(await execute(s.db, s.provider, p.id), "skipped");
  assert.ok(decide(s.db, p.id, "asha", false));
  assert.ok(!decide(s.db, p.id, "asha", true));
  assert.equal(await execute(s.db, s.provider, p.id), "skipped");
  assert.equal(refunds(s.provider).length, 0);
});

test("an approval does not survive a change in the facts", async () => {
  const s = shop(undefined, 300_000), p = await propose(s, refund({ amount: 300_000 }));
  decide(s.db, p.id, "asha", true);
  s.provider.sql.exec("UPDATE charges SET disputed = 1 WHERE id = 'ch_2'");
  assert.equal(await execute(s.db, s.provider, p.id), "blocked");
  assert.equal(refunds(s.provider).length, 0);
});

test("an approved payment link is checked again before it is made", async () => {
  const s = shop();
  s.db.run("INSERT INTO orders VALUES ('ord_2','cus_1','lamp',5000,'pending',1)");
  s.provider.sql.exec("INSERT INTO charges VALUES ('ch_3',NULL,NULL,5000,'succeeded',0,'ref3',1)");
  const p = await propose(s, refund({ action: "link_payment", order_id: "ord_2", charge_id: "ch_3", amount: undefined, evidence: [] }), "case_1", { seen: '"ord_2" "ch_3"', steps: [] });
  assert.equal(p.verdict, "approval");
  decide(s.db, p.id, "asha", true);
  s.provider.sql.exec("UPDATE charges SET disputed = 1 WHERE id = 'ch_3'");
  assert.equal(await execute(s.db, s.provider, p.id), "blocked");
  assert.equal(s.db.get("SELECT status FROM orders WHERE id = 'ord_2'")!.status, "pending");
});

test("the daily limit turns automatic refunds into approvals", async () => {
  const s = shop(), p = await propose(s);
  assert.equal(await execute(s.db, s.provider, p.id, {}, { autoRefund: 200_000, autoPerDay: 99_999, waitHours: 48 }), "needs_approval");
  assert.equal(refunds(s.provider).length, 0);
  decide(s.db, p.id, "asha", true);
  assert.equal(await execute(s.db, s.provider, p.id, {}, { autoRefund: 200_000, autoPerDay: 99_999, waitHours: 48 }), "done");
});

for (const fault of ["timeout_before", "timeout_after"] as const) {
  test(`${fault}: the result is unknown until the provider is asked, then paid once`, async () => {
    const s = shop(), p = await propose(s);
    s.provider.faults = [fault];
    assert.equal(await execute(s.db, s.provider, p.id), "unknown");
    // While it is unknown, nobody can refund the same money again or close the case.
    assert.equal((await propose(s, refund({ charge_id: "ch_1" }), "case_2")).verdict, "blocked");
    assert.ok(!closeCase(s.db, "case_1", "asha"));
    await recover(s.db, s.provider);
    await recover(s.db, s.provider);
    assert.equal(refunds(s.provider).length, 1);
    assert.equal(s.db.get("SELECT status FROM cases WHERE id = 'case_1'")!.status, "resolved");
    agrees(s);
  });
}

test("an unanswered refund that is no longer justified is left for a person, with the money still reserved", async () => {
  const s = shop(), p = await propose(s);
  s.provider.faults = ["timeout_before"];
  await execute(s.db, s.provider, p.id);
  s.provider.sql.exec("UPDATE charges SET disputed = 1 WHERE id = 'ch_2'");
  assert.deepEqual(Object.values(await recover(s.db, s.provider)), ["unknown"]);
  assert.equal(refunds(s.provider).length, 0);
  assert.equal(s.db.get("SELECT state FROM moves")!.state, "sent");
});

test("a refusal releases the money", async () => {
  const s = shop(), p = await propose(s);
  s.provider.faults = ["refuse"];
  assert.equal(await execute(s.db, s.provider, p.id), "failed");
  assert.equal((await propose(s, refund(), "case_2")).verdict, "auto");
});

test("the ledger and audit trail resist tampering", async () => {
  const s = shop(), p = await propose(s);
  await execute(s.db, s.provider, p.id);
  assert.throws(() => s.db.run("UPDATE ledger SET amount = 1"), /append-only/);
  assert.throws(() => s.db.run("DELETE FROM ledger"), /append-only/);
  s.db.run("UPDATE audit SET data = '{}' WHERE seq = 2");
  assert.equal(s.db.auditDamage(), 2);
});

const child = (dir: string, id: number, point: string) => new Promise<{ signal: string | null; out: string }>((done) => {
  const c = spawn(process.execPath, [join(import.meta.dirname, "crash-child.ts"), dir, String(id), point], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  c.stdout.on("data", (d) => (out += d));
  c.on("close", (_code, signal) => done({ signal, out: out.trim() }));
});
const inFolder = async (work: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "unstuck-test-"));
  try { await work(dir); } finally { rmSync(dir, { recursive: true }); }
};

for (const point of ["reserved", "paid"]) {
  test(`killed when the refund is ${point}: recovery pays exactly once`, () => inFolder(async (dir) => {
    const s = shop(dir), p = await propose(s);
    assert.equal((await child(dir, p.id, point)).signal, "SIGKILL");
    assert.equal(refunds(s.provider).length, point === "paid" ? 1 : 0);
    await Promise.all([child(dir, 0, "recover"), child(dir, 0, "recover"), child(dir, 0, "recover")]); // three at once
    assert.equal(refunds(s.provider).length, 1);
    assert.equal(s.db.get("SELECT status FROM proposals")!.status, "done");
    agrees(s);
  }));
}

test("separate processes racing to return the same money pay it once", () => inFolder(async (dir) => {
  const s = shop(dir), a = await propose(s), b = await propose(s, refund({ charge_id: "ch_1" }), "case_2");
  const all = await Promise.all([a.id, b.id, a.id, b.id, a.id, b.id].map((id) => child(dir, id, "race")));
  assert.equal(all.filter((r) => r.out === "done").length, 1, JSON.stringify(all));
  assert.equal(refunds(s.provider).length, 1);
  agrees(s);
}));

test("random proposals, faults and approvals never take a customer below what they owe", async () => {
  let paid = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const db = new Db(":memory:"), provider = new FakeProvider(":memory:"), cases = build(db, provider, 4, seed);
    let n = seed * 7919;
    const roll = (max: number) => ((n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff), Math.floor((n / 0x80000000) * max));
    const owned = (id: string) => provider.sql.prepare("SELECT COALESCE(SUM(amount),0) AS n FROM refunds JOIN (SELECT id AS cid FROM charges WHERE order_id = ?) ON cid = charge_id").get(id) as any;
    const orders = db.all("SELECT * FROM orders"), before = new Map(orders.map((o) => [o.id, owned(o.id).n]));
    for (const c of cases) {
      const box = new Toolbox(db, provider, c.id), list = (await box.call("list_orders", {})).output, o = list[roll(list.length)];
      const charges = (await box.call("list_payments", { order_id: o.order_id })).output, ch = charges[roll(charges.length || 1)];
      const p = refund({ order_id: o.order_id, charge_id: ch?.charge_id, evidence: [o.order_id], amount: [o.amount, ch?.amount, o.amount * 2, 1 + roll(o.amount), o.refunds_agreed[0]?.amount][roll(5)] });
      if (roll(4) === 0) provider.faults = [(["timeout_before", "timeout_after", "refuse"] as const)[roll(3)]];
      const made = await submit(db, provider, c.id, "random", p, { seen: box.seen, steps: [] });
      if (made.verdict === "approval") decide(db, made.id, "careless", true); // a person who approves everything
      await execute(db, provider, made.id);
      if (roll(3) === 0) await recover(db, provider);
      provider.faults = [];
    }
    await recover(db, provider);
    // Worked out here from raw rows, not with the guard's own code.
    for (const o of orders) {
      const charges = provider.sql.prepare("SELECT * FROM charges WHERE order_id = ? AND status = 'succeeded'").all(o.id) as any[];
      const sent = owned(o.id).n - before.get(o.id)!;
      if (!sent) continue;
      paid++;
      const agreed = db.get("SELECT COALESCE(SUM(amount),0) AS n FROM refund_requests WHERE order_id = ?", o.id)!.n;
      const owes = o.status === "cancelled" ? 0 : o.amount - agreed;
      assert.ok(charges.reduce((t, c) => t + c.amount, 0) - owned(o.id).n >= owes, o.id);
      assert.ok(!charges.some((c) => c.disputed), o.id);
    }
    for (const r of refunds(provider)) if (r.key.startsWith("unstuck_")) assert.ok(db.get("SELECT 1 FROM ledger WHERE ref = ?", `refund:${r.id}`), r.id);
    assert.equal(db.auditDamage(), null);
  }
  assert.ok(paid > 20, `only ${paid} refunds were paid, too few to mean anything`);
});
