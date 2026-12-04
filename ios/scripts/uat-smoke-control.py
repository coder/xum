#!/usr/bin/env python3
"""Owns mock server A so a UI test can take it offline: GET /stop, /start, /status.
usage: uat-smoke-control.py <control-port> <log> -- <server argv...>   (env passes through)"""
import http.server, subprocess, sys, threading, time
PORT, LOG = int(sys.argv[1]), sys.argv[2]
ARGV = sys.argv[sys.argv.index("--") + 1:]
proc = None
lock = threading.Lock()
def start():
    global proc
    if proc and proc.poll() is None: return "running"
    proc = subprocess.Popen(ARGV, stdout=open(LOG, "a"), stderr=subprocess.STDOUT)
    return f"started {proc.pid}"
def stop():
    global proc
    if not proc or proc.poll() is not None: return "stopped"
    proc.terminate()
    try: proc.wait(10)
    except subprocess.TimeoutExpired: proc.kill(); proc.wait()
    return "stopped"
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        with lock:
            if self.path == "/stop": msg = stop()
            elif self.path == "/start": msg = start()
            elif self.path == "/quit": msg = stop(); threading.Thread(target=srv.shutdown).start()
            else: msg = "running" if proc and proc.poll() is None else "stopped"
        print(time.strftime("%H:%M:%S"), self.path, msg, flush=True)
        self.send_response(200); self.end_headers(); self.wfile.write(msg.encode())
    def log_message(self, *a): pass
start()
srv = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), H)
try: srv.serve_forever()
finally: stop()
