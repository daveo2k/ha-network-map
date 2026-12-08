"""Switch port counters read straight from the switch over SNMPv3 (read-only).

Cirrus only offers 32-bit octet counters, refreshed about every ten minutes. Polled locally, the switch gives the
64-bit counters (IF-MIB ifXTable) on our own schedule, plus unicast / multicast / broadcast packet counts, so a
port's traffic can be told apart from the broadcast every port in the VLAN receives.

Rows come back in the same shape as Cirrus's interface list (ifName, ifIndex, ifSpeed, ifOperStatus, ifInOctets,
ifOutOctets, errors, discards) so the coordinator works out rates the same way for both sources.
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import Any

_LOGGER = logging.getLogger(__name__)

# IF-MIB columns: ifTable 1.3.6.1.2.1.2.2.1.x, ifXTable 1.3.6.1.2.1.31.1.1.1.x
COLUMNS: dict[str, str] = {
    "ifName": "1.3.6.1.2.1.31.1.1.1.1",
    "ifDescr": "1.3.6.1.2.1.2.2.1.2",
    "ifAlias": "1.3.6.1.2.1.31.1.1.1.18",  # the port's alias (AOS: interfaces 1/1/x alias "...")
    "ifHighSpeed": "1.3.6.1.2.1.31.1.1.1.15",  # Mb/s
    "ifOperStatus": "1.3.6.1.2.1.2.2.1.8",
    "ifInOctets": "1.3.6.1.2.1.31.1.1.1.6",  # ifHCInOctets
    "ifOutOctets": "1.3.6.1.2.1.31.1.1.1.10",  # ifHCOutOctets
    "ifInUcastPkts": "1.3.6.1.2.1.31.1.1.1.7",
    "ifInMulticastPkts": "1.3.6.1.2.1.31.1.1.1.8",
    "ifInBroadcastPkts": "1.3.6.1.2.1.31.1.1.1.9",
    "ifOutUcastPkts": "1.3.6.1.2.1.31.1.1.1.11",
    "ifOutMulticastPkts": "1.3.6.1.2.1.31.1.1.1.12",
    "ifOutBroadcastPkts": "1.3.6.1.2.1.31.1.1.1.13",
    "ifInDiscards": "1.3.6.1.2.1.2.2.1.13",
    "ifInErrors": "1.3.6.1.2.1.2.2.1.14",
    "ifOutDiscards": "1.3.6.1.2.1.2.2.1.19",
    "ifOutErrors": "1.3.6.1.2.1.2.2.1.20",
}
# Front-panel ports are named chassis/slot/port, as Cirrus names them ("1/1/13"); AOS puts that at the end of
# ifDescr ("Alcatel-Lucent OS6860 GNI 1/1/13"). VLAN, loopback and management interfaces have no such name.
PORT_NAME = re.compile(r"(\d+/\d+/\d+[A-Za-z]?)$")
OPER = {1: "up", 2: "down", 3: "testing", 5: "dormant", 6: "notPresent", 7: "lowerLayerDown"}

GROUP = 4  # columns per GETBULK
MAX_REPS = 12  # rows per column per GETBULK: 4 x 12 values stay well inside one 1500-byte packet

AUTH_PROTOCOLS = ("sha", "sha256", "sha512")
PRIV_PROTOCOLS = ("aes", "aes192", "aes256", "aes192b", "aes256b")  # b = Blumenthal key extension (Cisco style)



class SnmpError(Exception):
    """The switch could not be read over SNMP."""

class SnmpPrivacyError(SnmpError):
    """Authenticated, but nothing came back: the switch could not decrypt the request."""


_engine: Any = None


async def _get_engine(hass) -> Any:
    """One SNMP engine for the integration, made off the event loop (pysnmp reads files when it starts)."""
    global _engine  # noqa: PLW0603
    if _engine is None:
        from pysnmp.hlapi.v3arch.asyncio import SnmpEngine

        _engine = await hass.async_add_executor_job(SnmpEngine)
    return _engine


def _auth(user: str, auth_key: str, priv_key: str, auth_proto: str, priv_proto: str):
    from pysnmp.hlapi.v3arch import asyncio as h

    auth = {
        "sha": h.usmHMACSHAAuthProtocol,
        "sha256": h.usmHMAC192SHA256AuthProtocol,
        "sha512": h.usmHMAC384SHA512AuthProtocol,
    }.get(auth_proto, h.usmHMACSHAAuthProtocol)
    priv = {
        "aes": h.usmAesCfb128Protocol, "aes192": h.usmAesCfb192Protocol, "aes256": h.usmAesCfb256Protocol,
        "aes192b": h.usmAesBlumenthalCfb192Protocol, "aes256b": h.usmAesBlumenthalCfb256Protocol,
    }.get(priv_proto, h.usmAesCfb128Protocol)
    if priv_key is None:  # authentication only, no privacy
        return h.UsmUserData(user, authKey=auth_key, authProtocol=auth)
    return h.UsmUserData(user, authKey=auth_key, privKey=priv_key, authProtocol=auth, privProtocol=priv)


async def fetch_interfaces(
    hass,
    host: str,
    user: str,
    auth_key: str,
    priv_key: str,
    *,
    port: int = 161,
    auth_proto: str = "sha",
    priv_proto: str = "aes",
    timeout: float = 3.0,
) -> list[dict]:
    """Every interface of one switch with its 64-bit counters. Raises SnmpError."""
    from pysnmp.hlapi.v3arch import asyncio as h

    if not (host and user and auth_key and priv_key):
        raise SnmpError("SNMP user, both passwords and an address are needed")
    engine = await _get_engine(hass)
    try:
        target = await h.UdpTransportTarget.create((host, int(port)), timeout=timeout, retries=1)
    except Exception as err:  # noqa: BLE001
        raise SnmpError(f"{host}: {err}") from err
    auth = _auth(user, auth_key, priv_key, auth_proto, priv_proto)

    # One tiny request first. A wrong user or authentication passphrase gets an answer (unknown user / wrong
    # digest); a privacy (encryption) mismatch gets none: the switch drops what it cannot decrypt, unlogged.
    err_ind, err_stat, _, _ = await h.get_cmd(
        engine, auth, target, h.ContextData(), h.ObjectType(h.ObjectIdentity("1.3.6.1.2.1.1.3.0")), lookupMib=False
    )
    if err_ind:
        msg = str(err_ind)
        if any(w in msg.lower() for w in ("timeout", "cipher", "decrypt")):
            raise SnmpPrivacyError(
                f"{host}: no answer once authenticated. The user and authentication passphrase look right "
                "(a wrong one is refused), so check the privacy passphrase and type (AES vs AES-256)"
            )
        raise SnmpError(f"{host}: {msg}")
    if err_stat:
        raise SnmpError(f"{host}: {err_stat.prettyPrint()}")

    names = list(COLUMNS)
    prefixes = {n: COLUMNS[n] + "." for n in names}
    values: dict[str, dict[int, Any]] = {n: {} for n in names}
    taken_at = time.time()
    # A few columns at a time, so each answer fits a single packet: some switches silently drop a reply that
    # would not fit, which looks exactly like no answer at all.
    for start in range(0, len(names), GROUP):
        group = names[start:start + GROUP]
        cursor: dict[str, str | None] = {n: COLUMNS[n] for n in group}
        reps = MAX_REPS
        for _ in range(500):  # guards a misbehaving agent; a 54-port switch needs ~6 rounds per group
            active = [n for n in group if cursor[n] is not None]
            if not active:
                break
            err_ind, err_stat, _, binds = await h.bulk_cmd(
                engine, auth, target, h.ContextData(), 0, reps,
                *(h.ObjectType(h.ObjectIdentity(cursor[n])) for n in active),
                lookupMib=False,
            )
            too_big = bool(err_stat) and "toobig" in err_stat.prettyPrint().lower()
            if (err_ind and "timeout" in str(err_ind).lower()) or too_big:
                if reps > 1:
                    reps = max(1, reps // 3)  # ask for less and try that request again
                    continue
            if err_ind:
                raise SnmpError(f"{host}: {err_ind}")
            if err_stat:
                raise SnmpError(f"{host}: {err_stat.prettyPrint()}")
            if not binds:
                break
            moved = dict.fromkeys(active, False)
            # GETBULK answers row by row: binds[i] belongs to column active[i % len(active)].
            for i, (oid, val) in enumerate(binds):
                n = active[i % len(active)]
                if cursor[n] is None:
                    continue
                o = str(oid)
                if not o.startswith(prefixes[n]) or val.__class__.__name__ in ("EndOfMibView", "NoSuchObject", "NoSuchInstance"):
                    cursor[n] = None
                    continue
                try:
                    idx = int(o.rsplit(".", 1)[1])
                except ValueError:
                    cursor[n] = None
                    continue
                values[n][idx] = val
                cursor[n] = o
                moved[n] = True
            for n, m in moved.items():
                if not m:
                    cursor[n] = None
    rows: list[dict] = []
    for idx in sorted(set(values["ifName"]) | set(values["ifDescr"])):
        name = next((m.group(1) for v in (values["ifName"].get(idx), values["ifDescr"].get(idx))
                     if v is not None and (m := PORT_NAME.search(str(v).strip()))), None)
        if not name:
            continue
        row: dict[str, Any] = {"ifIndex": idx, "ifName": name, "_ts": taken_at, "_bits": 64, "source": "snmp"}
        alias = values["ifAlias"].get(idx)
        if alias is not None and str(alias).strip():
            row["ifAlias"] = str(alias).strip()
        for n in names[3:]:
            v = values[n].get(idx)
            if v is None:
                continue
            try:
                row[n] = int(v)
            except (TypeError, ValueError):
                continue
        if "ifHighSpeed" in row:
            row["ifSpeed"] = row.pop("ifHighSpeed") * 1_000_000
        if "ifOperStatus" in row:
            row["ifOperStatus"] = OPER.get(row["ifOperStatus"], str(row["ifOperStatus"]))
        rows.append(row)
    if not rows:
        raise SnmpError(f"{host}: the switch answered but listed no interfaces")
    return rows


async def _probe(hass, host: str, port: int, auth) -> str:
    """One small GET; returns "" when it answered, else the error text."""
    from pysnmp.hlapi.v3arch import asyncio as h

    engine = await _get_engine(hass)
    target = await h.UdpTransportTarget.create((host, int(port)), timeout=2.0, retries=0)
    err_ind, err_stat, _, _ = await h.get_cmd(
        engine, auth, target, h.ContextData(), h.ObjectType(h.ObjectIdentity("1.3.6.1.2.1.1.3.0")), lookupMib=False
    )
    return str(err_ind or (err_stat.prettyPrint() if err_stat else ""))


async def find_privacy(hass, host: str, user: str, auth_key: str, priv_key: str, *, port: int = 161,
                       auth_proto: str = "sha") -> tuple[str | None, str]:
    """After a privacy mismatch: try every AES variant. Returns (the one that works or None, a note on what was
    learnt). The authentication passphrase is checked on its own first: a request without privacy is refused
    with "unsupported security level" only once the passphrase is right."""
    note = await _probe(hass, host, port, _auth(user, auth_key, None, auth_proto, "aes"))
    auth_ok = "unsupported" in note.lower() or note == ""
    for proto in PRIV_PROTOCOLS:
        if not await _probe(hass, host, port, _auth(user, auth_key, priv_key, auth_proto, proto)):
            return proto, ""
    if auth_ok:
        return None, ("the user and authentication passphrase are right (checked without privacy), but no AES "
                      "type works with this privacy passphrase, so the privacy passphrase is the likely problem")
    return None, f"a request without privacy got: {note or 'no answer'}"


async def fetch_many(hass, targets: dict[str, str], opts: dict) -> dict[str, list[dict] | Exception]:
    """{serial: host} -> {serial: rows or the error}, all switches at once."""

    async def one(host: str):
        return await fetch_interfaces(
            hass, host, opts["user"], opts["auth_key"], opts["priv_key"],
            port=opts.get("port", 161), auth_proto=opts.get("auth_proto", "sha"), priv_proto=opts.get("priv_proto", "aes"),
        )

    results = await asyncio.gather(*(one(h) for h in targets.values()), return_exceptions=True)
    return dict(zip(targets, results))
