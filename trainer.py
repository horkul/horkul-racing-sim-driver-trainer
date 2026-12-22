#!/usr/bin/env python3
"""Horkul Racing Sim Driver Trainer: local helper.

Serves the trainer page at http://localhost:8765 and streams iRacing
telemetry to it for slip angle mode. Browsers only let a page read the wheel and pedals
when it comes from a secure origin, and localhost counts as one, which is why
the page is served from here rather than opened as a file.

    python trainer.py               # serve the page and open it
    python trainer.py --no-browser  # serve only
    python trainer.py --port 9000
    python trainer.py --fake-iracing  # made-up telemetry, to try the page

Needs Python 3.8+. Slip angle mode also needs: pip install pyirsdk
The drills work without it.
"""

import argparse
import json
import math
import os
import threading
import time
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(HERE, "web")
VERSION = "0.2.0"
HZ = 60

# Channels sent to the page each tick (names as iRacing has them).
CHANNELS = {
    "t": "SessionTime", "vx": "VelocityX", "vy": "VelocityY", "r": "YawRate",
    "steer": "SteeringWheelAngle", "speed": "Speed", "lap": "Lap", "dist": "LapDistPct",
    "onTrack": "IsOnTrack",
}


class Telemetry(threading.Thread):
    """Reads iRacing in the background and keeps the latest sample.

    Every sample is a dict; `seq` counts them so the streams can tell new
    data from old. When iRacing isn't running, `status` says why.
    """

    def __init__(self, fake=False):
        super().__init__(daemon=True)
        self.fake = fake
        self.cond = threading.Condition()
        self.seq = 0
        self.latest = {"connected": False, "reason": "starting"}

    def publish(self, sample):
        with self.cond:
            self.seq += 1
            self.latest = sample
            self.cond.notify_all()

    def wait(self, seq, timeout=1.0):
        with self.cond:
            if self.seq == seq:
                self.cond.wait(timeout)
            return self.seq, self.latest

    def run(self):
        if self.fake:
            return self.run_fake()
        try:
            import irsdk  # pip install pyirsdk
        except ImportError:
            while True:
                self.publish({"connected": False, "reason": "pyirsdk is not installed (pip install pyirsdk)"})
                time.sleep(2)
        ir = irsdk.IRSDK()
        car = None
        while True:
            try:
                if ir.is_initialized and ir.is_connected:
                    ir.freeze_var_buffer_latest()
                    if car is None:
                        car = self.car_of(ir)
                    sample = {k: ir[v] for k, v in CHANNELS.items()}
                    if sample["vx"] is None:
                        raise RuntimeError("no telemetry yet")
                    sample.update(connected=True, car=car)
                    self.publish(sample)
                    time.sleep(1 / HZ)
                    continue
                if ir.is_initialized:
                    ir.shutdown()
                car = None
                if not ir.startup():
                    self.publish({"connected": False, "reason": "iRacing is not running"})
                    time.sleep(1)
            except Exception as e:  # keep going whatever iRacing does
                self.publish({"connected": False, "reason": str(e)})
                car = None
                try:
                    ir.shutdown()
                except Exception:
                    pass
                time.sleep(1)

    @staticmethod
    def car_of(ir):
        try:
            info = ir["DriverInfo"]
            me = info["DriverCarIdx"]
            for d in info["Drivers"]:
                if d["CarIdx"] == me:
                    return {"path": d.get("CarPath", ""), "name": d.get("CarScreenName", "")}
        except Exception:
            pass
        return {"path": "", "name": ""}

    def run_fake(self):
        """A made-up MX-5 lapping a figure of corners, for trying the page."""
        a, b, ratio, v = 2.31 * 0.47, 2.31 * 0.53, 15.5, 25.0
        t0 = time.time()
        while True:
            t = time.time() - t0
            lap_t = 30.0
            phase = (t % lap_t) / lap_t
            corner = math.sin(phase * 2 * math.pi * 3)
            front = 9 * corner + 0.6 * math.sin(t * 7)
            rear = 6 * corner
            r = 0.55 * corner
            vy = v * math.tan(math.radians(rear)) + b * r
            steer = (math.atan((vy + a * r) / v) - math.radians(front)) * ratio
            self.publish({
                "connected": True, "car": {"path": "mx5 mx52016", "name": "Global Mazda MX-5 Cup (fake)"},
                "t": t, "vx": v, "vy": vy, "r": r, "steer": steer, "speed": v,
                "lap": int(t // lap_t) + 1, "dist": phase, "onTrack": True,
            })
            time.sleep(1 / HZ)


TELEMETRY = None


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".json": "application/json",
    }

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=WEB_DIR, **kw)

    def log_message(self, fmt, *args):
        pass  # keep the console quiet

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/api/status":
            latest = TELEMETRY.latest
            return self._json({"app": "Horkul Racing Sim Driver Trainer", "version": VERSION, "iracing": latest})
        if path == "/stream":
            return self._stream()
        return super().do_GET()

    def _json(self, obj):
        body = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _stream(self):
        """Server-sent events: one JSON sample per iRacing tick (60 Hz), or a
        status message about once a second while iRacing isn't connected."""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        seq = -1
        try:
            while True:
                new_seq, latest = TELEMETRY.wait(seq)
                if new_seq == seq:
                    continue
                seq = new_seq
                self.wfile.write(b"data: " + json.dumps(latest, separators=(",", ":")).encode() + b"\n\n")
                self.wfile.flush()
                if not latest.get("connected"):
                    time.sleep(1)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass


def main():
    ap = argparse.ArgumentParser(description="Horkul Racing Sim Driver Trainer helper")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true", help="don't open the page")
    ap.add_argument("--fake-iracing", action="store_true", help="send made-up telemetry instead of reading iRacing")
    args = ap.parse_args()

    global TELEMETRY
    TELEMETRY = Telemetry(fake=args.fake_iracing)
    TELEMETRY.start()

    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True
    url = f"http://localhost:{args.port}/"
    print(f"Horkul Racing Sim Driver Trainer {VERSION}")
    print(f"Open {url}  (Ctrl+C to stop)")
    if not args.no_browser:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
