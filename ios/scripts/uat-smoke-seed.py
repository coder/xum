#!/usr/bin/env python3
"""Extra seed for the smoke UAT. usage: uat-smoke-seed.py mock|real <base> <token> <workdir>"""
import json, sys, time
from uat_seed import MOCK_MODEL, Seed

MODE = sys.argv[1]
seed = Seed(*sys.argv[2:])
REAL_MODEL = "omlx:GLM-5.3-Flash-oQ3.5e-mtp"

def send(wid, text, model, wait=180):
    r = seed.call("workspace/sendMessage", {"workspaceId": wid, "message": text, "options": {"model": model, "agentId": "exec"}})
    deadline = time.time() + wait; time.sleep(1)
    while wait and time.time() < deadline:
        if not seed.streaming(wid): return r
        time.sleep(1)
    return r

out = {}
if MODE == "mock":
    p = seed.repo("uat-smoke")
    for b, t in [("smoke-send", "Smoke send"), ("smoke-queue", "Smoke queue"), ("smoke-offline", "Smoke offline"),
                 ("smoke-compact", "Smoke compact"), ("smoke-fork", "Smoke fork"), ("smoke-archive", "Smoke archive")]:
        out[t] = seed.workspace(p, b, t)
        send(out[t], "[mock:list-languages] warm up", MOCK_MODEL)
    # A payload with U+2028 / U+2029 inside text the server streams back (user message + reply).
    out["Smoke unicode"] = seed.workspace(p, "smoke-unicode", "Smoke unicode")
    send(out["Smoke unicode"], "line one\u2028line two\u2029para [mock:list-languages] sep", MOCK_MODEL)
    parent = seed.workspace(p, "smoke-tree", "Tree parent")
    out["Tree parent"] = parent
    send(parent, "[mock:list-languages] parent warm up", MOCK_MODEL)
    kids = []
    for i in (1, 2):
        # wait-start holds the child's stream open so the tree shows it as working; tasks/create
        # may not reply until the stream starts, so a timeout here is expected.
        try:
            r = seed.call("tasks/create", {"parentWorkspaceId": parent, "kind": "agent", "agentId": "explore",
                                      "prompt": f"[mock:wait-start] child {i}", "title": f"Tree child {i}", "modelString": MOCK_MODEL}, timeout=15)
        except Exception as e:
            r = f"no reply: {e}"
        kids.append(r)
    out["tree.tasks"] = kids
else:
    p = seed.repo("uat-real")
    wid = seed.workspace(p, "question-card", "Question card")
    out["Question card"] = wid
    send(wid, "Call the ask_user_question tool exactly once now, with one question \"Which color?\" (header \"Color\") "
              "and two options \"Red\" and \"Blue\". Do not call any other tool and do not write anything else.", REAL_MODEL, wait=0)
    deadline = time.time() + 900
    found = False
    while time.time() < deadline:
        time.sleep(5)
        try:
            rows = seed.call("workspace/getFullReplay", {"workspaceId": wid}, timeout=30) or []
        except Exception as e:
            continue
        blob = json.dumps(rows)
        if "ask_user_question" in blob:
            found = True
            break
        if not seed.streaming(wid) and time.time() > deadline - 880:
            pass
    out["question.pending"] = found
    out["question.streaming"] = bool(seed.streaming(wid))
print(json.dumps(out))
