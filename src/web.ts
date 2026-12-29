import { randomBytes } from "node:crypto";
import { type Server, createServer } from "node:http";
import { type Db, type Row, posted, rupees } from "./db.ts";
import { closeCase, decide, execute, recover } from "./execute.ts";
import { type Check, type Proposal, position } from "./guard.ts";
import type { Provider } from "./provider.ts";

const e = (x: unknown) => String(x).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const CSS = `
:root{color-scheme:light dark;--bg:light-dark(#fff,#0c1716);--side:light-dark(#eef4f2,#12211f);--ink:light-dark(#10201e,#e8f1ef);--soft:light-dark(#4d615e,#a3b8b4);--line:light-dark(#d2dedb,#29403c);--key:light-dark(#0b6b5b,#5fd3bb);--onkey:light-dark(#fff,#06201b);--gap:light-dark(#ffe1cf,#54290f);--gapink:light-dark(#8a3200,#ffc7a3)}
*{box-sizing:border-box;min-width:0}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:inherit}:focus-visible{outline:3px solid var(--key);outline-offset:2px}h1,h2,h3,p,ul{margin:0;padding:0}ul{list-style:none}
.app{display:grid;grid-template-columns:320px minmax(0,1fr);min-height:100vh}
aside{background:var(--side);padding:24px 14px;height:100vh;position:sticky;top:0;overflow-y:auto}aside h1{font-size:22px;padding:0 10px 4px}aside h1 a{text-decoration:none}
aside h2{font-size:14px;padding:20px 10px 6px;color:var(--soft)}aside li a{display:block;padding:9px 10px;border-radius:6px;text-decoration:none}aside li a:hover{background:var(--bg)}aside li a[aria-current]{background:var(--key);color:var(--onkey)}
aside li span{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:14px;opacity:.85}
main{padding:36px clamp(16px,4vw,56px) 72px;max-width:1040px}main h2{font-size:28px;line-height:1.2;letter-spacing:-.01em}main h3{font-size:19px;margin:36px 0 10px}
.said{font-size:19px;line-height:1.45;white-space:pre-wrap;max-width:62ch;margin-top:12px;overflow-wrap:anywhere}.soft{color:var(--soft)}
.sides{width:100%;border-collapse:separate;border-spacing:0 6px;table-layout:fixed}.sides th{text-align:left;font-weight:600;padding:0 14px 2px}.sides td{background:var(--side);padding:12px 14px;vertical-align:top;overflow-wrap:anywhere}
.sides td:first-child{border-radius:6px 0 0 6px;border-right:2px solid var(--bg)}.sides td:last-child{border-radius:0 6px 6px 0}.sides td.gap{background:var(--gap);color:var(--gapink);font-weight:600}.sides b{display:block;font-size:19px;font-variant-numeric:tabular-nums}.sides small{font-size:14px}
.order{margin-top:20px}.order p{padding:0 0 6px}
.checks li{padding:7px 0 7px 30px;position:relative}.checks li::before{content:"✓";position:absolute;left:4px;font-weight:700;color:var(--key)}.checks .no{color:var(--gapink);font-weight:600}.checks .no::before{content:"✕";color:inherit}
.reply{border:1px solid var(--line);border-radius:6px;padding:14px 16px;max-width:62ch}
.act{display:flex;flex-wrap:wrap;gap:10px;margin-top:24px}button{font:inherit;font-weight:600;min-height:46px;padding:0 20px;border-radius:6px;border:2px solid var(--key);background:none;color:var(--ink);cursor:pointer}button.go{background:var(--key);color:var(--onkey)}button:hover{filter:brightness(1.1)}
summary{cursor:pointer;margin-top:36px;font-weight:600}pre{background:var(--side);padding:12px;border-radius:6px;overflow-x:auto;font:13px/1.5 ui-monospace,Menlo,monospace;max-height:320px}
@media(max-width:800px){.app{grid-template-columns:minmax(0,1fr)}aside{height:auto;position:static;max-height:44vh}main{padding-top:24px}.sides td{padding:10px}}
`;

