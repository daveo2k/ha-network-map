"""Unified access (UPAM / UNP) and alerts from Cirrus, shaped for the map. Read-only."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from .mac_table import norm_mac


def _vlan_id(v: Any) -> int | None:
    if isinstance(v, dict):
        v = v.get("vlanId", v.get("vlan", v.get("id")))
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def parse_unps(rows: list[dict]) -> dict[str, dict]:
    """Access Role Profiles -> {name: {"name", "policy_list", "vlans", "status"}}.

    The VLAN an ARP maps to is set per assignment (group, site or device), so all of them are collected.
    """
    out: dict[str, dict] = {}
    for row in rows or []:
        name = row.get("arpName") or row.get("name")
        if not name:
            continue
        vlans: set[int] = set()
        for a in row.get("assignments") or []:
            for v in ((a or {}).get("vlanTunnelMapping") or {}).get("vlans") or []:
                vid = _vlan_id(v)
                if vid:
                    vlans.add(vid)
        in_use = {
            (u or {}).get("deviceGroupId"): [t for t in (u or {}).get("inUseTypes") or [] if t]
            for u in row.get("inUseAssignments") or []
        }
        assigned, assignments = [], []
        for a in row.get("assignments") or []:
            a = a or {}
            if a.get("device"):
                kind, target = "Switch", str(a["device"].get("friendlyName") or a["device"].get("serialNumber") or "?")
            elif a.get("group"):
                kind, target = "AP group", str(a["group"].get("name") or "?")
            elif a.get("site"):
                kind, target = "Site", str(a["site"].get("name") or "?")
            else:
                continue
            assigned.append(f"{kind} {target}")
            m = a.get("vlanTunnelMapping")
            entry = {"kind": kind, "target": target, "status": a.get("configStatus"),
                     "site_id": (a.get("site") or {}).get("id") or (a.get("group") or {}).get("site")}
            if a.get("group"):
                entry["group_id"] = a["group"].get("id")
            if a.get("device"):
                entry["device_mac"] = a["device"].get("macAddress") or a.get("deviceMac")
                entry["device_sn"] = a["device"].get("serialNumber")
            if isinstance(m, dict):
                vids = [v for v in (_vlan_id(x) for x in m.get("vlans") or []) if v]
                mtype = m.get("mappingType") or ""
                entry["mapping"] = mtype or None
                entry["vlans"] = vids
                # On AP groups VLAN "0" (or none) means no mapping: the device stays on its SSID's VLAN.
                entry["ssid_vlan"] = mtype in ("", "Vlan", "NoMapping") and not vids
            if kind == "AP group":
                entry["in_use"] = in_use.get((a.get("group") or {}).get("id"), [])
            assignments.append(entry)
        bw = row.get("bandwidthControl") or {}
        cp = (row.get("captivePortal") or {}).get("captivePortalType")
        out[name] = {
            "name": name,
            "assigned": assigned,
            "assignments": assignments,
            "detailed": bool(row.get("_detailed")),
            "captive_portal": cp if cp and cp != "NONE" else None,
            "bandwidth": {k: bw[k] for k in ("upstreamBandwidth", "downstreamBandwidth") if bw.get(k)} or None,
            "policy_list": (row.get("policyList") or {}).get("name"),
            "vlans": sorted(vlans),
            "seen_vlans": [],
            "status": row.get("configStatus"),
            "clients": 0,
        }
    return out


def _epoch(value: Any) -> float | None:
    """Cirrus timestamps come as epoch seconds, epoch milliseconds or ISO strings."""
    if value in (None, ""):
        return None
    try:
        num = float(value)
        return num / 1000 if num > 1e11 else num
    except (TypeError, ValueError):
        pass
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp()
    except ValueError:
        return None


def parse_sessions(rows: list[dict]) -> dict[str, dict]:
    """UPAM online authentication records -> {MAC: session} (the newest session per MAC)."""
    out: dict[str, dict] = {}
    for r in rows or []:
        mac = norm_mac(r.get("deviceMac"))
        if not mac:
            continue
        s = {
            "unp": r.get("finalAccessRoleProfile") or None,
            "vlan": _vlan_id(r.get("finalDynamicVlanId")),
            "policy": r.get("accessPolicy") or None,
            "auth": " / ".join(x for x in (r.get("authType"), r.get("authMethod")) if x) or None,
            "result": r.get("authResult") or None,
            "network": r.get("networkType") or None,
            "ssid": r.get("ssid") or None,
            "nas_ip": r.get("nasIpAddress") or r.get("nasSourceIp") or None,
            "user": r.get("username") or None,
            "ip": r.get("deviceIpv4") or None,
            "since": _epoch(r.get("sessionStart")),
        }
        old = out.get(mac)
        if old is None or (s["since"] or 0) >= (old["since"] or 0):
            out[mac] = s
    return out


def add_seen_vlans(unps: dict[str, dict], sessions: dict[str, dict]) -> None:
    """Fill in which VLANs each UNP actually put clients on, and how many clients it has now."""
    for s in sessions.values():
        name = s.get("unp")
        if not name:
            continue
        u = unps.setdefault(
            name, {"name": name, "policy_list": None, "vlans": [], "seen_vlans": [], "status": None, "clients": 0}
        )
        u["clients"] += 1
        if s.get("vlan") and s["vlan"] not in u["seen_vlans"]:
            u["seen_vlans"] = sorted([*u["seen_vlans"], s["vlan"]])


SEVERITY_ORDER = {"critical": 0, "major": 1, "high": 1, "minor": 2, "medium": 2, "warning": 3, "low": 3, "info": 4}


def parse_alerts(rows: list[dict]) -> list[dict]:
    """Cirrus alerts -> compact dicts, newest first."""
    out = []
    for r in rows or []:
        aid = r.get("id")
        if not aid:
            continue
        sev = (r.get("severity") or "").lower() or None
        out.append(
            {
                "id": str(aid),
                "severity": sev,
                "rank": SEVERITY_ORDER.get(sev or "", 5),
                "type": r.get("alertType") or r.get("description") or r.get("code"),
                "reason": r.get("reason") or r.get("description"),
                "device": r.get("deviceName") or r.get("friendlyName") or r.get("deviceIp") or r.get("deviceMac"),
                "device_mac": norm_mac(r.get("deviceMac")),
                "client_mac": norm_mac(r.get("staMac")),
                "ssid": r.get("ssid") or None,
                "site_id": r.get("siteId"),
                "site": r.get("siteName"),
                "source": r.get("source"),
                "time": _epoch(r.get("issuedAt") or r.get("createdAt")),
                "acknowledged": bool(r.get("isAcknowledged")),
            }
        )
    out.sort(key=lambda a: -(a["time"] or 0))
    return out


def _dev_group(d: dict) -> tuple[str | None, str | None]:
    """A device's group (id, name), from whichever shape Cirrus used for it."""
    g = d.get("group") or d.get("deviceGroup") or {}
    if isinstance(g, dict) and (g.get("id") or g.get("name")):
        return g.get("id"), g.get("name")
    return d.get("groupId") or d.get("deviceGroupId"), d.get("groupName") or d.get("deviceGroupName")


