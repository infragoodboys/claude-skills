---
name: session-cost
description: Split a Claude Code session's cost by step (each wake or prompt), by sub-agent and by cause (cache reads, cache writes, output), and name every cache break with its cause. Use when a thread finishes and its cost goes in a ledger, when a cost review needs per-step numbers, or when asked why a session cost what it did.
---

# Session cost

One command reads this session's own transcript and says where the money went.
It reads local files only: no network, no exec, and it writes nothing unless you pass `--out`.

```sh
node <skill dir>/scripts/session-cost.mjs            # newest transcript under ~/.claude/projects/
node <skill dir>/scripts/session-cost.mjs --json     # full split as JSON
node <skill dir>/scripts/session-cost.mjs --sql --project <name> --thread <id> --table <schema.table>
```

## What it reports

- **Totals and cause shares**: cache reads, cache writes, output, uncached input. Priced per model from the table at the top of the script; a model not in the table is listed as unpriced, never guessed.
- **Steps**: one per wake or prompt on the main thread, with cost, requests, the most-used tool and minutes idle before it. Requests are counted once per API request id, so parallel tool calls don't double-count.
- **Sub-agents**: one row each, from `<session>/subagents/agent-*.jsonl`, with type, model and the step that started it. Steps plus sub-agents add up to the total.
- **Cache breaks**: any request that sends or writes 100,000 or more uncached tokens (`--break-tokens`), with its cause: cold start, model switch, compaction, idle past the cache TTL (5 min, or 60 min for 1-hour writes), context rewritten, or prefix changed.
- **Idle wakes**: steps that start more than 54 minutes after the last request (`--idle-min`) and what their cache writes cost. If these are 10% or more of cost, trying early compaction before the idle gap is worth a replay.

## When a thread finishes

Run it once as the last step before you resolve, so the ledger gets the step split. `--sql` prints an upsert of numbers and categories only (no prompt, tool input or message text). Re-running after a later wake updates the same rows.

The cloud container's transcript only covers the session's own history; check the total against the session's usage figure (for example `get_session` `usage.cost_usd`) and say the gap if it is more than 10%.

## Test

```sh
node --test skills/session-cost/test/session-cost.test.mjs
```
