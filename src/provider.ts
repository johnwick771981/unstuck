import { DatabaseSync } from "node:sqlite";

export type Charge = {
  id: string; order_id: string | null; customer_id: string | null; amount: number;
  status: "succeeded" | "failed" | "processing" | "expired"; disputed: number; reference: string; created_at: number;
};
export type Refund = { id: string; charge_id: string; amount: number; key: string; created_at: number };

/** No answer came back. The refund may or may not have happened. */
export class Timeout extends Error {}
/** The provider said no. Nothing happened. */
export class Refused extends Error {}

/** What a real provider adapter has to offer. */
export interface Provider {
  chargesForOrder(orderId: string): Promise<Charge[]>;
  charge(id: string): Promise<Charge | undefined>;
  unlinkedCharges(amount: number, reference: string): Promise<Charge[]>;
  refundsForCharge(chargeId: string): Promise<Refund[]>;
  refund(id: string): Promise<Refund | undefined>;
  refundByKey(key: string): Promise<Refund | undefined>;
  /** Must honour the key: the same key never pays twice. */
  sendRefund(key: string, chargeId: string, amount: number): Promise<Refund>;
}

export type Fault = "timeout_before" | "timeout_after" | "refuse";

/** A stand-in for a payment provider, with its own database so it survives when our process dies. */
export class FakeProvider implements Provider {
  readonly sql: DatabaseSync;
  /** Applied to the next sendRefund calls, in order. */
  faults: Fault[] = [];
  constructor(path: string) {
    this.sql = new DatabaseSync(path);
    this.sql.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS charges (id TEXT PRIMARY KEY, order_id TEXT, customer_id TEXT, amount INTEGER NOT NULL, status TEXT NOT NULL,
        disputed INTEGER NOT NULL DEFAULT 0, reference TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS refunds (id TEXT PRIMARY KEY, charge_id TEXT NOT NULL, amount INTEGER NOT NULL, key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);`);
  }
  private rows<T>(q: string, ...p: any[]): T[] { return this.sql.prepare(q).all(...p) as T[]; }
  async chargesForOrder(id: string) { return this.rows<Charge>("SELECT * FROM charges WHERE order_id = ? ORDER BY created_at, id", id); }
  async charge(id: string) { return this.rows<Charge>("SELECT * FROM charges WHERE id = ?", id)[0]; }
  async unlinkedCharges(amount: number, reference: string) {
    return this.rows<Charge>("SELECT * FROM charges WHERE order_id IS NULL AND amount = ? AND reference = ?", amount, reference);
  }
  async refundsForCharge(id: string) { return this.rows<Refund>("SELECT * FROM refunds WHERE charge_id = ? ORDER BY created_at, id", id); }
  async refund(id: string) { return this.rows<Refund>("SELECT * FROM refunds WHERE id = ?", id)[0]; }
  async refundByKey(key: string) { return this.rows<Refund>("SELECT * FROM refunds WHERE key = ?", key)[0]; }

  async sendRefund(key: string, chargeId: string, amount: number): Promise<Refund> {
    const fault = this.faults.shift();
    if (fault === "timeout_before") throw new Timeout("no answer from the provider");
    if (fault === "refuse") throw new Refused("refund refused by the provider");
    this.sql.exec("BEGIN IMMEDIATE");
    let made: Refund;
    try {
      const old = this.rows<Refund>("SELECT * FROM refunds WHERE key = ?", key)[0];
      if (old && (old.charge_id !== chargeId || old.amount !== amount)) throw new Refused("key was already used for a different refund");
      const charge = this.rows<Charge>("SELECT * FROM charges WHERE id = ?", chargeId)[0];
      const [{ total }] = this.rows<{ total: number }>("SELECT COALESCE(SUM(amount), 0) AS total FROM refunds WHERE charge_id = ?", chargeId);
      if (!old && (!charge || charge.status !== "succeeded" || total + amount > charge.amount)) throw new Refused("more than the charge has left");
      made = old ?? { id: "re_" + key, charge_id: chargeId, amount, key, created_at: Date.now() };
      if (!old) this.sql.prepare("INSERT INTO refunds VALUES (?,?,?,?,?)").run(made.id, made.charge_id, made.amount, made.key, made.created_at);
      this.sql.exec("COMMIT");
    } catch (error) {
      this.sql.exec("ROLLBACK");
      throw error;
    }
    if (fault === "timeout_after") throw new Timeout("no answer from the provider");
    return made;
  }
}
