#!/usr/bin/env node
// session-cost: split one Claude Code session's cost by step (each wake or prompt),
// by sub-agent, and list cache breaks. Reads the local transcript files only:
// no network, no exec, no writes unless --out is given. Node 18+, no dependencies.
//
//   node session-cost.mjs [transcript.jsonl] [--json|--text|--sql] [--project p --thread t] [--table schema.name]
//                         [--break-tokens 100000] [--idle-min 54] [--out file]
//
// With no transcript path it picks the newest *.jsonl under ~/.claude/projects/.
// Sub-agent transcripts are read from <session>/subagents/agent-*.jsonl next to it.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// $ per million tokens. w5 = 5-minute cache write (1.25x input), w1h = 1-hour cache write (2x input).
// Opus 5.5 checked to the cent against Claude Code's own costUSD on 2026-11-30.
// `long` applies when one request's whole prompt (input + cache read + cache write) is over `longAbove`.
const PRICES = {
  "claude-fable-5-2": { in: 8, out: 40, read: 0.2 },
  "claude-fable-5-1": { in: 10, out: 50, read: 1.0 },
  "claude-fable-5": { in: 10, out: 50, read: 1.0 },
  "claude-opus-5-5": { in: 4, out: 20, read: 0.2 },
  "claude-opus-5": { in: 5, out: 25, read: 0.5 },
  "claude-opus-4-8": { in: 5, out: 25, read: 0.5 },
  "claude-opus-4-7": { in: 5, out: 25, read: 0.5 },
  "claude-opus-4-6": { in: 5, out: 25, read: 0.5 },
  "claude-sonnet-5-5": { in: 2, out: 10, read: 0.1 },
  "claude-sonnet-5": { in: 2, out: 10, read: 0.2 },
  "claude-sonnet-4-6": { in: 3, out: 15, read: 0.3 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, read: 0.01, longAbove: 100000, long: { in: 0.5, out: 2.5, read: 0.05 } },
  "claude-haiku-4-5": { in: 1, out: 5, read: 0.1 },
};

export function normalizeModel(m) {
  if (!m) return "unknown";
  return String(m).replace(/\[.*\]$/, "").replace(/^(us\.|eu\.)?anthropic\./, "").replace(/-\d{8}$/, "");
}

export function priceRequest(model, u) {
  const p0 = PRICES[normalizeModel(model)];
  if (!p0) return null;
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const cw = u.cache_creation_input_tokens ?? 0;
  const w5 = u.cache_creation ? (u.cache_creation.ephemeral_5m_input_tokens ?? 0) : cw;
  const inp = u.input_tokens ?? 0, read = u.cache_read_input_tokens ?? 0, out = u.output_tokens ?? 0;
  const p = p0.longAbove && inp + read + cw > p0.longAbove ? { ...p0, ...p0.long } : p0;
  const parts = {
    input: (inp * p.in) / 1e6,
    cache_write: (w5 * p.in * 1.25 + w1h * p.in * 2) / 1e6,
    cache_read: (read * p.read) / 1e6,
    output: (out * p.out) / 1e6,
  };
  return { ...parts, total: parts.input + parts.cache_write + parts.cache_read + parts.output };
}

function readJsonl(file) {
  const rows = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* skip a torn last line */ }
  }
  return rows;
}

function isPrompt(rec) {
  if (rec.type !== "user" || rec.isMeta || rec.isSidechain) return false;
  const c = rec.message?.content;
  if (typeof c === "string") return true;
  return Array.isArray(c) && c.length > 0 && !c.every((b) => b.type === "tool_result");
}

// One entry per API request: assistant records repeat the same usage on every content block.
function requestsOf(rows, chain) {
  const seen = new Map();
  const out = [];
  let step = 0;
  let compactPending = false;
  for (const r of rows) {
    if (chain === "main" && isPrompt(r)) step++;
    if (r.type === "system" && /compact/.test(r.subtype ?? "")) compactPending = true;
    if (r.type !== "assistant" || !r.message?.usage) continue;
    const key = r.requestId ?? r.message.id ?? r.uuid;
    const tools = (r.message.content ?? []).filter((b) => b.type === "tool_use");
    if (seen.has(key)) {
      const q = seen.get(key);
      q.tools.push(...tools);
      continue;
    }
    const q = {
      key, chain, step: Math.max(step, 1), at: Date.parse(r.timestamp), model: normalizeModel(r.message.model),
      usage: r.message.usage, tools: [...tools], afterCompact: compactPending,
    };
    compactPending = false;
    seen.set(key, q);
    out.push(q);
  }
  return out;
}

