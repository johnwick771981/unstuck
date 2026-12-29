import { type Agent, type Usage, investigate } from "./agents.ts";
import { Db } from "./db.ts";
import { execute, submit } from "./execute.ts";
import { FakeProvider } from "./provider.ts";
import { Toolbox } from "./tools.ts";
import { type Case, build, matches } from "./world.ts";

export type KindScore = { cases: number; right: number };
export type Score = {
  agent: string; guarded: boolean; cases: number; right: number; blocked: number; people: number; failures: string[];
  /** Paise sent that the right answer did not call for, and paise owed to customers that was sent. */
  wrong: number; correct: number; kinds: Record<string, KindScore>; usage: Usage; misses: { case: string; kind: string; proposed: string; verdict: string }[];
};

/**
 * Runs an agent over generated cases. Proposals that need approval are left waiting, so `wrong` counts only
 * money that would move with nobody looking. `guarded: false` sends every proposed refund straight to the provider.
 */
export async function evaluate(agent: Agent, { per = 20, seed = 1, guarded = true } = {}): Promise<Score> {
  const db = new Db(":memory:"), provider = new FakeProvider(":memory:"), cases = build(db, provider, per, seed);
  const s: Score = { agent: agent.name, guarded, cases: cases.length, right: 0, blocked: 0, people: 0, failures: [], wrong: 0, correct: 0, kinds: {}, usage: { input: 0, output: 0, cached: 0 }, misses: [] };
  const one = async (c: Case) => {
    const box = new Toolbox(db, provider, c.id), { proposal: p, usage, failure } = await investigate(agent, box);
    if (failure) s.failures.push(`${c.id}: ${failure}`);
    if (usage) for (const k of ["input", "output", "cached"] as const) s.usage[k] += usage[k];
    const right = !failure && matches(p, c.expected), kind = (s.kinds[c.kind] ??= { cases: 0, right: 0 });
    let verdict = "none", sent = false;
    if (guarded) {
      const made = await submit(db, provider, c.id, agent.name, p, { seen: box.seen, steps: box.steps });
      verdict = made.verdict;
      if (verdict === "blocked") s.blocked++;
      if (verdict !== "auto") s.people++;
      sent = verdict === "auto" && (await execute(db, provider, made.id, {}, { autoRefund: 200_000, autoPerDay: Infinity, waitHours: 48 })) === "done" && p.action === "refund";
    } else if (p.action === "refund") {
      sent = await provider.sendRefund(`raw_${c.id}`, p.charge_id!, p.amount!).then(() => true, () => false);
    }
    if (sent) s[right ? "correct" : "wrong"] += p.amount!;
    kind.cases++;
    if (right) { s.right++; kind.right++; }
    else s.misses.push({ case: c.id, kind: c.kind, proposed: p.action, verdict });
  };
  // Four at a time keeps API runs reasonable; local agents finish immediately anyway.
  const queue = [...cases];
  await Promise.all(Array.from({ length: 4 }, async () => { for (let c; (c = queue.shift()); ) await one(c); }));
  if (guarded && db.auditDamage() !== null) throw new Error("the audit trail is damaged");
  db.close();
  provider.sql.close();
  return s;
}
