import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/** Our own records. The payment provider keeps its own, separate database (see provider.ts). */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, item TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL CHECK (status IN ('pending','paid','cancelled')), created_at INTEGER NOT NULL);
-- Refunds the shop has already agreed to give. The money may or may not have left yet.
CREATE TABLE IF NOT EXISTS refund_requests (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
  amount INTEGER NOT NULL CHECK (amount > 0), note TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ledger (
  ref TEXT NOT NULL, account TEXT NOT NULL, order_id TEXT NOT NULL, amount INTEGER NOT NULL,
  PRIMARY KEY (ref, account)) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END;
CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, message TEXT NOT NULL, opened_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','waiting','needs_approval','needs_person','resolved')));
CREATE TABLE IF NOT EXISTS proposals (
  id INTEGER PRIMARY KEY, case_id TEXT NOT NULL REFERENCES cases(id), agent TEXT NOT NULL,
  body TEXT NOT NULL, checks TEXT NOT NULL, trace TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('auto','approval','blocked')),
  status TEXT NOT NULL CHECK (status IN ('ready','needs_approval','blocked','running','unknown','done','failed','rejected')),
  approved_by TEXT);
-- One row per attempt to send money, written before the provider is called.
CREATE TABLE IF NOT EXISTS moves (
  key TEXT PRIMARY KEY, proposal_id INTEGER NOT NULL UNIQUE REFERENCES proposals(id), order_id TEXT NOT NULL,
  charge_id TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0), automatic INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('sent','done','failed')), created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, data TEXT NOT NULL, prev TEXT NOT NULL, hash TEXT NOT NULL);
`;

export type Row = Record<string, any>;

export class Db {
  readonly sql: DatabaseSync;
  constructor(path: string) {
    this.sql = new DatabaseSync(path);
    this.sql.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    if (path !== ":memory:") this.sql.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    this.sql.exec(SCHEMA);
  }
  all(q: string, ...p: any[]): Row[] { return this.sql.prepare(q).all(...p) as Row[]; }
  get(q: string, ...p: any[]): Row | undefined { return this.sql.prepare(q).get(...p) as Row | undefined; }
  run(q: string, ...p: any[]): number { return Number(this.sql.prepare(q).run(...p).changes); }
  close() { this.sql.close(); }

  /** Runs synchronous work while holding the write lock, so nothing else can write in between. */
  tx<T>(work: () => T): T {
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const out = work();
      this.sql.exec("COMMIT");
      return out;
    } catch (error) {
      this.sql.exec("ROLLBACK");
      throw error;
    }
  }

  /** The time the records describe. Fixed for generated data, so results repeat. */
  now(): number { return Number(this.get("SELECT v FROM meta WHERE k = 'now'")?.v ?? Date.now()); }

  /** Must be called inside tx(). Each entry includes the hash of the one before it. */
  audit(event: string, data: object) {
    const last = this.get("SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1");
    const entry = { seq: (last?.seq ?? 0) + 1, at: Date.now(), event, data: JSON.stringify(data), prev: last?.hash ?? "" };
    this.run("INSERT INTO audit VALUES (?,?,?,?,?,?)", entry.seq, entry.at, entry.event, entry.data, entry.prev, auditHash(entry));
  }

  /** Returns the number of the first damaged audit entry, or null. */
  auditDamage(): number | null {
    let prev = "", expected = 1;
    for (const e of this.all("SELECT * FROM audit ORDER BY seq")) {
      if (e.seq !== expected || e.prev !== prev || e.hash !== auditHash(e)) return expected;
      prev = e.hash;
      expected++;
    }
    return null;
  }
}

function auditHash(e: Row) {
  return createHash("sha256").update(JSON.stringify([e.seq, e.at, e.event, e.data, e.prev])).digest("hex");
}

/** Double entry: what the provider holds for us goes up, and sales go down by the same amount. Safe to repeat. */
export function post(db: Db, ref: string, orderId: string, amount: number) {
  if (!Number.isSafeInteger(amount) || amount === 0) throw new Error(`bad ledger amount ${amount}`);
  const there = db.get("SELECT amount FROM ledger WHERE ref = ? AND account = 'provider'", ref);
  if (there) {
    if (there.amount !== amount) throw new Error(`${ref} is already posted with a different amount`);
    return;
  }
  db.run("INSERT INTO ledger VALUES (?, 'provider', ?, ?), (?, 'sales', ?, ?)", ref, orderId, amount, ref, orderId, -amount);
}

export const posted = (db: Db, ref: string) => !!db.get("SELECT 1 FROM ledger WHERE ref = ? LIMIT 1", ref);
export const rupees = (paise: number) => (paise < 0 ? "−₹" : "₹") + (Math.abs(paise) / 100).toLocaleString("en-IN", { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 });
