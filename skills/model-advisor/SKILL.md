---
name: model-advisor
description: "Use when someone asks which AI model to use for a workflow, wants the model routing table refreshed, or asks what the best current sources for AI model comparisons are. Triggers: which model should we use for X, is there a better or cheaper model for X, refresh the model matrix, monthly model check, weekly model screen, race a cheaper model for one step, compare models for this agent, what should the router's cheap and strong tiers be. Researches primary sources (leaderboards, benchmarks, Vercel AI Gateway prices), then writes a per-workflow model table (markdown + JSON the router reads) with a recommended model, a cheaper fallback and an open-weight option. Proposes changes; never edits routing config or deploys."
---

# Model Advisor

Pick the right model for each step of each workflow from evidence fetched today, not from memory.
The output is a table the GBG Ops v2 router reads to choose its cheap and strong tiers.

## Inputs

- The list of workflows. Use the existing `model-matrix.json` if one exists. Otherwise build it from the agent platform docs (`agent-platform/*.md` in project files) and ask the requester to confirm.
- The previous matrix, if any. A refresh compares against it.

## Sources

`references/sources.md` ranks the comparison sources. Each monthly run checks the **primary** sources listed there. Rules:

- Every price, gateway slug, context window and benchmark score must cite a URL fetched in this run. If it can't be verified, write `unverified`. Never fill a gap from memory.
- Use the Vercel AI Gateway model list (`GET https://ai-gateway.vercel.sh/v1/models`, no auth, plus `/v1/models/{creator}/{model}/endpoints` for price tiers and latency) for slugs and prices, because that is how GBG Ops calls models.
- Gateway slugs put a dot in the version (`anthropic/claude-sonnet-5.5`), unlike Anthropic's own API IDs (`claude-sonnet-5-5`). Always copy the slug from the gateway list.
- Our own eval (the labelled GBG Ops messages plus one test task per workflow) makes the final call on any change. Public boards only narrow the shortlist.
- Judge on independent evals over vendor claims. Vendor-run leaderboards are secondary.
- Don't favor any vendor. Weigh quality for the job, then cost, then latency.

## Steps

1. Load the workflow list and the previous matrix.
2. Fetch each primary source. Note the date each one was last updated.
3. **Split each workflow into its steps.** A multi-agent workflow (specialists then a main reviewer, a reader then a judge, a router then a worker) is several model choices, not one. Each step gets its own row, its own deciding eval and its own pick. Find each step's share of the workflow's spend from the gateway's per-key or per-tag usage, or from the run logs. A step that makes most of the cost is where a cheaper model pays most. A step that makes little of the cost can often take a larger model for the same total price.
4. For each step, decide what matters most: tool-calling accuracy for routing and writes, coding benchmarks for code review, long-context recall for summaries, price and latency for high-volume triage, judgment and calibration for a step that merges or rates other steps' output.
5. **Price by cost per task, not list price.** Reasoning models can use many times more output tokens than their list price suggests. Use Artificial Analysis's cost per task (`intelligenceIndexCostPerTask` on the leaderboard page), or our own measured cost per task when we have one. A model that is cheaper per token but thinks 5x longer is not cheaper. A pick is a model plus an effort level: Artificial Analysis ranks each effort separately, and the same model can differ 10x in cost and a lot in score between Low and High.
   - A step that blocks, rates or merges other output also needs a low hallucination rate (`omniscience-non-hallucination`). A cheap model with a poor score there raises false findings.
6. Pick three models per step: **primary**, **fallback** (cheaper, at least 80% of the primary's quality on the deciding eval) and **open_weight** (for the self-hosting option).
7. Pick the router tiers: `cheap`, `strong`, and the model the router itself runs on.
8. **Race list.** For each step, list the top 2 or 3 candidates that are new since last month or clearly cheaper per task at a similar score on the step's deciding benchmark. Use the gateway leaderboard to spot new models that real traffic has moved to. Rank the list by expected monthly saving: step spend times (1 minus the candidate's cost ratio). Cheap races go first, and a race that can't run in the step's harness (for example a coding agent that runs only one vendor's models) is marked so.
9. On a refresh, change a row only when the evidence clearly beats the current pick (better on the deciding eval at similar cost, or similar quality at clearly lower cost). Leave the row alone on a tie.

## Weekly screen (free) and race (paid)

Run the screen every week; it spends no model money beyond the session.

1. Fetch `https://artificialanalysis.ai/leaderboards/models`. Its HTML embeds an `initialModels` JSON array; unescape `\"` to `"`, then bracket-match the array. Each row has `release.slug`, `name` (with effort), `intelligenceIndex`, `intelligenceIndexCostPerTask`, `scores{...}`, prices and speed.
2. Fetch the gateway model list and the leaderboard export. Map a row to a gateway slug when the slug's model part, with dots as dashes, equals `release.slug`. List unmapped rows from big vendors; don't guess them.
3. For each step in the matrix, compare the incumbent (model plus effort) with every mapped row on that step's cues. A candidate passes when it is at least as good on the step's main cue and its guard (hallucination for blocking steps), at no more cost per task, or clearly cheaper at a similar score.
4. Write `screen-YYYY-MM-DD.md` with passing candidates per step and anything new on the gateway. No candidates: one line, stop.
5. Race only passing candidates, cheapest first, on the step's own eval in its own harness, one step at a time, other steps held fixed. Default cap $5 a week across all races; stop at the cap and carry the rest to next week. A bigger race is a money ask for the owner.
6. A race verdict changes production only through the usual PR and the owner's go.

## Before a step moves to a new model

A model's prompting guide changes with every version, and a prompt tuned for the last one can do worse on the next. Do this for each new model, also a newer version of the one in use.

1. Read the vendor's own prompting guide for that exact version, and its migration guide when there is one. For Claude: `https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-<name>.md` and `https://platform.claude.com/docs/en/models/<name>/migration-guide.md`.
2. Compare each moving step's prompt and settings with it: default effort, thinking that can't be turned off, new stop reasons, dropped parameters, lines the guide says to remove. Add a line the guide offers only when our own eval shows the behaviour it fixes.
3. Record the guide links, the day they were read, and what changed or why nothing did, in the repo that names the model. If that repo keeps a register of model guides with a check behind it, the entry goes there. If it has none, propose one: a list a test compares with every model id in the code, so a new model can't merge with its guide unread.

## Output

Write to `agent-platform/model-advisor/` in project files:

- `model-matrix.md`: a human-readable table with a rationale and source links per row.
- `model-matrix.json`: an array of `{workflow, step, tier, primary, fallback, open_weight, rationale, sources[], checked_at}` (one row per step; `step` is `null` for a one-step workflow), plus a `router` object `{cheap, strong, router_model}`.
- `race-list-YYYY-MM.md`: the ranked race list from step 8, with each candidate's cost-per-task source and the eval that would decide it.
- `changes-YYYY-MM.md` (refresh runs only): each proposed change with before, after, evidence and the expected cost effect. If nothing changed, say so in one line.

## Limits

- Propose only. Changing what production runs goes through a PR to the gbg-agents repo that Kyle merges.
- No API key is required. Artificial Analysis's public pages and the gateway's model list and leaderboard export need no auth. If `ARTIFICIAL_ANALYSIS_API_KEY` is set, read the Artificial Analysis API instead of its pages: it is faster and less likely to break.
- Keep the matrix under about 15 workflows. Merge similar ones instead of adding rows.
