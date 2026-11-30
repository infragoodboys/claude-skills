---
name: model-advisor
description: "Use when someone asks which AI model to use for a workflow, wants the model routing table refreshed, or asks what the best current sources for AI model comparisons are. Triggers: which model should we use for X, is there a better or cheaper model for X, refresh the model matrix, monthly model check, compare models for this agent, what should the router's cheap and strong tiers be. Researches primary sources (leaderboards, benchmarks, Vercel AI Gateway prices), then writes a per-workflow model table (markdown + JSON the router reads) with a recommended model, a cheaper fallback and an open-weight option. Proposes changes; never edits routing config or deploys."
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
5. **Price by cost per task, not list price.** Reasoning models can use many times more output tokens than their list price suggests. Use Artificial Analysis's cost-to-run and tokens-per-task figures, or our own measured cost per task when we have one. A model that is cheaper per token but thinks 5x longer is not cheaper.
6. Pick three models per step: **primary**, **fallback** (cheaper, at least 80% of the primary's quality on the deciding eval) and **open_weight** (for the self-hosting option).
7. Pick the router tiers: `cheap`, `strong`, and the model the router itself runs on.
8. **Race list.** For each step, list the top 2 or 3 candidates that are new since last month or clearly cheaper per task at a similar score on the step's deciding benchmark. Use the gateway leaderboard to spot new models that real traffic has moved to. Rank the list by expected monthly saving: step spend times (1 minus the candidate's cost ratio). Cheap races go first, and a race that can't run in the step's harness (for example a coding agent that runs only one vendor's models) is marked so.
9. On a refresh, change a row only when the evidence clearly beats the current pick (better on the deciding eval at similar cost, or similar quality at clearly lower cost). Leave the row alone on a tie.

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
