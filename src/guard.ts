import { type Db, type Row, posted, rupees } from "./db.ts";
import type { Charge, Provider, Refund } from "./provider.ts";

export const ACTIONS = ["refund", "record_capture", "record_refund", "link_payment", "wait", "no_action", "escalate"] as const;
export type Proposal = {
  action: (typeof ACTIONS)[number];
  order_id?: string; charge_id?: string; refund_id?: string; amount?: number;
  evidence: string[]; reason: string; reply: string;
};
export type Check = { ok: boolean; text: string };
export type Verdict = { verdict: "auto" | "approval" | "blocked"; checks: Check[] };
export type Policy = { autoRefund: number; autoPerDay: number; waitHours: number };
/** Amounts in paise: refunds up to ₹2,000 go through alone, up to ₹20,000 a day in total. */
export const POLICY: Policy = { autoRefund: 200_000, autoPerDay: 2_000_000, waitHours: 48 };

const MISMATCH = "our ledger has a different amount from the provider";

export type Position = {
  order: Row; charges: Charge[]; refunds: Refund[];
  captured: number; refunded: number;
  /** What the customer should have paid in the end. */
  owed: number;
  problems: string[];
};

/** Works out where an order's money really is, from the provider's records and ours. Uses nothing the agent said. */
export async function position(db: Db, provider: Provider, orderId: string): Promise<Position | undefined> {
  const order = db.get("SELECT * FROM orders WHERE id = ?", orderId);
  if (!order) return;
  const charges = await provider.chargesForOrder(orderId);
  // Payments a person linked to this order: the provider doesn't know about the link, but our ledger does.
  for (const { ref } of db.all("SELECT ref FROM ledger WHERE order_id = ? AND account = 'provider' AND ref LIKE 'charge:%'", orderId)) {
    const id = ref.slice("charge:".length);
    const linked = charges.some((c) => c.id === id) ? undefined : await provider.charge(id);
    if (linked) charges.push(linked);
  }
  const refunds = (await Promise.all(charges.map((c) => provider.refundsForCharge(c.id)))).flat();
  const sum = (xs: { amount: number }[]) => xs.reduce((n, x) => n + x.amount, 0);
  const good = charges.filter((c) => c.status === "succeeded");
  const agreed = sum(db.all("SELECT amount FROM refund_requests WHERE order_id = ?", orderId) as any);
  const owed = order.status === "cancelled" ? 0 : Math.max(order.amount - agreed, 0);
  const captured = sum(good), refunded = sum(refunds), net = captured - refunded;
  const problems: string[] = [];
  const booked = (ref: string) => db.get("SELECT amount FROM ledger WHERE ref = ? AND account = 'provider'", ref)?.amount;
  const wrong = [...charges.map((c) => [`charge:${c.id}`, c.status === "succeeded" ? c.amount : undefined]), ...refunds.map((r) => [`refund:${r.id}`, -r.amount])]
    .some(([ref, amount]) => booked(ref as string) !== undefined && booked(ref as string) !== amount);
  if (wrong) problems.push(MISMATCH);
  if (charges.some((c) => c.disputed)) problems.push("a charge is disputed with the bank");
  if (net > owed) problems.push(`the customer has paid ${rupees(net - owed)} too much`);
  if (good.length && net < owed) problems.push(`the customer has paid ${rupees(owed - net)} too little`);
  if (good.some((c) => !posted(db, `charge:${c.id}`)) && net <= owed && order.status === "pending") problems.push("a payment is missing from our ledger");
  if (refunds.some((r) => !posted(db, `refund:${r.id}`))) problems.push("a refund is missing from our ledger");
  if (!good.length && charges.some((c) => c.status === "processing")) problems.push("a payment is still processing");
  if (order.status === "paid" && !good.length) problems.push("the order is marked paid but no payment succeeded");
  return { order, charges, refunds, captured, refunded, owed, problems };
}

/** Money we have promised to the provider but that its records do not show yet. */
export function reserved(db: Db, p: Position, chargeId?: string, exceptKey?: string): number {
  const seen = new Set(p.refunds.map((r) => r.key));
  return db.all("SELECT * FROM moves WHERE order_id = ? AND state <> 'failed'", p.order.id)
    .filter((m) => !seen.has(m.key) && m.key !== exceptKey && (!chargeId || m.charge_id === chargeId))
    .reduce((n, m) => n + m.amount, 0);
}

