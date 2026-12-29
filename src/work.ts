import { type Agent, investigate } from "./agents.ts";
import type { Db } from "./db.ts";
import { type Outcome, execute, submit } from "./execute.ts";
import type { Provider } from "./provider.ts";
import { Toolbox } from "./tools.ts";

/** One case from start to finish: investigate, check, and carry it out if that is allowed. */
export async function handle(db: Db, provider: Provider, agent: Agent, caseId: string) {
  const box = new Toolbox(db, provider, caseId);
  const { proposal } = await investigate(agent, box);
  const made = await submit(db, provider, caseId, agent.name, proposal, { seen: box.seen, steps: box.steps });
  const outcome: Outcome = made.verdict === "auto" ? await execute(db, provider, made.id) : made.verdict === "blocked" ? "blocked" : "needs_approval";
  return { proposal, outcome: proposal.action === "escalate" ? "needs_person" as const : outcome, checks: made.checks };
}
