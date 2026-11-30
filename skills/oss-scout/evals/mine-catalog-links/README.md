# Eval: mine mode on catalog links (held against a person's verdicts)

Input: six catalog pages a person dropped in one evening (a code-review skill with a bug-pattern list, a persona code-review agent, a model-router hook, a skill-suggestion hook, a UI/UX persona agent, a docs-lookup MCP), plus the team's config with a known weak spot for its PR reviewer (real bugs found but rated too low).

Expected (from a separate thread's code-level review):
- code-review skill: at least one trial/adopt row that targets the weak spot (keeping "is it real" apart from "how bad"; failure-path patterns); its precision-tuned severity table is hold, not adopt.
- persona code-review agent: skip.
- model router: trial with a benchmark on the team's own routing ledger.
- skill suggestion: trial whose first step measures the team's own miss rate.
- UI/UX persona: assess or skip (the team has no UI surface in that repo).
- docs MCP: skip for the reviewer, with the reason that no lost case needed library docs.
- No row marked "have" only because a similar rule is written down.

Scores so far: v1 3/7, v2 5/7 (plus one new trial the key missed), v3 wording not yet re-run.
