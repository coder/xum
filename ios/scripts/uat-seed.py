#!/usr/bin/env python3
"""Seeds a mock Xum server (XUM_MOCK_AI=1) for the XumUAT UI tests over its oRPC HTTP API.

usage: uat-seed.py <base-url> <token> <work-dir>   (prints the seed summary as JSON)
"""
import json, os, subprocess, sys, time, urllib.request

BASE, TOKEN, WORK = sys.argv[1].rstrip("/"), sys.argv[2], sys.argv[3]
MODEL = "anthropic:claude-sonnet-4-5"


def call(proc, body=None, timeout=60):
    data = None if body is None else json.dumps(body).encode()
    headers = {"Authorization": f"Bearer {TOKEN}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{BASE}/api/{proc}", data=data, method="POST", headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
    return json.loads(raw) if raw else None


def repo(name):
    path = os.path.join(WORK, name)
    if not os.path.isdir(os.path.join(path, ".git")):
        os.makedirs(path, exist_ok=True)
        run = lambda *a: subprocess.run(["git", "-C", path, *a], check=True, capture_output=True)
        run("init", "-q", "-b", "main")
        with open(os.path.join(path, "README.md"), "w") as f:
            f.write(f"# {name}\n")
        run("add", ".")
        run("-c", "user.email=uat@example.com", "-c", "user.name=uat", "commit", "-qm", "init")
    call("projects/create", {"projectPath": path})
    call("projects/setTrust", {"projectPath": path, "trusted": True})
    return path


def workspace(project, branch, title):
    r = call("workspace/create", {"projectPath": project, "branchName": branch,
                                  "runtimeConfig": {"type": "local"}, "title": title})
    if not r.get("success"):
        sys.exit(f"workspace/create {branch}: {r}")
    return r["metadata"]["id"]


def send(wid, text, wait=True):
    call("workspace/sendMessage", {"workspaceId": wid, "message": text,
                                   "options": {"model": MODEL, "agentId": "exec"}})
    if not wait:
        return
    deadline = time.time() + 180
    time.sleep(0.5)
    while time.time() < deadline:
        if not (call("workspace/activity/list") or {}).get(wid, {}).get("streaming"):
            return
        time.sleep(0.5)
    sys.exit(f"stream in {wid} did not finish")


def main():
    os.makedirs(WORK, exist_ok=True)
    existing = call("workspace/list") or []
    if any(w.get("title") == "Pinned one" for w in existing):
        print(json.dumps({"reused": True, "workspaces": len(existing)}))
        return
    alpha, beta = repo("uat-alpha"), repo("uat-beta")
    long_id = workspace(alpha, "long-transcript", "Long transcript")
    for i in range(3):
        send(long_id, "[mock:list-languages] List 3 programming languages")
        send(long_id, "[mock:long-stream] keep streaming")
    chat_id = workspace(alpha, "chat-target", "Chat target")
    send(chat_id, "[mock:list-languages] warm up")
    fillers = [workspace(alpha, f"filler-{i:02d}", f"Filler {i:02d}") for i in range(1, 23)]
    for wid in fillers[:6]:
        send(wid, "[mock:list-languages] hello", wait=False)
    failed = [workspace(beta, f"failed-{i:02d}", f"Failed {i:02d}") for i in range(1, 11)]
    for wid in failed:
        send(wid, "[mock:error:api] Trigger API error", wait=False)
    pinned = workspace(beta, "pinned-one", "Pinned one")
    call("workspace/setPinned", {"workspaceId": pinned, "pinned": True})
    time.sleep(3)
    print(json.dumps({"reused": False, "long": long_id, "chat": chat_id, "fillers": len(fillers),
                      "failed": len(failed), "pinned": pinned}))


main()
