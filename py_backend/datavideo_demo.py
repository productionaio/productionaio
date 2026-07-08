#!/usr/bin/env python3
"""Datavideo SE-2600 hardware-free demo / smoke driver.

Drives the SE-2600 client through PGM/PVW/CUT/AUTO/RATE and prints the state
after each step — no switcher required. Two modes:

    # 1) Self-contained: spin up the in-process simulator and drive it
    python datavideo_demo.py

    # 2) Drive a separately running sim or a REAL SE-2600
    python datavideo_simulator.py 5002        # in one terminal
    python datavideo_demo.py --connect 127.0.0.1:5002

    python datavideo_demo.py --connect 192.168.100.101:5002   # real hardware

Run from the py_backend directory (so `modules` is importable).
"""

import argparse
import sys
import time

sys.path.insert(0, '.')

from modules.datavideo_client import _DatavideoConnection  # noqa: E402
from modules.datavideo_simulator import DatavideoSimulator  # noqa: E402


def show(tag, conn):
    st = conn.get_state()
    print(f'  [{tag:12}] PGM={st["program"]}  PVW={st["preview"]}  '
          f'type={st["transition_type"]}  rate={st["rate"]}f')


def run(conn):
    show('initial', conn)
    steps = [
        ('program(3)', lambda: conn.program(3)),
        ('preview(5)', lambda: conn.preview(5)),
        ('rate(30)',   lambda: conn.rate(30)),
        ('cut()',      lambda: conn.cut()),
        ('preview(2)', lambda: conn.preview(2)),
        ('trans wipe', lambda: conn.transition_type('wipe')),
        ('auto(45)',   lambda: conn.auto(frames=45)),
        ('reject(9)',  lambda: conn.program(9)),
        ('ftb(on)',    lambda: conn.ftb(True)),
        ('memory(3)',  lambda: conn.memory_recall(3)),
    ]
    for label, fn in steps:
        ok = fn()
        print(f'→ {label:12} => {"OK" if ok else "REJECTED/FAIL"}')
        show(label, conn)
        time.sleep(0.05)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--connect', metavar='HOST:PORT',
                    help='drive an external sim / real device instead of the '
                         'in-process simulator')
    args = ap.parse_args()

    sim = None
    if args.connect:
        host, _, port = args.connect.partition(':')
        port = int(port or 5002)
        print(f'Connecting to {host}:{port} ...')
    else:
        sim = DatavideoSimulator(host='127.0.0.1', port=0, verbose=True).start()
        host, port = '127.0.0.1', sim.port
        print(f'In-process SE-2600 simulator on {host}:{port}')

    conn = _DatavideoConnection('demo', host, port)
    if not conn.connect():
        print('❌ Could not connect. Is the sim/device running on that host:port?')
        if sim:
            sim.stop()
        return 1

    try:
        run(conn)
        print('\n✅ Demo complete.')
        return 0
    finally:
        conn.disconnect()
        if sim:
            sim.stop()


if __name__ == '__main__':
    raise SystemExit(main())