const z = () => ({ requests: 0, unpriced_requests: 0, input_tokens: 0, cache_write_tokens: 0, cache_read_tokens: 0, output_tokens: 0, cost_usd: 0, cost_parts: { input: 0, cache_write: 0, cache_read: 0, output: 0 } });
function add(acc, q) {
  const u = q.usage;
  acc.requests++;
  acc.input_tokens += u.input_tokens ?? 0;
  acc.cache_write_tokens += u.cache_creation_input_tokens ?? 0;
  acc.cache_read_tokens += u.cache_read_input_tokens ?? 0;
  acc.output_tokens += u.output_tokens ?? 0;
  if (!q.price) acc.unpriced_requests++;
  if (q.price) {
    acc.cost_usd += q.price.total;
    for (const k of Object.keys(acc.cost_parts)) acc.cost_parts[k] += q.price[k];
  }
}

export function analyze(mainFile, opts = {}) {
  const breakTokens = opts.breakTokens ?? 100000;
  const idleMin = opts.idleMin ?? 54;
  const mainRows = readJsonl(mainFile);
  const reqs = requestsOf(mainRows, "main");

  // Sub-agents: <session>/subagents/agent-<id>.jsonl (+ .meta.json), or sidechain rows in the main file.
  const agents = [];
  const toolStep = new Map();
  for (const q of reqs) for (const t of q.tools) toolStep.set(t.id, q.step);
  const subDir = path.join(path.dirname(mainFile), path.basename(mainFile, ".jsonl"), "subagents");
  if (fs.existsSync(subDir)) {
    for (const f of fs.readdirSync(subDir).filter((f) => /^agent-.*\.jsonl$/.test(f)).sort()) {
      const id = f.replace(/^agent-|\.jsonl$/g, "");
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync(path.join(subDir, `agent-${id}.meta.json`), "utf8")); } catch {}
      const rows = readJsonl(path.join(subDir, f));
      const ar = requestsOf(rows, id);
      agents.push({ id, type: meta.agentType ?? "unknown", parentStep: toolStep.get(meta.toolUseId) ?? null, reqs: ar, firstAt: ar[0]?.at ?? 0 });
    }
  }
  agents.sort((a, b) => a.firstAt - b.firstAt);

  const all = [...reqs, ...agents.flatMap((a) => a.reqs)];
  const unpriced = new Set();
  for (const q of all) {
    q.price = priceRequest(q.model, q.usage);
    if (!q.price) unpriced.add(q.model);
  }

  // Cache breaks: a request that writes or sends uncached at least breakTokens.
  const breaks = [];
  const chains = [{ name: "main", reqs }, ...agents.map((a) => ({ name: a.id, reqs: a.reqs }))];
  for (const c of chains) {
    let prev = null;
    for (const q of c.reqs) {
      const u = q.usage;
      const uncached = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      const ctx = uncached + (u.cache_read_input_tokens ?? 0);
      if (uncached >= breakTokens) {
        const gapMin = prev ? (q.at - prev.at) / 60000 : null;
        const ttlMin = prev && (prev.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0 ? 60 : 5;
        let cause, code;
        if (!prev) { code = "cold_start"; cause = c.name === "main" ? "cold start (session start or resume)" : "cold start (sub-agent's first request)"; }
        else if (q.model !== prev.model) { code = "model_switch"; cause = `model switch (${prev.model} to ${q.model})`; }
        else if (q.afterCompact) { code = "compaction"; cause = "compaction"; }
        else if (gapMin >= ttlMin) { code = "idle_expired"; cause = `idle ${Math.round(gapMin)} min, cache expired (${ttlMin} min TTL)`; }
        else if (prev.ctx > ctx * 1.2) { code = "context_rewritten"; cause = "context rewritten (compaction or rewind)"; }
        else { code = "prefix_changed"; cause = "prefix changed (system prompt, tools or earlier history edited)"; }
        breaks.push({ chain: c.name, step: q.step, at: new Date(q.at).toISOString(), uncached_tokens: uncached, cost_usd: q.price ? q.price.cache_write + q.price.input : null, cause, code });
      }
      q.ctx = ctx;
      prev = q;
    }
  }

  // Steps: one per wake or prompt on the main chain.
  const steps = new Map();
  let prevAt = null;
  for (const q of reqs) {
    if (!steps.has(q.step)) {
      steps.set(q.step, { step: q.step, kind: "turn", started_at: new Date(q.at).toISOString(), idle_before_min: prevAt == null ? null : Math.round((q.at - prevAt) / 60000), model: q.model, ...z(), tools: {}, cache_breaks: 0, cache_break_usd: 0, cache_break_causes: [] });
    }
    const s = steps.get(q.step);
    add(s, q);
    for (const t of q.tools) s.tools[t.name] = (s.tools[t.name] ?? 0) + 1;
    prevAt = q.at;
  }
  for (const b of breaks.filter((b) => b.chain === "main")) {
    const s = steps.get(b.step);
    s.cache_breaks++;
    s.cache_break_usd += b.cost_usd ?? 0;
    if (!s.cache_break_causes.includes(b.code)) s.cache_break_causes.push(b.code);
  }
  const stepList = [...steps.values()].map((s) => {
    const top = Object.entries(s.tools).sort((a, b) => b[1] - a[1])[0];
    return { ...s, top_tool: top ? top[0] : null };
  });

  const subagents = agents.map((a, i) => {
    const s = { n: i + 1, agent_id: a.id, agent_type: a.type, parent_step: a.parentStep, model: a.reqs[0]?.model ?? "unknown", ...z(), cache_breaks: 0, cache_break_usd: 0, cache_break_causes: [] };
    for (const q of a.reqs) add(s, q);
    for (const b of breaks.filter((b) => b.chain === a.id)) {
      s.cache_breaks++;
      s.cache_break_usd += b.cost_usd ?? 0;
      if (!s.cache_break_causes.includes(b.code)) s.cache_break_causes.push(b.code);
    }
    return s;
  });

  const totals = z();
  for (const q of all) add(totals, q);
  const byModel = {};
  for (const q of all) add((byModel[q.model] ??= z()), q);

  // Wakes after a long idle: the first request of a step that starts more than idleMin after the last one.
  const idle = stepList.filter((s) => s.idle_before_min != null && s.idle_before_min > idleMin);
  const idleWriteUsd = idle.reduce((acc, s) => {
    const first = reqs.find((q) => q.step === s.step);
    return acc + (first?.price?.cache_write ?? 0);
  }, 0);

  return {
    session: path.basename(mainFile, ".jsonl"),
    totals: { ...totals, by_model: byModel, main_usd: stepList.reduce((a, s) => a + s.cost_usd, 0), subagents_usd: subagents.reduce((a, s) => a + s.cost_usd, 0) },
    steps: stepList,
    subagents,
    cache_breaks: breaks,
    idle_wakes: { threshold_min: idleMin, count: idle.length, cache_write_usd: idleWriteUsd, share_of_total: totals.cost_usd ? idleWriteUsd / totals.cost_usd : 0 },
    unpriced_models: [...unpriced],
  };
}