def ssid_inventory(ssids: list[dict], details: dict[str, dict], groups: list[dict], devices: list[dict],
                   clients: list[dict]) -> dict:
    """Which SSIDs each AP broadcasts and how many clients are on each. An SSID reaches an AP through a SITE,
    DEVICE_GROUP or DEVICE_MAC assignment (from the per-SSID detail); a group's own 'ssids' list is used too,
    so the answer holds if either source is thin. Read-only."""
    aps = [d for d in devices if d.get("deviceFamily") == "AP" and d.get("macAddress")]
    gname = {g.get("id"): g.get("name") for g in groups if g.get("id")}
    group_ssids: dict[str, set[str]] = {}
    for g in groups:
        for s in g.get("ssids") or []:
            n = s.get("name") if isinstance(s, dict) else s
            if g.get("id") and n:
                group_ssids.setdefault(g["id"], set()).add(str(n))
    per_ap_clients: dict[str, dict[str, int]] = {}
    per_ssid_clients: dict[str, int] = {}
    for c in clients:
        ap, essid = norm_mac(c.get("apMac") or c.get("apMacAddress")), c.get("ssid")
        if not essid:
            continue
        per_ssid_clients[essid] = per_ssid_clients.get(essid, 0) + 1
        if ap:
            per_ap_clients.setdefault(ap, {})
            per_ap_clients[ap][essid] = per_ap_clients[ap].get(essid, 0) + 1
    out_ssids, reach = [], {}
    for s in ssids:
        name = s.get("name") or s.get("essid")
        if not name:
            continue
        det = details.get(name) or {}
        assigns = []
        for a in det.get("assignments") or []:
            mode = a.get("mode") or ""
            g = a.get("group") or {}
            row = {"mode": mode, "group": g.get("name") or gname.get(g.get("id")), "group_id": g.get("id"),
                   "site": (a.get("site") or {}).get("name"), "site_id": (a.get("site") or {}).get("id"),
                   "macs": [norm_mac(m) for m in a.get("deviceMacs") or [] if norm_mac(m)]}
            assigns.append(row)
        hit = set()
        for ap in aps:
            mac, (gid, _) = norm_mac(ap["macAddress"]), _dev_group(ap)
            site = (ap.get("site") or {}).get("id")
            for a in assigns:
                if (a["mode"] == "SITE" and a["site_id"] and a["site_id"] == site) or \
                   (a["mode"] == "DEVICE_GROUP" and gid and a["group_id"] == gid) or \
                   (a["mode"] == "DEVICE_MAC" and mac in a["macs"]):
                    hit.add(mac)
            if gid and name in group_ssids.get(gid, ()):
                hit.add(mac)
        reach[name] = hit
        sec = s.get("encryptionType")
        out_ssids.append({"name": name, "essid": s.get("essid") or name, "enabled": s.get("enableSSID"),
                          "hidden": s.get("hideSSID"), "bands": s.get("allowBand"), "security": sec,
                          "unp": (s.get("accessRoleProfile") or {}).get("arpName"), "assignments": assigns,
                          "aps": len(hit), "clients": per_ssid_clients.get(s.get("essid") or name, 0)})
    out_aps = []
    for ap in aps:
        mac = norm_mac(ap["macAddress"])
        gid, gn = _dev_group(ap)
        broadcasting = [s for s in out_ssids if mac in reach.get(s["name"], ()) and s["enabled"] is not False]
        out_aps.append({"name": ap.get("name") or ap.get("friendlyName") or mac, "mac": mac, "model": ap.get("modelName"),
                        "group": gn or gname.get(gid), "group_known": bool(gid),
                        "ssids": [{"name": s["name"], "essid": s["essid"], "bands": s["bands"], "hidden": s["hidden"],
                                   "clients": (per_ap_clients.get(mac) or {}).get(s["essid"], 0)} for s in broadcasting],
                        "clients": sum((per_ap_clients.get(mac) or {}).values())})
    return {"ssids": out_ssids, "aps": out_aps}
