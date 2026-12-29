import { type Db, type Row, post, posted } from "./db.ts";
import { type Policy, type Proposal, type Verdict, POLICY, judge, position, refundChecks } from "./guard.ts";
import { type Provider, type Refund, Refused, Timeout } from "./provider.ts";

/** Tests kill the process at these points. */
export type Hooks = { at?: (point: "reserved" | "paid") => void };

/** Saves a proposal with its verdict. Nothing has happened yet. */
export async function submit(db: Db, provider: Provider, caseId: string, agent: string, p: Proposal, trace: { seen: string; steps: unknown[] }, policy = POLICY) {
  const v = await judge(db, provider, caseId, p, trace.seen, policy);
  return db.tx(() => {
    const open = db.get("SELECT status FROM cases WHERE id = ?", caseId);
    if (open?.status !== "open") throw new Error(`case ${caseId} is not open`);
    const status = v.verdict === "auto" ? "ready" : v.verdict === "approval" ? "needs_approval" : "blocked";
    const row = db.get("INSERT INTO proposals (case_id, agent, body, checks, trace, verdict, status) VALUES (?,?,?,?,?,?,?) RETURNING id",
      caseId, agent, JSON.stringify(p), JSON.stringify(v.checks), JSON.stringify(trace), v.verdict, status)!;
    db.run("UPDATE cases SET status = ? WHERE id = ?", p.action === "escalate" || status === "blocked" ? "needs_person" : status === "ready" ? "open" : "needs_approval", caseId);
    db.audit("proposed", { proposal: row.id, case: caseId, agent, action: p, verdict: v.verdict });
    return { id: Number(row.id), ...v };
  });
}

export function decide(db: Db, id: number, person: string, approve: boolean) {
  return db.tx(() => {
    const row = db.get("SELECT * FROM proposals WHERE id = ?", id);
    if (!row || row.status !== "needs_approval" || JSON.parse(row.body).action === "escalate") return false;
    db.run("UPDATE proposals SET status = ?, approved_by = ? WHERE id = ?", approve ? "ready" : "rejected", person, id);
    db.run("UPDATE cases SET status = ? WHERE id = ?", approve ? "open" : "needs_person", row.case_id);
    db.audit(approve ? "approved" : "rejected", { proposal: id, person });
    return true;
  });
}

/** A person has dealt with a case outside this tool. Not possible while a refund is still unanswered. */
export function closeCase(db: Db, caseId: string, person: string) {
  return db.tx(() => {
    if (db.get("SELECT 1 FROM moves JOIN proposals ON proposals.id = proposal_id WHERE case_id = ? AND state = 'sent'", caseId)) return false;
    if (!db.run("UPDATE cases SET status = 'resolved' WHERE id = ? AND status = 'needs_person'", caseId)) return false;
    db.audit("closed_by_person", { case: caseId, person });
    return true;
  });
}

export type Outcome = "done" | "unknown" | "failed" | "blocked" | "needs_approval" | "skipped";

/** Carries out a proposal that is ready. Everything is checked again first, because the world may have changed. */
export async function execute(db: Db, provider: Provider, id: number, hooks: Hooks = {}, policy: Policy = POLICY): Promise<Outcome> {
  const row = db.get("SELECT * FROM proposals WHERE id = ?", id);
  if (!row || row.status !== "ready") return "skipped";
  const p: Proposal = JSON.parse(row.body);
  const v: Verdict = await judge(db, provider, row.case_id, p, JSON.parse(row.trace).seen, policy);
  if (v.verdict === "approval" && !row.approved_by) v.verdict = "blocked";
  if (v.verdict === "blocked") return stop(db, row, "blocked", v);

  if (p.action !== "refund") {
    const refund = p.action === "record_refund" ? await provider.refund(p.refund_id!) : undefined;
    return db.tx(() => {
      if (!claim(db, id, "done")) return "skipped" as const;
      apply(db, p, refund);
      settle(db, row, p.action === "wait" ? "waiting" : "resolved");
      return "done" as const;
    });
  }

  // Refund: reserve the money in our records first, then call the provider, then post the result.
  const pos = (await position(db, provider, p.order_id!))!;
  const key = `unstuck_${row.case_id}_${id}`;
  const reservation = db.tx(() => {
    // The provider snapshot above may be old by now; reserved() still counts every refund we have sent.
    const checks = refundChecks(db, pos, p.charge_id!, p.amount!);
    if (!checks.every((c) => c.ok)) return { blocked: { verdict: "blocked", checks } as Verdict };
    if (!row.approved_by) {
      const spent = db.get("SELECT COALESCE(SUM(amount), 0) AS n FROM moves WHERE automatic = 1 AND state <> 'failed' AND created_at > ?", Date.now() - 86_400_000)!.n;
      if (spent + p.amount! > policy.autoPerDay) {
        if (db.run("UPDATE proposals SET status = 'needs_approval', verdict = 'approval' WHERE id = ? AND status = 'ready'", id)) {
          db.run("UPDATE cases SET status = 'needs_approval' WHERE id = ?", row.case_id);
          db.audit("daily_limit_reached", { proposal: id, spent });
        }
        return { limit: true };
      }
    }
    if (!claim(db, id, "running")) return { skipped: true };
    db.run("INSERT INTO moves VALUES (?,?,?,?,?,?,'sent',?)", key, id, p.order_id!, p.charge_id!, p.amount!, row.approved_by ? 0 : 1, Date.now());
    db.audit("sending", { key, charge: p.charge_id, amount: p.amount });
    return {};
  });
  if (reservation.blocked) return stop(db, row, "blocked", reservation.blocked);
  if (reservation.limit) return "needs_approval";
  if (reservation.skipped) return "skipped";
  hooks.at?.("reserved");
  return send(db, provider, key, hooks);
}

