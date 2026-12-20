"""Shared HTTP and repository fixtures for the device and smoke UAT runners."""
import json, os, subprocess, sys, urllib.request

MOCK_MODEL = "anthropic:claude-sonnet-4-5"


class Seed:
    def __init__(self, base, token, work):
        self.base = base.rstrip("/")
        self.token = token
        self.work = work

    def call(self, proc, body=None, timeout=60):
        data = None if body is None else json.dumps(body).encode()
        headers = {"Authorization": f"Bearer {self.token}"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(f"{self.base}/api/{proc}", data=data, method="POST", headers=headers)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
        return json.loads(raw) if raw else None

    def repo(self, name):
        path = os.path.join(self.work, name)
        if not os.path.isdir(os.path.join(path, ".git")):
            os.makedirs(path, exist_ok=True)
            run = lambda *a: subprocess.run(["git", "-C", path, *a], check=True, capture_output=True)
            run("init", "-q", "-b", "main")
            with open(os.path.join(path, "README.md"), "w") as f:
                f.write(f"# {name}\n")
            run("add", ".")
            run("-c", "user.email=uat@example.com", "-c", "user.name=uat", "commit", "-qm", "init")
        self.call("projects/create", {"projectPath": path})
        self.call("projects/setTrust", {"projectPath": path, "trusted": True})
        return path

    def workspace(self, project, branch, title):
        r = self.call("workspace/create", {"projectPath": project, "branchName": branch,
                                      "runtimeConfig": {"type": "local"}, "title": title})
        if not r.get("success"):
            sys.exit(f"workspace/create {branch}: {r}")
        return r["metadata"]["id"]

    def streaming(self, wid):
        return (self.call("workspace/activity/list") or {}).get(wid, {}).get("streaming")
