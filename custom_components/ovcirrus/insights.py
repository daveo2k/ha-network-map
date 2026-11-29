"""Link insights: odd behaviour found in the link stats history, shown with the Cirrus alerts.

Fixed rules work from the first samples: sustained heavy traffic, a port's link speed dropping, new port
errors and a very weak Wi-Fi signal. Learned rules compare a link with its own normal for the hour of the day
once it has 7 days of history: a spike well above normal (or traffic when it is normally idle) and a busy link
gone quiet. Each finding is an alert-shaped dict (id "ins:<rule>:<link key>") that stays active while the rule
holds; dismissing one hides it for a day.
Pure Python (no Home Assistant imports), so it can be tested on its own. evaluate() blocks: run it in an executor.
"""

from __future__ import annotations

import statistics
import time
from typing import Any

RULES = {
    "sustained": "Sustained heavy traffic",
    "speed": "Link speed dropped",
    "errors": "New port errors",
    "signal": "Very weak Wi-Fi signal",
    "spike": "Unusual traffic for the time of day",
    "quiet": "Busy link gone quiet",
}
DEFAULT_RULES = list(RULES)
DEFAULT_SUSTAINED_MBPS = 50
SEVERITY = {"sustained": "warning", "speed": "major", "errors": "minor", "signal": "warning", "spike": "warning", "quiet": "info"}
RANK = {"major": 1, "minor": 2, "warning": 3, "info": 4}

SUSTAIN_SECONDS = 1800  # how long traffic must stay above the threshold
WEAK_RSSI = -81  # Cirrus's "Very weak" band
LEARN_DAYS = 7  # history a link needs before the learned rules judge it
PROFILE_DAYS = 14
SPIKE_FACTOR = 5
SPIKE_FLOOR = 125_000  # 1 Mb/s, in bytes/s: below this nothing counts as a spike
IDLE = 12_500  # 100 kb/s: a normal below this is "idle"
QUIET_BASE = 125_000  # only links normally above 1 Mb/s at this hour can go quiet
QUIET_SHARE = 0.05
DISMISS_SECONDS = 86400


def fmt_rate(bps: float | None) -> str:
    """bytes/s as a bit rate."""
    if bps is None:
        return "–"
    b = bps * 8
    for unit, div in (("Gb/s", 1e9), ("Mb/s", 1e6), ("kb/s", 1e3)):
        if b >= div:
            return f"{b / div:.1f} {unit}" if b / div < 100 else f"{b / div:.0f} {unit}"
    return f"{b:.0f} b/s"


def fmt_speed(bits: float) -> str:
    return f"{bits / 1e9:g} Gb/s" if bits >= 1e9 else f"{bits / 1e6:g} Mb/s"