const usd = (x) => `$${x.toFixed(2)}`;
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "0%");

export function toText(r) {
  const t = r.totals;
  const L = [];
  L.push(`Session ${r.session}: ${usd(t.cost_usd)} over ${t.requests} requests (${r.steps.length} steps, ${r.subagents.length} sub-agents).`);
  L.push(`By cause: cache reads ${pct(t.cost_parts.cache_read, t.cost_usd)}, cache writes ${pct(t.cost_parts.cache_write, t.cost_usd)}, output ${pct(t.cost_parts.output, t.cost_usd)}, uncached input ${pct(t.cost_parts.input, t.cost_usd)}.`);
  L.push(`Main thread ${usd(t.main_usd)}, sub-agents ${usd(t.subagents_usd)}.`);
  const top = [...r.steps].sort((a, b) => b.cost_usd - a.cost_usd).slice(0, 5);
  L.push("Costliest steps:");
  for (const s of top) L.push(`  step ${s.step} (${s.started_at.slice(0, 16)}Z${s.idle_before_min != null ? `, after ${s.idle_before_min} min idle` : ""}): ${usd(s.cost_usd)}, ${s.requests} requests, top tool ${s.top_tool ?? "none"}, cache reads ${pct(s.cost_parts.cache_read, s.cost_usd)}`);
  for (const a of r.subagents) L.push(`  sub-agent ${a.n} ${a.agent_type} on ${a.model} (from step ${a.parent_step ?? "?"}): ${usd(a.cost_usd)}, ${a.requests} requests`);
  L.push(`Cache breaks (${r.cache_breaks.length}):`);
  for (const b of r.cache_breaks) L.push(`  ${b.at.slice(0, 16)}Z step ${b.step} ${b.chain === "main" ? "main" : "sub-agent " + b.chain}: ${b.uncached_tokens.toLocaleString("en-US")} uncached, ${b.cost_usd == null ? "unpriced" : usd(b.cost_usd)}, ${b.cause}`);
  L.push(`Wakes after more than ${r.idle_wakes.threshold_min} min idle: ${r.idle_wakes.count}, cache writes ${usd(r.idle_wakes.cache_write_usd)} (${pct(r.idle_wakes.cache_write_usd, t.cost_usd)} of cost).`);
  if (r.unpriced_models.length) L.push(`Unpriced models (cost left out): ${r.unpriced_models.join(", ")}.`);
  return L.join("\n");
}

