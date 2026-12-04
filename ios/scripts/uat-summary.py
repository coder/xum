#!/usr/bin/env python3
"""Merges a XumUAT run (xcresult exports, per-scenario uat-*.json, screen recording analysis)
into summary.json and summary.md. Called by uat-device.sh: uat-summary.py <out> <video|""> <analyzer>"""
import glob, json, os, subprocess, sys

OUT, VIDEO, ANALYZER = sys.argv[1], sys.argv[2], sys.argv[3]


def load(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


# Scenario results and failure messages.
cases = []
def walk(node, suite=""):
    t = node.get("nodeType")
    if t == "Test Case":
        msgs = [c.get("name", "") for c in node.get("children", []) if c.get("nodeType") == "Failure Message"]
        cases.append({"suite": suite, "name": node.get("name"), "result": node.get("result"),
                      "duration": node.get("duration"), "failures": msgs})
        return
    for c in node.get("children", []):
        walk(c, node.get("name") if t == "Test Suite" else suite)
for n in (load(f"{OUT}/tests.json", {}) or {}).get("testNodes", []):
    walk(n)

# Per-scenario reports.
reports = []
manifest = load(f"{OUT}/attachments/manifest.json", []) or []
for entry in manifest:
    for a in entry.get("attachments", []):
        human = a.get("suggestedHumanReadableName", "")
        if human.startswith("uat-") and human.endswith(".json") or (human.startswith("uat-") and "json" in a.get("exportedFileName", "")):
            r = load(os.path.join(OUT, "attachments", a["exportedFileName"]))
            if r:
                reports.append(r)
if not reports:
    for p in glob.glob(f"{OUT}/attachments/*.json"):
        r = load(p)
        if isinstance(r, dict) and "test" in r and "events" in r:
            reports.append(r)

# Performance metrics.
metrics = []
for m in load(f"{OUT}/metrics.json", []) or []:
    for run in m.get("testRuns", []):
        for x in run.get("metrics", []):
            vals = x.get("measurements", [])
            if vals:
                metrics.append({"test": m.get("testIdentifier"), "metric": x.get("displayName"),
                                "unit": x.get("unitOfMeasurement"), "values": vals,
                                "mean": sum(vals) / len(vals)})

# Video analysis.
video = None
if VIDEO and os.path.exists(VIDEO) and os.path.exists(ANALYZER) and reports:
    VIDEO = VIDEO.rstrip("/")
    events = sorted((e for r in reports for e in r["events"]), key=lambda e: e["t"])
    windows = {"Workspaces": ("Workspaces slow scroll start", "Workspaces fast scroll end"),
               "Inbox": ("Inbox slow scroll start", "Inbox fast scroll end"),
               "Settings": ("Settings slow scroll start", "Settings fast scroll end"),
               "chat": ("transcript slow scroll start", "transcript fast scroll end")}
    regions = []
    for r in reports:
        times = {e["name"]: e["t"] for e in r["events"]}
        for name, f in r.get("stableRegions", {}).items():
            screen = name.split(".")[0]
            a, b = windows.get(screen, (None, None))
            if a in times and b in times:
                regions.append({"name": f"{r['test']} {name}", "start": times[a], "end": times[b],
                                "x": f["x"], "y": f["y"], "w": f["w"], "h": f["h"]})
    scr = reports[0]["screen"]
    w, h = int(scr["w"]), int(scr["h"])
    if os.path.isdir(VIDEO):
        stamps = sorted(float(n[:-4]) for n in os.listdir(VIDEO) if n.endswith(".png"))
        # Stills carry host capture times; the device clock is close enough (NTP) at about 6 fps.
        record_start, offset = (stamps[0] if stamps else 0.0), 0.0
    else:
        record_start, offset = float(open(f"{OUT}/record-start").read()), None
    inp = {"recordStart": record_start, "ptWidth": min(w, h), "ptHeight": max(w, h),
           "offset": offset, "events": events, "regions": regions}
    json.dump(inp, open(f"{OUT}/video-input.json", "w"))
    subprocess.run([ANALYZER, VIDEO, f"{OUT}/video-input.json", f"{OUT}/video.json"], check=False)
    video = load(f"{OUT}/video.json")
    if video:
        # Blank frames right before a relaunch are the test ending the app, not an app transition.
        start = inp["recordStart"] + video["offset"]
        launches = [e["t"] - start for e in events if e["name"] == "launch"]
        last = max(e["t"] for e in events) - start
        video["harnessBlankFrames"] = [t for t in video["blankFrames"] if t > last or any(-1 <= l - t <= 6 for l in launches)]
        video["appBlankFrames"] = [t for t in video["blankFrames"] if t not in video["harnessBlankFrames"]]

findings = [{"test": r["test"], **f} for r in reports for f in r.get("findings", [])]
summary = {"cases": cases, "findings": findings, "metrics": metrics,
           "notes": {r["test"]: r.get("notes", {}) for r in reports}, "video": video}
json.dump(summary, open(f"{OUT}/summary.json", "w"), indent=2)

L = ["# XumUAT summary", ""]
passed = sum(1 for c in cases if c["result"] == "Passed")
L.append(f"{passed}/{len(cases)} scenarios passed, {len(findings)} findings.")
L += ["", "| Scenario | Result | s | Failures |", "|---|---|---|---|"]
for c in cases:
    harness = [m for m in c["failures"] if "FINDING[" not in m]
    fcount = len(c["failures"]) - len(harness)
    note = (f"{fcount} findings" if fcount else "") + (f"; harness: {harness[0][:120]}" if harness else "")
    L.append(f"| {c['suite']}/{c['name']} | {c['result']} | {c.get('duration') or ''} | {note} |")
L += ["", "## Findings", ""]
L += [f"- **{f['kind']}** ({f['test']}): {f['detail']}" for f in findings] or ["none"]
if metrics:
    L += ["", "## Scroll metrics", "", "| Test | Metric | Mean | Values |", "|---|---|---|---|"]
    for m in metrics:
        L.append(f"| {m['test']} | {m['metric']} ({m['unit']}) | {m['mean']:.3f} | {', '.join(f'{v:.3f}' for v in m['values'])} |")
L += ["", "## Notes", ""]
for t, n in summary["notes"].items():
    for k, v in sorted(n.items()):
        L.append(f"- {t} `{k}`: {v}")
if video:
    L += ["", "## Screen recording", "",
          f"{video['frames']} frames, {video['meanFps']:.1f} fps mean, clock offset {video['offset']:.2f} s, "
          f"{video['segments']} motion segments, {len(video['appBlankFrames'])} blank frames outside relaunches "
          f"({len(video['harnessBlankFrames'])} at relaunches): {', '.join(f'{t:.2f}' for t in video['appBlankFrames'][:12])}", "",
          "| Event | latency s | duration s | blank | flash |", "|---|---|---|---|---|"]
    for t in video["transitions"]:
        lat = "" if t.get("latency") is None else f"{t['latency']:.2f}"
        dur = "" if t.get("duration") is None else f"{t['duration']:.2f}"
        L.append(f"| {t['event']} | {lat} | {dur} | {len(t['blankFrames'])} | {len(t['flashFrames'])} |")
    if video["regions"]:
        L += ["", "Pinned regions during scrolls (mean luma change vs the window's first frame, 0..255; "
              "frames over 2 = visibly changed):", "", "| Region | frames | max | p95 | changed |", "|---|---|---|---|---|"]
        for r in video["regions"]:
            L.append(f"| {r['name']} | {r['frames']} | {r['maxChange']:.1f} | {r['p95Change']:.1f} | {r['changedFrames']} |")
open(f"{OUT}/summary.md", "w").write("\n".join(L) + "\n")
print("\n".join(L[:3]))
