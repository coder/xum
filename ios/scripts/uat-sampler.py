#!/usr/bin/env python3
"""Fallback when `devicectl device capture screen-record` is unavailable (it is not offered over
some network pairings): takes device screenshots in parallel until <dir>/STOP exists. Each PNG is
named by the host time (unix seconds) halfway through its capture.

usage: uat-sampler.py <device> <dir> [workers]"""
import os, subprocess, sys, threading, time

DEVICE, OUT = sys.argv[1], sys.argv[2]
WORKERS = int(sys.argv[3]) if len(sys.argv) > 3 else 4
os.makedirs(OUT, exist_ok=True)


def work(i):
    n = 0
    while not os.path.exists(os.path.join(OUT, "STOP")):
        tmp = os.path.join(OUT, f".w{i}-{n}.png")
        t0 = time.time()
        r = subprocess.run(["xcrun", "devicectl", "device", "capture", "screenshot", "--device", DEVICE,
                            "--destination", tmp, "-q"], capture_output=True)
        t1 = time.time()
        if r.returncode == 0 and os.path.exists(tmp):
            os.rename(tmp, os.path.join(OUT, f"{(t0 + t1) / 2:.3f}.png"))
        n += 1


threads = [threading.Thread(target=work, args=(i,), daemon=True) for i in range(WORKERS)]
for i, t in enumerate(threads):
    t.start()
    time.sleep(0.1)
for t in threads:
    t.join()
