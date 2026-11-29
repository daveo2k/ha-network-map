"""Link stats history: a small SQLite database of every link's traffic (and, for Wi-Fi, signal and link speed).

One row per link each time Cirrus refreshes its counters (about every 5 minutes), kept for RAW_DAYS, and hourly
roll-ups kept for the configured number of days. Graphs for 1h / 24h come from the raw rows, 7d / 30d from the
hourly ones; usage totals add up the bytes moved.

Keys: "wifi:<mac>" for a wireless client, "port:<switch serial>:<port>" for a switch port.
Directions are the device's: down = towards the device, up = from it. Rates are bytes/s.
Pure Python (sqlite3, no Home Assistant imports), so it can be tested on its own. Every method blocks:
call them from an executor.
"""

from __future__ import annotations

import sqlite3
import threading
import time
from typing import Any

RAW_DAYS = 7
HOUR = 3600
# range -> (seconds, table)
RANGES: dict[str, tuple[int, str]] = {
    "1h": (HOUR, "raw"),
    "24h": (24 * HOUR, "raw"),
    "7d": (7 * 24 * HOUR, "hourly"),
    "30d": (30 * 24 * HOUR, "hourly"),
}
COLS = ("down", "up", "bdown", "bup", "rssi", "snr", "phy_down", "phy_up")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS raw (
    key TEXT NOT NULL, ts INTEGER NOT NULL,
    down REAL, up REAL, bdown REAL, bup REAL, rssi REAL, snr REAL, phy_down REAL, phy_up REAL,
    PRIMARY KEY (key, ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS hourly (
    key TEXT NOT NULL, ts INTEGER NOT NULL, n INTEGER NOT NULL,
    down REAL, up REAL, bdown REAL, bup REAL, rssi REAL, snr REAL, phy_down REAL, phy_up REAL,
    PRIMARY KEY (key, ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS dismissed (id TEXT PRIMARY KEY, until INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS raw_ts ON raw (ts);
CREATE INDEX IF NOT EXISTS hourly_ts ON hourly (ts);
"""


class LinkStatsDB:
    def __init__(self, path: str) -> None:
        self.path = path
        self._lock = threading.Lock()
        self._db: sqlite3.Connection | None = None

    def _conn(self) -> sqlite3.Connection:
        if self._db is None:
            self._db = sqlite3.connect(self.path, check_same_thread=False)
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute("PRAGMA synchronous=NORMAL")
            self._db.executescript(_SCHEMA)
        return self._db

    def close(self) -> None:
        with self._lock:
            if self._db is not None:
                self._db.close()
                self._db = None

    # ---- writing ---------------------------------------------------------------
    def record(self, rows: list[dict[str, Any]], now: float | None = None) -> int:
        """Store one sample per row: {"key", "down", "up", "interval", optional "rssi", "snr", "phy_down", "phy_up"}.
        Bytes moved are worked out as rate x interval. Returns how many rows were written."""
        ts = int(now or time.time())
        out = []
        for r in rows:
            key = r.get("key")
            if not key or (r.get("down") is None and r.get("up") is None):
                continue
            iv = float(r.get("interval") or 0)
            down, up = _f(r.get("down")), _f(r.get("up"))
            out.append((
                key, ts, down, up,
                down * iv if down is not None and iv else None,
                up * iv if up is not None and iv else None,
                _f(r.get("rssi")), _f(r.get("snr")), _f(r.get("phy_down")), _f(r.get("phy_up")),
            ))
        if not out:
            return 0
        with self._lock:
            db = self._conn()
            db.executemany(f"INSERT OR REPLACE INTO raw (key, ts, {', '.join(COLS)}) VALUES (?,?,?,?,?,?,?,?,?,?)", out)
            db.commit()
        return len(out)

    def maintain(self, keep_days: int, now: float | None = None) -> None:
        """Roll the raw rows up into hourly rows (every complete hour still in the raw table), then drop raw rows
        older than RAW_DAYS and hourly rows older than keep_days."""
        now = int(now or time.time())
        this_hour = now - now % HOUR
        with self._lock:
            db = self._conn()
            db.execute(
                """INSERT OR REPLACE INTO hourly (key, ts, n, down, up, bdown, bup, rssi, snr, phy_down, phy_up)
                   SELECT key, ts - ts % 3600, COUNT(*), AVG(down), AVG(up), SUM(bdown), SUM(bup),
                          AVG(rssi), AVG(snr), AVG(phy_down), AVG(phy_up)
                   FROM raw WHERE ts < ? AND ts >= ?
                   GROUP BY key, ts - ts % 3600""",
                (this_hour, this_hour - 2 * HOUR),
            )
            db.execute("DELETE FROM raw WHERE ts < ?", (now - RAW_DAYS * 24 * HOUR,))
            db.execute("DELETE FROM hourly WHERE ts < ?", (now - max(int(keep_days), RAW_DAYS) * 24 * HOUR,))
            db.commit()

    def rebuild_hourly(self) -> None:
        """Roll up every complete hour in the raw table (used once at start-up, in case HA was down at the top of
        an hour)."""
        now = int(time.time())
        with self._lock:
            db = self._conn()
            db.execute(
                """INSERT OR REPLACE INTO hourly (key, ts, n, down, up, bdown, bup, rssi, snr, phy_down, phy_up)
                   SELECT key, ts - ts % 3600, COUNT(*), AVG(down), AVG(up), SUM(bdown), SUM(bup),
                          AVG(rssi), AVG(snr), AVG(phy_down), AVG(phy_up)
                   FROM raw WHERE ts < ? GROUP BY key, ts - ts % 3600""",
                (now - now % HOUR,),
            )
            db.commit()

    # ---- reading ---------------------------------------------------------------
    def series(self, key: str, rng: str, now: float | None = None) -> dict:
        """{"range", "from", "to", "step", "points": [[ts, down, up, rssi, snr, phy_down, phy_up], ...]}."""
        now = int(now or time.time())
        span, table = RANGES.get(rng, RANGES["24h"])
        since = now - span
        with self._lock:
            rows = self._conn().execute(
                f"SELECT ts, down, up, rssi, snr, phy_down, phy_up FROM {table} WHERE key = ? AND ts >= ? ORDER BY ts",
                (key, since),
            ).fetchall()
            if table == "hourly":
                # The hour in progress is not rolled up yet: add it from the raw rows.
                tail = self._conn().execute(
                    """SELECT ts - ts % 3600, AVG(down), AVG(up), AVG(rssi), AVG(snr), AVG(phy_down), AVG(phy_up)
                       FROM raw WHERE key = ? AND ts >= ? GROUP BY ts - ts % 3600""",
                    (key, max(since, (rows[-1][0] + HOUR) if rows else since)),
                ).fetchall()
                rows = rows + tail
        return {
            "range": rng, "from": since, "to": now, "step": HOUR if table == "hourly" else 300,
            "points": [[r[0], *(None if v is None else round(v, 2) for v in r[1:])] for r in rows],
        }

    def usage(self, now: float | None = None) -> dict[str, dict[str, list[float]]]:
        """Bytes moved per link over the last 24 hours, 7 days and 30 days: {key: {"24h": [down, up], ...}}."""
        now = int(now or time.time())
        out: dict[str, dict[str, list[float]]] = {}
        with self._lock:
            db = self._conn()
            for name, span in (("24h", 24 * HOUR), ("7d", 7 * 24 * HOUR), ("30d", 30 * 24 * HOUR)):
                since = now - span
                if span <= RAW_DAYS * 24 * HOUR:
                    q = db.execute("SELECT key, SUM(bdown), SUM(bup) FROM raw WHERE ts >= ? GROUP BY key", (since,))
                else:
                    # Complete hours from the roll-up, plus the raw rows after the last rolled-up hour.
                    q = db.execute(
                        """SELECT key, SUM(d), SUM(u) FROM (
                               SELECT key, bdown AS d, bup AS u FROM hourly WHERE ts >= ?
                               UNION ALL
                               SELECT key, bdown, bup FROM raw
                               WHERE ts >= COALESCE((SELECT MAX(ts) + 3600 FROM hourly), 0)
                           ) GROUP BY key""",
                        (since,),
                    )
                for key, d, u in q.fetchall():
                    out.setdefault(key, {})[name] = [round(d or 0), round(u or 0)]
        return out

    # ---- for the insight rules ---------------------------------------------------
    def recent(self, since: float, now: float) -> dict[str, list[tuple]]:
        """Raw rows since a time, per link: {key: [(ts, down, up, rssi), ...]} oldest first."""
        out: dict[str, list[tuple]] = {}
        with self._lock:
            for key, ts, d, u, r in self._conn().execute(
                "SELECT key, ts, down, up, rssi FROM raw WHERE ts >= ? AND ts <= ? ORDER BY key, ts", (int(since), int(now))
            ):
                out.setdefault(key, []).append((ts, d, u, r))
        return out

    def hourly_profile(self, since: float, now: float) -> dict[str, list[tuple]]:
        """Hourly averages since a time, per link: {key: [(hour start ts, down, up), ...]}."""
        out: dict[str, list[tuple]] = {}
        with self._lock:
            for key, ts, d, u in self._conn().execute(
                "SELECT key, ts, down, up FROM hourly WHERE ts >= ? AND ts <= ? ORDER BY key, ts", (int(since), int(now))
            ):
                out.setdefault(key, []).append((ts, d, u))
        return out

    def first_seen(self) -> dict[str, int]:
        """When each link's history starts."""
        with self._lock:
            return dict(self._conn().execute(
                "SELECT key, MIN(ts) FROM (SELECT key, MIN(ts) AS ts FROM hourly GROUP BY key"
                " UNION ALL SELECT key, MIN(ts) FROM raw GROUP BY key) GROUP BY key"
            ).fetchall())

    def dismiss(self, ids: list[str], until: float) -> None:
        with self._lock:
            db = self._conn()
            db.executemany("INSERT OR REPLACE INTO dismissed (id, until) VALUES (?, ?)", [(i, int(until)) for i in ids])
            db.commit()

    def dismissed(self, now: float) -> set[str]:
        with self._lock:
            db = self._conn()
            db.execute("DELETE FROM dismissed WHERE until < ?", (int(now),))
            db.commit()
            return {r[0] for r in db.execute("SELECT id FROM dismissed")}

    def size(self) -> dict:
        with self._lock:
            db = self._conn()
            raw = db.execute("SELECT COUNT(*) FROM raw").fetchone()[0]
            hourly = db.execute("SELECT COUNT(*) FROM hourly").fetchone()[0]
            first = db.execute("SELECT MIN(ts) FROM (SELECT MIN(ts) AS ts FROM raw UNION SELECT MIN(ts) FROM hourly)").fetchone()[0]
        return {"raw_rows": raw, "hourly_rows": hourly, "since": first}


def _f(v: Any) -> float | None:
    try:
        return None if v is None or v == "" else float(v)
    except (TypeError, ValueError):
        return None