class InsightEngine:
    def __init__(self) -> None:
        self.active: dict[str, dict] = {}  # id -> alert
        self._best_speed: dict[str, float] = {}
        self._low_since: dict[str, float] = {}
        self._errors_at: dict[str, tuple[float, int]] = {}

    def evaluate(
        self,
        db,
        links: list[dict[str, Any]],
        rules: list[str] | None = None,
        sustained_mbps: float = DEFAULT_SUSTAINED_MBPS,
        now: float | None = None,
    ) -> tuple[list[dict], list[dict]]:
        """links: {"key", "kind" ("wifi"|"port"), "device", "device_mac", "client_mac", "where", "speed" (bits/s),
        "oper", "new_errors"}. Returns (every active insight, the ones new this time)."""
        now = now or time.time()
        on = set(DEFAULT_RULES if rules is None else rules)
        found: dict[str, dict] = {}
        recent = db.recent(now - 2 * 3600 - 300, now) if on & {"sustained", "signal", "spike", "quiet"} else {}
        profile = db.hourly_profile(now - PROFILE_DAYS * 86400, now) if on & {"spike", "quiet"} else {}
        first = db.first_seen() if profile else {}
        thr = float(sustained_mbps) * 125_000

        def add(rule: str, link: dict, reason: str, sub: str = "") -> None:
            sev = SEVERITY[rule]
            found[f"ins:{rule}{sub}:{link['key']}"] = {
                "severity": sev, "rank": RANK[sev], "type": RULES[rule], "reason": reason, "rule": rule,
                "device": link.get("device"), "device_mac": link.get("device_mac"), "client_mac": link.get("client_mac"),
                "key": link["key"], "source": "insight", "site_id": None,
            }

        for link in links:
            k = link["key"]
            rows = recent.get(k, [])  # (ts, down, up, rssi)
            where = link.get("where") or ""
            last = [r for r in rows if r[0] >= now - SUSTAIN_SECONDS - 60]

            if "sustained" in on and len(last) >= 5 and last[-1][0] - last[0][0] >= SUSTAIN_SECONDS * 0.7:
                for i, sub, label in ((1, "-down", "download (to the device)"), (2, "-up", "upload (from the device)")):
                    vals = [r[i] for r in last]
                    if all(v is not None and v >= thr for v in vals):
                        mins = round((last[-1][0] - last[0][0]) / 60) + 5
                        add("sustained", link, f"{where}{fmt_rate(statistics.fmean(vals))} {label} for {mins}+ min "
                            f"(threshold {sustained_mbps:g} Mb/s)", sub)

            if "speed" in on and link.get("kind") == "port":
                sp = float(link.get("speed") or 0)
                if sp and str(link.get("oper") or "").lower() == "up":
                    best = max(self._best_speed.get(k, 0.0), sp)
                    if sp < best:
                        since = self._low_since.setdefault(k, now)
                        if now - since > 86400:  # a day at the lower speed: take it as the new normal
                            best = sp
                            self._low_since.pop(k, None)
                        else:
                            add("speed", link, f"{where}now {fmt_speed(sp)}, was {fmt_speed(best)}: check the cable, "
                                "the device's port or a forced speed setting")
                    else:
                        self._low_since.pop(k, None)
                    self._best_speed[k] = best

            if "errors" in on and link.get("kind") == "port":
                n = int(link.get("new_errors") or 0)
                if n > 0:
                    self._errors_at[k] = (now, n)
                at = self._errors_at.get(k)
                if at and now - at[0] < 3600:
                    add("errors", link, f"{where}{at[1]} new errors or discards at the last counter refresh")

            if "signal" in on and link.get("kind") == "wifi":
                rs = [r[3] for r in rows if r[0] >= now - 1200 and r[3] is not None]
                if len(rs) >= 3 and all(v < WEAK_RSSI for v in rs):
                    add("signal", link, f"{where}{statistics.fmean(rs):.0f} dBm for the last {len(rs) * 5} min or so")

            # ---- learned: the link's own normal for this hour of the day
            if not (on & {"spike", "quiet"}) or k not in profile or (first.get(k) or now) > now - LEARN_DAYS * 86400:
                continue
            hour = time.localtime(now).tm_hour
            same = [(d, u) for ts, d, u in profile[k] if time.localtime(ts).tm_hour == hour and ts < now - 3600]
            if len(same) < 5:
                continue
            base_d = statistics.median(d or 0 for d, _ in same)
            base_u = statistics.median(u or 0 for _, u in same)
            if "spike" in on and len(last) >= 3:
                for i, base, sub, label in ((1, base_d, "-down", "download"), (2, base_u, "-up", "upload")):
                    cur = statistics.fmean(r[i] or 0 for r in last)
                    if cur >= max(SPIKE_FACTOR * base, SPIKE_FLOOR):
                        normal = "normally idle at this hour" if base < IDLE else f"normally {fmt_rate(base)} at this hour"
                        add("spike", link, f"{where}{fmt_rate(cur)} {label} over the last 30 min, {normal}", sub)
            if "quiet" in on:
                two = [r for r in rows if r[0] >= now - 2 * 3600]
                base = base_d + base_u
                if base >= QUIET_BASE and len(two) >= 12:
                    cur = statistics.fmean((r[1] or 0) + (r[2] or 0) for r in two)
                    if cur < QUIET_SHARE * base:
                        add("quiet", link, f"{where}{fmt_rate(cur)} over the last 2 hours, normally {fmt_rate(base)} at this hour")

        dismissed = db.dismissed(now)
        new = []
        for aid, a in found.items():
            old = self.active.get(aid)
            a["id"] = aid
            a["time"] = old["time"] if old else now
            a["acknowledged"] = aid in dismissed
            if not old:
                new.append(a)
        self.active = found
        out = sorted(found.values(), key=lambda a: (a["acknowledged"], a["rank"], -a["time"]))
        return out, new