const q = (s) => (s == null ? "null" : `'${String(s).replace(/'/g, "''")}'`);
// Numbers and categories only: no prompt, tool input or message text leaves the transcript.
export function toSql(r, project, thread, table = "thread_run_steps") {
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/.test(table)) throw new Error("bad --table name");
  if (!project || !thread) throw new Error("--sql needs --project and --thread");
  const rows = [
    ...r.steps.map((s) => ["turn", s.step, null, null, s.model, s.top_tool, s.idle_before_min, s]),
    ...r.subagents.map((a) => ["subagent", a.n, a.agent_type, a.parent_step, a.model, null, null, a]),
  ].map(([kind, n, type, parent, model, tool, idle, s]) => {
    // A step with any unpriced request stores its dollar columns as NULL: unknown, not free.
    const money = (x) => (s.unpriced_requests ? "null" : x.toFixed(4));
    const causes = s.cache_break_causes.length ? q(s.cache_break_causes.join(",")) : "null";
    return `(${q(project)}, ${q(thread)}, ${q(kind)}, ${n}, ${q(type)}, ${parent ?? "null"}, ${q(model)}, ${q(tool)}, ${idle ?? "null"}, ${s.requests}, ${s.input_tokens}, ${s.cache_write_tokens}, ${s.cache_read_tokens}, ${s.output_tokens}, ${money(s.cost_usd)}, ${money(s.cost_parts.cache_write)}, ${money(s.cost_parts.cache_read)}, ${s.cache_breaks}, ${money(s.cache_break_usd)}, ${causes})`;
  });
  if (!rows.length) return "-- no priced requests";
  return `insert into ${table}
  (project, thread_ref, step_kind, step_no, agent_type, parent_step, model, top_tool, idle_before_min,
   requests, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost_usd, cache_write_usd,
   cache_read_usd, cache_breaks, cache_break_usd, cache_break_causes)
values
  ${rows.join(",\n  ")}
on conflict (project, thread_ref, kind, step_kind, step_no) do update set
  agent_type = excluded.agent_type, parent_step = excluded.parent_step, model = excluded.model,
  top_tool = excluded.top_tool, idle_before_min = excluded.idle_before_min, requests = excluded.requests,
  input_tokens = excluded.input_tokens, cache_write_tokens = excluded.cache_write_tokens,
  cache_read_tokens = excluded.cache_read_tokens, output_tokens = excluded.output_tokens,
  cost_usd = excluded.cost_usd, cache_write_usd = excluded.cache_write_usd, cache_read_usd = excluded.cache_read_usd,
  cache_breaks = excluded.cache_breaks, cache_break_usd = excluded.cache_break_usd,
  cache_break_causes = excluded.cache_break_causes;`;
}

function newestTranscript() {
  const root = path.join(os.homedir(), ".claude", "projects");
  let best = null;
  if (!fs.existsSync(root)) return null;
  for (const d of fs.readdirSync(root)) {
    const dir = path.join(root, d);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"))) {
      const p = path.join(dir, f), m = fs.statSync(p).mtimeMs;
      if (!best || m > best.m) best = { p, m };
    }
  }
  return best?.p ?? null;
}

function main(argv) {
  const args = { mode: "text" };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json" || a === "--text" || a === "--sql") args.mode = a.slice(2);
    else if (a === "--project") args.project = argv[++i];
    else if (a === "--thread") args.thread = argv[++i];
    else if (a === "--break-tokens") args.breakTokens = Number(argv[++i]);
    else if (a === "--idle-min") args.idleMin = Number(argv[++i]);
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--table") args.table = argv[++i];
    else pos.push(a);
  }
  const file = pos[0] ?? newestTranscript();
  if (!file) { console.error("No transcript found under ~/.claude/projects/. Pass a path."); process.exit(2); }
  const r = analyze(file, args);
  const out = args.mode === "json" ? JSON.stringify(r, null, 2) : args.mode === "sql" ? toSql(r, args.project, args.thread, args.table) : toText(r);
  if (args.out) fs.writeFileSync(args.out, out + "\n");
  else console.log(out);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("session-cost.mjs")) main(process.argv.slice(2));
