#!/usr/bin/env python3
"""No-model screen and reviewed log for oss-scout's mine mode.

Nothing here calls a model, installs or runs fetched code. It only reads git
trees, file text and a JSON log, so a run costs nothing until a model judges
the survivors.

  mine.py links   --config C --log L URL...      new links (not in the log), keyed
  mine.py catalog --config C --log L --repo DIR [--path P] [--depth N] [--max N]
                                                 new or changed catalog items that pass the screen
  mine.py record  --log L --key K --verdict V --workflow W [--sha S] [--ticket T]
                  [--writeup PATH] [--title T] [--source S] [--note N]
                                                 append one reviewed row (write it LAST)
  mine.py queue   --log L [--max N]              screened-in items waiting for a deep read, best first
  mine.py stats   --log L                        rows per verdict and workflow

Config (JSON):
  {"workflows": {"pr-review": ["review", "reviewer", "lint"], ...},
   "noise": ["tutorial", "course", "awesome", "game"],
   "min_hits": 1,
   "catalogs": {"aitmpl.com": {"repo": "davila7/claude-code-templates",
                               "path": "cli-tool/components",
                               "url": "/component/{rest}"}}}

Key: "<owner>/<repo>:<path>" for catalog items and GitHub links, else the
canonical URL. A catalog item is re-screened only when its git tree or blob
sha changes, so nothing is reviewed twice.
"""
import argparse, json, re, subprocess, sys, time
from pathlib import Path
from urllib.parse import urlsplit

VERDICTS = {"adopt", "trial", "assess", "hold", "skip", "have", "dup", "queued"}


def load_log(path):
    seen = {}
    p = Path(path)
    if not p.exists():
        return seen
    for line in p.read_text().splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        seen[row.get("key")] = row
    return seen


def canon(url, catalogs):
    """Return (key, kind). kind is catalog, github or url."""
    u = urlsplit(url.strip())
    host = (u.netloc or "").lower().removeprefix("www.")
    path = re.sub(r"/+$", "", u.path)
    for site, cat in catalogs.items():
        if host == site:
            prefix = cat.get("url", "/component/{rest}").split("{rest}")[0].rstrip("/")
            if path.startswith(prefix + "/"):
                rest = path[len(prefix) + 1:]
                return f"{cat['repo']}:{cat['path']}/{rest}", "catalog"
    if host == "github.com":
        parts = [x for x in path.split("/") if x]
        if len(parts) >= 2:
            owner, repo = parts[0], parts[1].removesuffix(".git")
            sub = ""
            if len(parts) > 4 and parts[2] in ("tree", "blob"):
                sub = "/".join(parts[4:])
            return f"{owner}/{repo}:{sub}".rstrip(":") if sub else f"{owner}/{repo}", "github"
    return f"https://{host}{path}", "url"


def hits(text, config):
    text = text.lower().replace("_", "-")
    out = {}
    for wf, terms in config.get("workflows", {}).items():
        found = sorted({t for t in terms if re.search(r"(?<![a-z])" + re.escape(t.lower()), text)})
        if found:
            out[wf] = found
    noise = sorted({t for t in config.get("noise", []) if re.search(r"(?<![a-z])" + re.escape(t.lower()), text)})
    return out, noise


def git(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, check=True).stdout


def describe(repo, rel):
    """First description we can find without running anything: front matter,
    a JSON description, or the first prose line of a README. Reads blobs, so
    call it only for items that passed the name screen."""
    cands = [rel] if rel.endswith((".md", ".json")) else [f"{rel}/SKILL.md", f"{rel}/README.md", f"{rel}/.claude-plugin/plugin.json"]
    for c in cands:
        try:
            text = git(repo, "show", f"HEAD:{c}")
        except subprocess.CalledProcessError:
            continue
        if c.endswith(".json"):
            try:
                d = json.loads(text)
                vals = [d.get("description")] + [v.get("description") for v in (d.get("mcpServers") or {}).values() if isinstance(v, dict)]
                vals = [v for v in vals if v]
                if vals:
                    return vals[0][:400]
            except (json.JSONDecodeError, AttributeError):
                pass
            continue
        m = re.search(r"^description:\s*(.+)$", text, re.M)
        if m:
            return m.group(1).strip().strip("\"'")[:400]
        for line in text.splitlines():
            s = line.strip()
            if s and not s.startswith(("#", "---", "!", "<", "[", "|")):
                return s[:400]
    return ""


def cmd_links(a, config):
    seen = load_log(a.log)
    for url in a.urls:
        key, kind = canon(url, config.get("catalogs", {}))
        row = seen.get(key)
        print(json.dumps({"url": url, "key": key, "kind": kind,
                          "status": "reviewed" if row else "new",
                          "verdict": row.get("verdict") if row else None,
                          "writeup": row.get("writeup") if row else None}))


