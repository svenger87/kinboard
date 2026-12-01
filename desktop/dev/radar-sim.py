#!/usr/bin/env python3
"""A pretend LD2410 radar for the shell test (RFC-025 §7.1).

Usage: radar-sim.py LINK STATEFILE
Opens a pseudo-terminal, links it at LINK (the app opens it through
TIEDENWERK_RADAR_PORT) and sends ten basic target reports a second, as the
radar does: presence while STATEFILE exists, distance 150 cm, else none.
"""
import os, struct, sys, time, tty

link, state = sys.argv[1], sys.argv[2]
master, slave = os.openpty()
tty.setraw(slave)
try:
    os.unlink(link)
except FileNotFoundError:
    pass
os.symlink(os.ttyname(slave), link)


def frame(target, distance):
    data = bytes([0x02, 0xAA, target]) + struct.pack("<HBHBH", 120, 50, 80, 40, distance) + b"\x55\x00"
    return b"\xF4\xF3\xF2\xF1" + struct.pack("<H", len(data)) + data + b"\xF8\xF7\xF6\xF5"


print("radar up", file=sys.stderr, flush=True)
while True:
    present = os.path.exists(state)
    try:
        os.write(master, frame(1 if present else 0, 150 if present else 0))
    except OSError:
        pass
    # Nobody reading: drop what piled up, like a real UART.
    time.sleep(0.1)
