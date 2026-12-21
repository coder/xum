#!/usr/bin/env python3
"""Seeds a mock Xum server (XUM_MOCK_AI=1) for the XumUAT UI tests over its oRPC HTTP API.

usage: uat-seed.py <base-url> <token> <work-dir>   (prints the seed summary as JSON)
"""
import json, os, sys, time
from uat_seed import MOCK_MODEL, Seed

seed = Seed(*sys.argv[1:])


def send(wid, text, wait=True):
    seed.call("workspace/sendMessage", {"workspaceId": wid, "message": text,
                                   "options": {"model": MOCK_MODEL, "agentId": "exec"}})
    if not wait:
        return
    deadline = time.time() + 180
    time.sleep(0.5)
    while time.time() < deadline:
        if not seed.streaming(wid):
            return
        time.sleep(0.5)
    sys.exit(f"stream in {wid} did not finish")


def main():
    os.makedirs(seed.work, exist_ok=True)
    existing = seed.call("workspace/list") or []
    if any(w.get("title") == "Pinned one" for w in existing):
        print(json.dumps({"reused": True, "workspaces": len(existing)}))
        return
    alpha, beta = seed.repo("uat-alpha"), seed.repo("uat-beta")
    long_id = seed.workspace(alpha, "long-transcript", "Long transcript")
    for i in range(3):
        send(long_id, "[mock:list-languages] List 3 programming languages")
        send(long_id, "[mock:long-stream] keep streaming")
    chat_id = seed.workspace(alpha, "chat-target", "Chat target")
    send(chat_id, "[mock:list-languages] warm up")
    fillers = [seed.workspace(alpha, f"filler-{i:02d}", f"Filler {i:02d}") for i in range(1, 23)]
    for wid in fillers[:6]:
        send(wid, "[mock:list-languages] hello", wait=False)
    failed = [seed.workspace(beta, f"failed-{i:02d}", f"Failed {i:02d}") for i in range(1, 11)]
    for wid in failed:
        send(wid, "[mock:error:api] Trigger API error", wait=False)
    pinned = seed.workspace(beta, "pinned-one", "Pinned one")
    seed.call("workspace/setPinned", {"workspaceId": pinned, "pinned": True})
    time.sleep(3)
    print(json.dumps({"reused": False, "long": long_id, "chat": chat_id, "fillers": len(fillers),
                      "failed": len(failed), "pinned": pinned}))


main()