def cmd_catalog(a, config):
    seen = load_log(a.log)
    repo, root, depth = a.repo, a.path.rstrip("/"), a.depth
    remote = git(repo, "config", "--get", "remote.origin.url").strip()
    slug = re.sub(r"(\.git)?$", "", remote.split("github.com/")[-1])
    # git ls-tree -r -t gives trees and blobs with shas; an item is the first
    # `depth` path parts under root (type/category/name).
    lines = git(repo, "ls-tree", "-r", "-t", "HEAD", root + "/").splitlines()
    items = {}
    for line in lines:
        meta, rel = line.split("\t", 1)
        _, typ, sha = meta.split()
        parts = rel[len(root) + 1:].split("/")
        if len(parts) == depth:
            name = re.sub(r"\.(md|json)$", "", parts[-1]) if typ == "blob" else parts[-1]
            items["/".join(parts[:-1] + [name])] = (rel, sha)
    total, new, changed, passed, noisy = len(items), 0, 0, [], 0
    for item, (rel, sha) in sorted(items.items()):
        key = f"{slug}:{root}/{item}"
        prior = seen.get(key)
        if prior and prior.get("sha") == sha:
            continue
        if prior and prior.get("verdict") in ("skip", "dup", "have") and not a.recheck_skipped:
            continue  # an edit to something we already turned down is not news
        if prior:
            changed += 1
        else:
            new += 1
        wf, noise = hits(item, config)
        if noise and not a.keep_noise:
            noisy += 1
            continue
        if sum(len(v) for v in wf.values()) < config.get("min_hits", 1):
            # Name screen failed. Still record the description pass only for
            # names that hit nothing, when asked (costs blob reads).
            if not a.read_all:
                continue
        desc = describe(repo, rel)
        wf2, noise2 = hits(item + " " + desc, config)
        if noise2 and not a.keep_noise:
            noisy += 1
            continue
        if sum(len(v) for v in wf2.values()) < config.get("min_hits", 1):
            continue
        score = sum(len(v) for v in wf2.values())
        passed.append({"key": key, "sha": sha, "path": rel, "score": score,
                       "workflows": wf2, "description": desc,
                       "status": "changed" if prior else "new",
                       "prior_verdict": prior.get("verdict") if prior else None})
    passed.sort(key=lambda r: -r["score"])
    summary = {"summary": True, "catalog": slug, "items": total, "new": new, "changed": changed,
               "noise_dropped": noisy, "passed": len(passed), "shown": min(len(passed), a.max),
               "complete": len(passed) <= a.max}
    if a.out:
        with open(a.out, "w") as f:
            for row in passed:
                f.write(json.dumps(row) + "\n")
    for row in passed[: a.max]:
        print(json.dumps(row))
    print(json.dumps(summary))


def cmd_record(a, _config):
    if a.verdict not in VERDICTS:
        sys.exit(f"verdict must be one of {sorted(VERDICTS)}")
    row = {"v": 1, "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "key": a.key,
           "sha": a.sha, "verdict": a.verdict, "workflow": a.workflow, "ticket": a.ticket,
           "writeup": a.writeup, "title": a.title, "source": a.source, "note": a.note,
           "score": a.score}
    with open(a.log, "a") as f:
        f.write(json.dumps({k: v for k, v in row.items() if v is not None}) + "\n")
    print(json.dumps(row))


def cmd_queue(a, _config):
    """Items that passed the description screen but are not deep-read yet,
    best score first. Their log row has verdict "queued" and a score."""
    rows = [r for r in load_log(a.log).values() if r.get("verdict") == "queued"]
    rows.sort(key=lambda r: (-(r.get("score") or 0), r.get("ts", "")))
    for r in rows[: a.max]:
        print(json.dumps(r))
    print(json.dumps({"summary": True, "queued": len(rows), "shown": min(len(rows), a.max)}))


def cmd_stats(a, _config):
    seen = load_log(a.log)
    by = {}
    for row in seen.values():
        k = (row.get("verdict"), row.get("workflow"))
        by[k] = by.get(k, 0) + 1
    for (v, w), n in sorted(by.items(), key=lambda x: -x[1]):
        print(f"{n:4d}  {v:7s} {w}")
    print(f"{len(seen):4d}  total keys")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("links", "catalog", "record", "stats"):
        s = sub.add_parser(name)
        s.add_argument("--log", required=True)
        if name in ("links", "catalog"):
            s.add_argument("--config", required=True)
    sub.choices["links"].add_argument("urls", nargs="+")
    c = sub.choices["catalog"]
    c.add_argument("--repo", required=True, help="local clone (blob-less is fine)")
    c.add_argument("--path", default="", help="folder that holds the items")
    c.add_argument("--depth", type=int, default=3, help="path parts per item under --path")
    c.add_argument("--max", type=int, default=25)
    c.add_argument("--read-all", action="store_true", help="also read descriptions of names that hit nothing")
    c.add_argument("--keep-noise", action="store_true")
    c.add_argument("--recheck-skipped", action="store_true", help="re-surface changed items we skipped before")
    c.add_argument("--out", help="also write every passing row (not just --max) to this JSONL file")
    r = sub.choices["record"]
    for f in ("key", "verdict", "workflow"):
        r.add_argument("--" + f, required=True)
    for f in ("sha", "ticket", "writeup", "title", "source", "note"):
        r.add_argument("--" + f)
    r.add_argument("--score", type=int, help="description-screen score, for queued rows")
    q = sub.add_parser("queue")
    q.add_argument("--log", required=True)
    q.add_argument("--max", type=int, default=10)
    a = p.parse_args()
    config = json.loads(Path(a.config).read_text()) if getattr(a, "config", None) else {}
    {"links": cmd_links, "catalog": cmd_catalog, "record": cmd_record, "queue": cmd_queue, "stats": cmd_stats}[a.cmd](a, config)


if __name__ == "__main__":
    main()
