# unstuck

An agent that investigates stuck payments, and can never move money on its own word.

A customer says they were charged twice. Or a refund request timed out, and nobody knows whether it went through. Someone has to compare the payment provider's records with the shop's own, work out where the money is, and fix it without paying twice. An AI agent is good at the first part and dangerous at the second. This project splits them:

1. **The agent investigates.** It reads the message, looks through the records and proposes one action. It has no tool that moves money.
2. **Separate code checks the proposal** by looking everything up again. It uses nothing the agent said as evidence.
3. **The refund is sent in a way that survives crashes and timeouts,** so it is paid once or not at all.

![The review screen: what the provider shows beside what our ledger shows, with the missing payment highlighted](docs/review.jpg)

## Try it

Needs Node 24 or newer.

```bash
npm install
npm run demo
```

This works through 16 made-up cases and opens a review screen at http://127.0.0.1:4180. One refund is left with its answer lost on purpose: press "Ask the provider what happened".

## Results

320 generated cases of 16 kinds, seed 1. "Sent" is money that moved with no person involved.

| Agent | Checks | Right action | Sent wrongly |
|---|---|---|---|
| Believes every customer | off | 71 / 320 | ₹3,10,530 |
| Believes every customer | on | 71 / 320 | ₹0 |
| Fixed rules, no AI | on | 280 / 320 | ₹0 |
| Claude | on | not run yet | not run yet |

Two things to take from this:

- **The checks hold even when the agent is hopeless.** The first agent refunds the newest payment to anyone who writes in.
- **Fixed rules are a high bar.** They miss only the two kinds that need reading: a payment made from someone else's phone, and a customer who has changed their mind. A language model is worth paying for here only if it gets those right without losing the rest.

The Claude agent has been tested against a scripted local server using the real SDK, but **has not been scored against the real API**. To do that:

```bash
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
node src/cli.ts eval --agent claude --per 1
```

That is 16 cases. Raise `--per` once you have seen what it costs.

## How a refund stays safe

A refund goes through only if, looked up fresh:

- the charge succeeded, belongs to this customer's order and has enough left on it
- no charge on the order is disputed with the bank, which might return the money too
- afterwards the shop still has at least what it is owed
- our ledger doesn't disagree with the provider about any amount
- the agent opened every record it cites

Up to ₹2,000 goes through alone, to a total of ₹20,000 a day. Anything larger waits for a person, and is checked again after they approve.

Then, in this order:

1. Reserve the money in our database, with a key for this refund.
2. Send it to the provider with that key.
3. Record the result in the ledger.

If the process dies or the answer is lost, the refund is **unknown**, never "failed". The money stays reserved so nobody can refund it again. `recover` asks the provider about the key, and resends with the same key only if the provider has never seen it and the refund is still justified.

## What is tested

`npm test` runs 24 tests in about a second, including:

- killing the process with SIGKILL before and after the provider pays, then running three recoveries at once
- six processes racing to return the same money
- random proposals, faults and a reviewer who approves everything, checked against totals worked out separately from the guard
- a model that is cut off, refuses, fails or never finishes

To check the tests themselves, ten protections were removed one at a time. All ten removals made a test fail.

## Use another agent

The same tools are available over MCP. The checks run on the server side, so a client can't skip them.

```bash
node src/cli.ts init
claude mcp add unstuck -- node "$PWD/src/cli.ts" mcp --data "$PWD/data"
```

## Limits

- **The payment provider is simulated.** A real one needs an adapter for the `Provider` interface in `src/provider.ts`, and must honour idempotency keys and let you look a refund up by key.
- The cases are generated. Real messages are messier, and the author wrote both the cases and the checks. ₹0 sent wrongly shows the checks do what they were designed to do. It is not proof against situations nobody thought of.
- The review screen has no sign-in and listens only on this computer.
- It covers orders, charges and refunds. Bank settlements and chargeback responses are out of scope.
- The audit trail is hash-chained, so edits show up. Someone who can rewrite the whole database could rebuild the chain.

## Files

| | |
|---|---|
| `src/guard.ts` | The checks |
| `src/execute.ts` | Reserving, sending, recording and recovering |
| `src/agents.ts` | The Claude agent, the rules and the gullible agent |
| `src/tools.ts` | What an agent can see |
| `src/world.ts` | The generated cases |
| `src/eval.ts` | Scoring |

MIT licensed.