export function refundChecks(db: Db, p: Position, chargeId: string, amount: number, exceptKey?: string): Check[] {
  const charge = p.charges.find((c) => c.id === chargeId);
  const taken = p.refunds.filter((r) => r.charge_id === chargeId).reduce((n, r) => n + r.amount, 0) + reserved(db, p, chargeId, exceptKey);
  const left = charge ? charge.amount - taken : 0;
  const after = p.captured - p.refunded - reserved(db, p, undefined, exceptKey) - amount;
  return [
    { ok: charge?.status === "succeeded", text: "The provider shows this charge succeeded for this order" },
    { ok: !p.charges.some((c) => c.disputed), text: "No charge on the order is disputed, so the bank isn’t returning the money too" },
    // Without this, a refund could be paid and then be impossible to record.
    { ok: !p.problems.includes(MISMATCH), text: "Amounts already in our ledger match the provider’s" },
    { ok: Number.isSafeInteger(amount) && amount > 0 && amount <= left, text: `The charge has ${rupees(Math.max(left, 0))} left to refund` },
    { ok: after >= p.owed, text: `After refunding, the shop keeps at least the ${rupees(p.owed)} it is owed` },
  ];
}

/**
 * Decides what may happen to a proposal. Every fact is looked up again here.
 * `seen` is the text the agent was actually shown, so it cannot cite records it never opened.
 */
export async function judge(db: Db, provider: Provider, caseId: string, p: Proposal, seen: string, policy = POLICY): Promise<Verdict> {
  const kase = db.get("SELECT * FROM cases WHERE id = ?", caseId)!;
  const checks: Check[] = [];
  const need = (ok: unknown, text: string) => checks.push({ ok: !!ok, text });
  const end = (verdict: "auto" | "approval"): Verdict => ({ verdict: checks.every((c) => c.ok) ? verdict : "blocked", checks });
  if (p.action === "escalate") return { verdict: "approval", checks: [{ ok: true, text: "A person takes over; no money moves" }] };

  const shown = new Set(seen.match(/[A-Za-z]+_[A-Za-z0-9_]+/g));
  const cited = [p.order_id, p.charge_id, p.refund_id, ...p.evidence].filter((x): x is string => !!x);
  need(cited.length && cited.every((id) => shown.has(id)), "Every record it cites is one it opened");

  if (p.action === "no_action") {
    const orders = db.all("SELECT id FROM orders WHERE customer_id = ?", kase.customer_id);
    const all = await Promise.all(orders.map((o) => position(db, provider, o.id)));
    const problems = all.flatMap((x) => x!.problems.map((t) => `${x!.order.id}: ${t}`));
    need(!problems.length, problems.length ? `Our records disagree with “nothing is wrong”: ${problems.join("; ")}` : "The provider and our ledger agree on all this customer’s orders");
    return end("auto");
  }

  const pos = p.order_id ? await position(db, provider, p.order_id) : undefined;
  need(pos && pos.order.customer_id === kase.customer_id, "The order belongs to the customer who wrote in");
  if (!pos || pos.order.customer_id !== kase.customer_id) return end("auto");
  const charge = pos.charges.find((c) => c.id === p.charge_id);

  switch (p.action) {
    case "refund": {
      checks.push(...refundChecks(db, pos, p.charge_id ?? "", p.amount ?? 0));
      return end((p.amount ?? 0) <= policy.autoRefund ? "auto" : "approval");
    }
    case "record_capture":
      need(charge?.status === "succeeded" && !charge.disputed, "The provider shows this charge succeeded and is undisputed");
      need(charge?.amount === pos.order.amount, "The amount matches the order exactly");
      need(pos.order.status === "pending", "The order is still waiting for payment");
      need(charge && !posted(db, `charge:${charge.id}`), "The payment isn’t in our ledger yet");
      return end("auto");
    case "record_refund": {
      const refund = pos.refunds.find((r) => r.id === p.refund_id);
      need(refund, "The provider shows this refund for this order");
      need(refund && !posted(db, `refund:${refund.id}`), "The refund isn’t in our ledger yet");
      return end("auto");
    }
    case "link_payment": {
      const loose = p.charge_id ? await provider.charge(p.charge_id) : undefined;
      need(loose?.status === "succeeded" && !loose.disputed, "The provider shows this charge succeeded and is undisputed");
      need(loose && !loose.order_id && !posted(db, `charge:${loose.id}`), "The payment isn’t attached to any order");
      need(loose?.amount === pos.order.amount, "The amount matches the order exactly");
      need(pos.order.status === "pending" && !pos.charges.some((c) => c.status === "succeeded"), "The order is still waiting for payment");
      return end("approval"); // Only a person can judge whose payment it was.
    }
    case "wait": {
      const hours = charge ? (db.now() - charge.created_at) / 3_600_000 : Infinity;
      need(charge?.status === "processing", "The provider shows this payment is still processing");
      need(hours <= policy.waitHours, `It has been processing for less than ${policy.waitHours} hours`);
      return end("auto");
    }
  }
}
