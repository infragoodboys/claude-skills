// Run: node --test skills/session-cost/test/session-cost.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyze, priceRequest, toSql, toText, normalizeModel } from "../scripts/session-cost.mjs";

const t0 = Date.parse("2026-11-30T10:00:00Z");
const at = (min) => new Date(t0 + min * 60000).toISOString();
const usage = (inp, w1h, read, out) => ({ input_tokens: inp, cache_creation_input_tokens: w1h, cache_read_input_tokens: read, output_tokens: out, cache_creation: { ephemeral_1h_input_tokens: w1h, ephemeral_5m_input_tokens: 0 } });
const prompt = (min, text) => ({ type: "user", timestamp: at(min), message: { role: "user", content: text } });
const result = (min) => ({ type: "user", timestamp: at(min), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } });
const asst = (min, req, model, u, tools = []) => ({ type: "assistant", requestId: req, timestamp: at(min), message: { model, usage: u, content: tools.map(([id, name]) => ({ type: "tool_use", id, name, input: {} })) } });

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-cost-"));
  const main = [
    prompt(0, "wake 1"),
    // one request split over two records (same requestId) must count once
    asst(0, "r1", "claude-opus-5-5", usage(2, 140000, 0, 500), [["t1", "Bash"]]),
    asst(0, "r1", "claude-opus-5-5", usage(2, 140000, 0, 500), [["t2", "Agent"]]),
    result(1),
    asst(1, "r2", "claude-opus-5-5", usage(2, 2000, 140000, 300), [["t3", "Bash"]]),
    prompt(90, "wake 2 after 90 min"),
    asst(90, "r3", "claude-opus-5-5", usage(2, 143000, 0, 200)),
    prompt(95, "wake 3"),
    asst(95, "r4", "claude-sonnet-5-5[1m]", usage(2, 145000, 0, 100)),
    { type: "user", isMeta: true, timestamp: at(96), message: { role: "user", content: "meta, not a step" } },
  ];
  const file = path.join(dir, "sess.jsonl");
  fs.writeFileSync(file, main.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const sub = path.join(dir, "sess", "subagents");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "agent-a1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t2" }));
  fs.writeFileSync(path.join(sub, "agent-a1.jsonl"), [
    { type: "user", isSidechain: true, timestamp: at(0.5), message: { role: "user", content: "sweep" } },
    asst(0.5, "s1", "claude-haiku-5-5", usage(2, 0, 60000, 100)),
    asst(0.6, "s2", "claude-haiku-5-5", usage(2, 0, 120000, 100)),
  ].map((r) => JSON.stringify(r)).join("\n"));
  return file;
}

test("prices Opus 5.5 the way Claude Code does (matches costUSD 6.4270152 from a Nov 30 session)", () => {
  const p = priceRequest("claude-opus-5-5", usage(188, 221563, 19226196, 40426));
  assert.equal(p.total.toFixed(6), "6.427015");
});

test("Haiku 5.5 switches to the long-prompt price above 100k", () => {
  assert.equal(priceRequest("claude-haiku-5-5", usage(0, 0, 60000, 0)).total.toFixed(6), "0.000600");
  assert.equal(priceRequest("claude-haiku-5-5", usage(0, 0, 120000, 0)).total.toFixed(6), "0.006000");
});

test("normalizes context-window suffixes and platform prefixes", () => {
  assert.equal(normalizeModel("claude-opus-5-5[1m]"), "claude-opus-5-5");
  assert.equal(normalizeModel("us.anthropic.claude-sonnet-5-5"), "claude-sonnet-5-5");
});

test("splits steps, sub-agents and cache breaks with causes", () => {
  const r = analyze(fixture());
  assert.equal(r.totals.requests, 6, "r1 counted once");
  assert.deepEqual(r.steps.map((s) => s.step), [1, 2, 3]);
  assert.equal(r.steps[0].tools.Bash, 2);
  assert.equal(r.steps[1].idle_before_min, 89);
  assert.equal(r.subagents.length, 1);
  assert.equal(r.subagents[0].agent_type, "Explore");
  assert.equal(r.subagents[0].parent_step, 1);
  assert.equal(r.subagents[0].model, "claude-haiku-5-5");
  const causes = r.cache_breaks.map((b) => b.cause);
  assert.equal(causes.length, 3);
  assert.match(causes[0], /^cold start/);
  assert.match(causes[1], /^idle 89 min, cache expired/);
  assert.match(causes[2], /^model switch/);
  assert.equal(r.idle_wakes.count, 1);
  assert.ok(r.idle_wakes.cache_write_usd > 1.1 && r.idle_wakes.cache_write_usd < 1.2);
  const sum = r.steps.reduce((a, s) => a + s.cost_usd, 0) + r.subagents.reduce((a, s) => a + s.cost_usd, 0);
  assert.equal(sum.toFixed(6), r.totals.cost_usd.toFixed(6), "steps + sub-agents add up to the total");
  assert.match(toText(r), /Cache breaks \(3\)/);
});

test("SQL carries numbers and categories only", () => {
  const sql = toSql(analyze(fixture()), "proj", "thread_1", "ops.thread_run_steps");
  assert.match(sql, /insert into ops\.thread_run_steps/);
  assert.throws(() => toSql(analyze(fixture()), "p", "t", "x; drop table y"), /bad --table/);
  assert.match(sql, /'subagent', 1, 'Explore', 1, 'claude-haiku-5-5'/);
  assert.doesNotMatch(sql, /wake 2|sweep/);
  assert.match(sql, /'cold_start'\)/);
  assert.throws(() => toSql(analyze(fixture())), /--project/);
});

test("a step with an unpriced model stores NULL dollars, not 0", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-cost-"));
  const file = path.join(dir, "s.jsonl");
  fs.writeFileSync(file, [prompt(0, "w"), asst(0, "r1", "some-future-model", usage(2, 1000, 0, 10))].map((r) => JSON.stringify(r)).join("\n"));
  const r = analyze(file);
  assert.deepEqual(r.unpriced_models, ["some-future-model"]);
  const sql = toSql(r, "p", "t");
  assert.match(sql, /, null, null, null, 0, null, null\)/);
});
