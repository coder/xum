#!/usr/bin/env python3
"""Extra seed for the smoke UAT. usage: uat-smoke-seed.py mock|real <base> <token> <workdir>"""
import json, os, subprocess, sys, time, urllib.request
MODE, BASE, TOKEN, WORK = sys.argv[1], sys.argv[2].rstrip("/"), sys.argv[3], sys.argv[4]
MOCK_MODEL = "anthropic:claude-sonnet-4-5"
REAL_MODEL = "omlx:GLM-5.3-Flash-oQ3.5e-mtp"

def call(proc, body=None, timeout=60):
    data = None if body is None else json.dumps(body).encode()
    h = {"Authorization": f"Bearer {TOKEN}"}
    if data is not None: h["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{BASE}/api/{proc}", data=data, method="POST", headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
    return json.loads(raw) if raw else None

def repo(name):
    path = os.path.join(WORK, name)
    if not os.path.isdir(os.path.join(path, ".git")):
        os.makedirs(path, exist_ok=True)
        run = lambda *a: subprocess.run(["git", "-C", path, *a], check=True, capture_output=True)
        run("init", "-q", "-b", "main")
        open(os.path.join(path, "README.md"), "w").write(f"# {name}\n")
        run("add", "."); run("-c", "user.email=uat@example.com", "-c", "user.name=uat", "commit", "-qm", "init")
    call("projects/create", {"projectPath": path})
    call("projects/setTrust", {"projectPath": path, "trusted": True})
    return path

def workspace(project, branch, title):
    r = call("workspace/create", {"projectPath": project, "branchName": branch, "runtimeConfig": {"type": "local"}, "title": title})
    if not r.get("success"): sys.exit(f"workspace/create {branch}: {r}")
    return r["metadata"]["id"]

def streaming(wid):
    return (call("workspace/activity/list") or {}).get(wid, {}).get("streaming")

def send(wid, text, model, wait=180):
    r = call("workspace/sendMessage", {"workspaceId": wid, "message": text, "options": {"model": model, "agentId": "exec"}})
    deadline = time.time() + wait; time.sleep(1)
    while wait and time.time() < deadline:
        if not streaming(wid): return r
        time.sleep(1)
    return r

out = {}
if MODE == "mock":
    p = repo("uat-smoke")
    for b, t in [("smoke-send", "Smoke send"), ("smoke-queue", "Smoke queue"), ("smoke-offline", "Smoke offline"),
                 ("smoke-compact", "Smoke compact"), ("smoke-fork", "Smoke fork"), ("smoke-archive", "Smoke archive")]:
        out[t] = workspace(p, b, t)
        send(out[t], "[mock:list-languages] warm up", MOCK_MODEL)
    # A payload with U+2028 / U+2029 inside text the server streams back (user message + reply).
    out["Smoke unicode"] = workspace(p, "smoke-unicode", "Smoke unicode")
    send(out["Smoke unicode"], "line one\u2028line two\u2029para [mock:list-languages] sep", MOCK_MODEL)
    parent = workspace(p, "smoke-tree", "Tree parent")
    out["Tree parent"] = parent
    send(parent, "[mock:list-languages] parent warm up", MOCK_MODEL)
    kids = []
    for i in (1, 2):
        # wait-start holds the child's stream open so the tree shows it as working; tasks/create
        # may not reply until the stream starts, so a timeout here is expected.
        try:
            r = call("tasks/create", {"parentWorkspaceId": parent, "kind": "agent", "agentId": "explore",
                                      "prompt": f"[mock:wait-start] child {i}", "title": f"Tree child {i}", "modelString": MOCK_MODEL}, timeout=15)
        except Exception as e:
            r = f"no reply: {e}"
        kids.append(r)
    out["tree.tasks"] = kids
else:
    p = repo("uat-real")
    wid = workspace(p, "question-card", "Question card")
    out["Question card"] = wid
    send(wid, "Call the ask_user_question tool exactly once now, with one question \"Which color?\" (header \"Color\") "
              "and two options \"Red\" and \"Blue\". Do not call any other tool and do not write anything else.", REAL_MODEL, wait=0)
    deadline = time.time() + 900
    found = False
    while time.time() < deadline:
        time.sleep(5)
        try:
            rows = call("workspace/getFullReplay", {"workspaceId": wid}, timeout=30) or []
        except Exception as e:
            continue
        blob = json.dumps(rows)
        if "ask_user_question" in blob:
            found = True
            break
        if not streaming(wid) and time.time() > deadline - 880:
            pass
    out["question.pending"] = found
    out["question.streaming"] = bool(streaming(wid))
print(json.dumps(out))