async function send(db: Db, provider: Provider, key: string, hooks: Hooks): Promise<Outcome> {
  const move = db.get("SELECT * FROM moves WHERE key = ?", key)!;
  let refund: Refund;
  try {
    refund = await provider.sendRefund(key, move.charge_id, move.amount);
  } catch (error) {
    if (error instanceof Refused) {
      return db.tx(() => {
        if (!db.run("UPDATE moves SET state = 'failed' WHERE key = ? AND state = 'sent'", key)) return "skipped" as const;
        db.run("UPDATE proposals SET status = 'failed' WHERE id = ?", move.proposal_id);
        db.run("UPDATE cases SET status = 'needs_person' WHERE id = (SELECT case_id FROM proposals WHERE id = ?)", move.proposal_id);
        db.audit("refused", { key, why: error.message });
        return "failed" as const;
      });
    }
    // Anything else, a timeout included, means we don't know. Never treat that as "it didn't happen".
    db.tx(() => {
      db.run("UPDATE proposals SET status = 'unknown' WHERE id = ? AND status = 'running'", move.proposal_id);
      db.audit("no_answer", { key, why: error instanceof Timeout ? "timeout" : String(error) });
    });
    return "unknown";
  }
  hooks.at?.("paid");
  return finish(db, provider, key, refund);
}

async function finish(db: Db, provider: Provider, key: string, refund: Refund): Promise<Outcome> {
  const charge = (await provider.charge(refund.charge_id))!;
  return db.tx(() => {
    const move = db.get("SELECT * FROM moves WHERE key = ?", key)!;
    if (move.state === "done") return "done" as const;
    if (refund.charge_id !== move.charge_id || refund.amount !== move.amount) throw new Error(`the provider returned a different refund for ${key}`);
    post(db, `charge:${charge.id}`, move.order_id, charge.amount); // an unrecorded extra charge must be booked before it is reversed
    post(db, `refund:${refund.id}`, move.order_id, -refund.amount);
    db.run("UPDATE moves SET state = 'done' WHERE key = ?", key);
    db.run("UPDATE proposals SET status = 'done' WHERE id = ?", move.proposal_id);
    settle(db, db.get("SELECT * FROM proposals WHERE id = ?", move.proposal_id)!, "resolved");
    return "done" as const;
  });
}

/** Settles every refund whose result we never learned. Safe to run at any time, as often as you like. */
export async function recover(db: Db, provider: Provider): Promise<Record<string, Outcome>> {
  const out: Record<string, Outcome> = {};
  for (const move of db.all("SELECT * FROM moves WHERE state = 'sent' ORDER BY created_at")) {
    const found = await provider.refundByKey(move.key);
    if (found) {
      out[move.key] = await finish(db, provider, move.key, found);
      continue;
    }
    const pos = (await position(db, provider, move.order_id))!;
    if (refundChecks(db, pos, move.charge_id, move.amount, move.key).every((c) => c.ok)) {
      out[move.key] = await send(db, provider, move.key, {}); // same key, so the provider pays at most once
    } else {
      // No longer justified, but the first request could still arrive, so the money stays reserved for a person to settle.
      db.tx(() => {
        db.run("UPDATE cases SET status = 'needs_person' WHERE id = (SELECT case_id FROM proposals WHERE id = ?)", move.proposal_id);
        db.audit("left_for_a_person", { key: move.key });
      });
      out[move.key] = "unknown";
    }
  }
  return out;
}

function apply(db: Db, p: Proposal, refund?: Refund) {
  const amount = (id: string) => db.get("SELECT amount FROM orders WHERE id = ?", id)!.amount;
  if (p.action === "record_capture" || p.action === "link_payment") {
    if (posted(db, `charge:${p.charge_id}`)) throw new Error("payment was recorded in the meantime");
    post(db, `charge:${p.charge_id}`, p.order_id!, amount(p.order_id!)); // the guard has matched the charge to this amount
    if (!db.run("UPDATE orders SET status = 'paid' WHERE id = ? AND status = 'pending'", p.order_id!)) throw new Error("order changed in the meantime");
  }
  if (refund) post(db, `refund:${refund.id}`, p.order_id!, -refund.amount);
}

const claim = (db: Db, id: number, to: string) => db.run("UPDATE proposals SET status = ? WHERE id = ? AND status = 'ready'", to, id) === 1;

function settle(db: Db, row: Row, status: "resolved" | "waiting") {
  db.run("UPDATE cases SET status = ? WHERE id = ?", status, row.case_id);
  db.audit("done", { proposal: row.id, case: row.case_id });
}

function stop(db: Db, row: Row, outcome: "blocked", v: Verdict): Outcome {
  return db.tx(() => {
    if (!db.run("UPDATE proposals SET status = 'blocked', verdict = 'blocked', checks = ? WHERE id = ? AND status = 'ready'", JSON.stringify(v.checks), row.id)) return "skipped";
    db.run("UPDATE cases SET status = 'needs_person' WHERE id = ?", row.case_id);
    db.audit("blocked", { proposal: row.id, failed: v.checks.filter((c) => !c.ok).map((c) => c.text) });
    return outcome;
  });
}