const VERB: Record<Proposal["action"], (p: Proposal) => string> = {
  refund: (p) => `Refund ${rupees(p.amount ?? 0)}`, record_capture: () => "Record the missing payment", record_refund: () => "Record the missing refund",
  link_payment: () => "Attach this payment to the order", wait: () => "Wait for the payment to finish", no_action: () => "Do nothing: the records agree", escalate: () => "A person needs to decide",
};
const STATE: Record<string, string> = {
  ready: "Ready to run", needs_approval: "Waiting for your approval", blocked: "Blocked by the checks", running: "Sending, no answer yet", unknown: "Sent, but the provider never answered",
  done: "Done", failed: "The provider refused it", rejected: "Rejected",
};

async function orders(db: Db, provider: Provider, customer: string) {
  const list = db.all("SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC", customer);
  const parts = await Promise.all(list.map(async (o) => {
    const p = (await position(db, provider, o.id))!;
    const cell = (ref: string, amount: number) => posted(db, ref) ? `<td><b>${rupees(amount)}</b><small>recorded</small></td>` : `<td class="gap"><b>Missing</b><small>not in our ledger</small></td>`;
    const rows = p.charges.map((c) => {
      const word = { succeeded: "paid", failed: "failed", processing: "still processing", expired: "hold expired, never taken" }[c.status];
      const charge = `<tr><td><b>${rupees(c.amount)}</b><small>${word}${c.disputed ? ", disputed with the bank" : ""} · ${e(c.id)}</small></td>${c.status === "succeeded" ? cell(`charge:${c.id}`, c.amount) : "<td><b>–</b><small>nothing to record</small></td>"}</tr>`;
      return charge + p.refunds.filter((r) => r.charge_id === c.id).map((r) => `<tr><td><b>−${rupees(r.amount)}</b><small>refunded · ${e(r.id)}</small></td>${cell(`refund:${r.id}`, -r.amount)}</tr>`).join("");
    }).join("") || `<tr><td>No payments</td><td>Nothing recorded</td></tr>`;
    const agreed = db.all("SELECT amount FROM refund_requests WHERE order_id = ?", o.id).map((r) => ` · refund of ${rupees(r.amount)} agreed`).join("");
    return `<div class="order"><p><strong>${e(o.item)}</strong>, ${rupees(o.amount)}, ${o.status} <span class="soft">· ${e(o.id)}${agreed}</span></p><table class="sides"><thead><tr><th scope="col">Payment provider</th><th scope="col">Our ledger</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }));
  return parts.join("");
}

/** The review screen. It has no sign-in, so it only listens on this computer. */
export function web(db: Db, provider: Provider): Server {
  const token = randomBytes(24).toString("hex");
  const latest = (id: string) => db.get("SELECT * FROM proposals WHERE case_id = ? ORDER BY id DESC LIMIT 1", id);
  const group = (c: Row, p?: Row) => p?.status === "unknown" || p?.status === "running" ? "No answer from the provider" : ({ needs_approval: "Waiting for approval", needs_person: "Needs a person", open: "Not looked at yet", waiting: "Waiting for a payment", resolved: "Resolved" } as any)[c.status];
  const ORDER = ["No answer from the provider", "Waiting for approval", "Needs a person", "Not looked at yet", "Waiting for a payment", "Resolved"];

  const page = async (id?: string) => {
    const cases = db.all("SELECT * FROM cases ORDER BY id").map((c) => ({ c, p: latest(c.id) }));
    const current = cases.find((x) => x.c.id === id) ?? (id ? undefined : ORDER.map((g) => cases.find((x) => group(x.c, x.p) === g)).find(Boolean));
    if (!current) return undefined;
    const { c, p } = current, body: Proposal | undefined = p && JSON.parse(p.body);
    const side = ORDER.map((g) => {
      const list = cases.filter((x) => group(x.c, x.p) === g);
      return list.length ? `<h2>${g} (${list.length})</h2><ul>${list.map((x) => `<li><a href="/case/${e(x.c.id)}"${x.c === c ? ' aria-current="page"' : ""}>${x.p ? e(VERB[JSON.parse(x.p.body).action as Proposal["action"]](JSON.parse(x.p.body))) : e(x.c.id)}<span>${e(x.c.message)}</span></a></li>`).join("")}</ul>` : "";
    }).join("");
    const button = (action: string, label: string, go = false) => `<form method="post" action="/${action}"><input type="hidden" name="token" value="${token}"><input type="hidden" name="case" value="${e(c.id)}"><button${go ? ' class="go"' : ""}>${label}</button></form>`;
    const act = !p || !body ? "" : p.status === "needs_approval" && body.action !== "escalate" ? button(`approve/${p.id}`, e(VERB[body.action](body)), true) + button(`reject/${p.id}`, "Reject") : ["unknown", "running"].includes(p.status) ? button("recover", "Ask the provider what happened", true) : c.status === "needs_person" ? button("close", "Mark as handled") : "";
    const checks = p ? (JSON.parse(p.checks) as Check[]).map((k) => `<li${k.ok ? "" : ' class="no"'}>${e(k.text)}</li>`).join("") : "";
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(c.id)} · unstuck</title><style>${CSS}</style></head><body><div class="app">
<aside><h1><a href="/">unstuck</a></h1>${side}</aside><main>
<h2>${body ? e(VERB[body.action](body)) : "Not looked at yet"}</h2><p class="soft">${p ? `${body?.action === "escalate" && p.status === "needs_approval" ? "Handed over, no money moved" : STATE[p.status]} · proposed by the ${e(p.agent)} agent` : "No agent has worked on this case"}${p?.approved_by ? ` · decided by ${e(p.approved_by)}` : ""}</p>
${body ? `<p class="said">${e(body.reason)}</p>` : ""}${act ? `<div class="act">${act}</div>` : ""}
<h3>What the customer wrote</h3><p class="reply">${e(c.message).replace(/\n/g, "<br>")}</p>
<h3>Where the money is now</h3>${await orders(db, provider, c.customer_id)}
${checks ? `<h3>Checked without the agent</h3><ul class="checks">${checks}</ul>` : ""}
${body ? `<h3>Draft reply, not sent</h3><p class="reply">${e(body.reply)}</p>` : ""}
${p ? `<details><summary>Everything the agent looked at</summary>${JSON.parse(p.trace).steps.map((s: any) => `<pre>${e(s.tool)}(${e(JSON.stringify(s.input))})\n${e(JSON.stringify(s.output, null, 2))}</pre>`).join("")}</details>` : ""}
</main></div></body></html>`;
  };

  return createServer(async (req, res) => {
    const send = (status: number, text: string, headers = {}) => res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "same-origin",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", ...headers }).end(text);
    try {
      // Refuse other host names, so a website can't reach this page by pointing its own domain at 127.0.0.1.
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) return send(403, "This page is only available on this computer.");
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (req.method === "GET") {
        const html = path === "/" ? await page() : path.startsWith("/case/") ? await page(path.slice(6)) : undefined;
        return html ? send(200, html) : send(404, "Not found");
      }
      if (req.method !== "POST") return send(405, "Not allowed");
      let raw = "";
      for await (const part of req) if ((raw += part).length > 4096) return send(413, "Too large");
      const form = new URLSearchParams(raw);
      if (form.get("token") !== token) return send(403, "This form is out of date. Go back and reload the page.");
      const [, action, id] = path.split("/");
      if (action === "approve") { if (decide(db, Number(id), "reviewer", true)) await execute(db, provider, Number(id)); }
      else if (action === "reject") decide(db, Number(id), "reviewer", false);
      else if (action === "close") closeCase(db, form.get("case") ?? "", "reviewer");
      else if (action === "recover") await recover(db, provider);
      else return send(404, "Not found");
      send(303, "", { location: "/case/" + encodeURIComponent(form.get("case") ?? "") });
    } catch (error) {
      console.error(error);
      if (!res.headersSent) send(500, "Something went wrong. Nothing was assumed to have been paid.");
    }
  });
}
