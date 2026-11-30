"""Read MAC learning / ARP tables from OmniSwitches over SSH (key or certificate auth)."""

from __future__ import annotations

import asyncio
import importlib
import logging
import re
import sys
from dataclasses import dataclass, field

_LOGGER = logging.getLogger(__name__)

MAC_RE = re.compile(r"\b([0-9a-fA-F]{2}(?:[:-][0-9a-fA-F]{2}){5}|[0-9a-fA-F]{4}\.[0-9a-fA-F]{4}\.[0-9a-fA-F]{4})\b")
IP_RE = re.compile(r"\b(\d{1,3}(?:\.\d{1,3}){3})\b")
PORT_RE = re.compile(r"^\d+/\d+(?:/\d+)?[A-Za-z]?$")
CMD_TIMEOUT = 40
IDLE_TIMEOUT = 8  # interactive shell: this long with no output means the command has finished
PROMPT_RE = re.compile(r"\S+-?[>#] ?$")  # an AOS prompt ("Switch-> ") at the end of what has been read


class SshError(Exception):
    """SSH collection failed."""


@dataclass
class MacEntry:
    mac: str
    port: str
    vlan: str | None = None
    type: str | None = None


@dataclass
class SwitchTables:
    host: str
    macs: list[MacEntry] = field(default_factory=list)
    arp: dict[str, str] = field(default_factory=dict)  # mac -> ip


def norm_mac(value: str | None) -> str | None:
    """Normalise a MAC to AA:BB:CC:DD:EE:FF, or None if it is not a MAC."""
    if not value:
        return None
    hexchars = re.sub(r"[^0-9a-fA-F]", "", value)
    if len(hexchars) != 12 or not MAC_RE.fullmatch(value.strip()):
        return None
    return ":".join(hexchars[i : i + 2] for i in range(0, 12, 2)).upper()


def parse_mac_learning(text: str) -> list[MacEntry]:
    """Parse AOS 8 `show mac-learning` output (column order tolerant)."""
    entries: list[MacEntry] = []
    for line in text.splitlines():
        match = MAC_RE.search(line)
        if not match or line.lstrip().startswith(("Legend", "Mac Address:")):
            continue
        mac = norm_mac(match.group(1))
        if not mac:
            continue
        before = line[: match.start()].split()
        after = line[match.end() :].split()
        if not after:
            continue
        port = after[-1]
        if not PORT_RE.match(port):
            # e.g. "1/1/13," or a description column; pick the last port-shaped token.
            ports = [t for t in after if PORT_RE.match(t.rstrip(","))]
            if not ports:
                continue
            port = ports[-1].rstrip(",")
        vlan = next((t for t in reversed(before) if t.isdigit()), None)
        entries.append(MacEntry(mac=mac, port=port, vlan=vlan, type=after[0].lower()))
    return entries


def parse_arp(text: str) -> dict[str, str]:
    """Parse AOS `show arp` output into {mac: ip}."""
    result: dict[str, str] = {}
    for line in text.splitlines():
        ip = IP_RE.search(line)
        mac = MAC_RE.search(line)
        if ip and mac:
            norm = norm_mac(mac.group(1))
            if norm:
                result.setdefault(norm, ip.group(1))
    return result


async def _run_commands(conn, commands: list[str]) -> list[str]:
    """Run commands via exec channel; fall back to an interactive shell."""
    outputs: list[str] = []
    try:
        for cmd in commands:
            res = await asyncio.wait_for(conn.run(cmd, check=False), CMD_TIMEOUT)
            outputs.append(str(res.stdout or ""))
        if any(MAC_RE.search(o) for o in outputs):
            return outputs
    except Exception as err:  # noqa: BLE001 - exec may be unsupported
        _LOGGER.debug("SSH exec mode failed (%s), trying interactive shell", err)

    # Interactive: wait for the CLI prompt before each command (typed-ahead lines can be lost while AOS starts its
    # shell), and keep everything read so far even when the session never closes by itself.
    proc = await conn.create_process(term_type="vt100", term_size=(250, 1000))
    loop = asyncio.get_running_loop()
    deadline = loop.time() + CMD_TIMEOUT * (len(commands) + 1)
    buf: list[str] = []

    async def until_prompt() -> None:
        start = len("".join(buf))
        while loop.time() < deadline:
            try:
                chunk = await asyncio.wait_for(proc.stdout.read(65536), min(IDLE_TIMEOUT, deadline - loop.time()))
            except asyncio.TimeoutError:
                return  # quiet for a while: take what came
            if not chunk:
                return  # session closed
            buf.append(str(chunk))
            if PROMPT_RE.search("".join(buf)[start:]):
                return

    try:
        await until_prompt()  # banner and first prompt
        for cmd in commands:
            proc.stdin.write(f"{cmd}\n")
            await until_prompt()
        proc.stdin.write("exit\n")
    finally:
        proc.close()
    # AOS has no `echo`, so split the transcript on the echoed command lines.
    return split_transcript("".join(buf), commands)


def split_transcript(text: str, commands: list[str]) -> list[str]:
    """Return the output of each command from an interactive session transcript."""
    starts: list[int] = []
    pos = 0
    for cmd in commands:
        idx = text.find(cmd, pos)
        starts.append(idx)
        if idx >= 0:
            pos = idx + len(cmd)
    outputs = []
    for i, cmd in enumerate(commands):
        if starts[i] < 0:
            outputs.append("")
            continue
        begin = starts[i] + len(cmd)
        later = [s for s in starts[i + 1 :] if s >= 0]
        outputs.append(text[begin : later[0]] if later else text[begin:])
    return outputs


async def fetch_switch_tables(
    host: str,
    username: str,
    key_path: str | None,
    known_hosts: str | None,
    port: int = 22,
    include_arp: bool = True,
) -> SwitchTables:
    """Connect to a switch and read MAC (and optionally ARP) tables."""
    # Imported lazily (HA can load without the package during tests) and in a worker thread: the first import
    # reads files from disk (crypto libraries), which Home Assistant reports as blocking its event loop.
    asyncssh = sys.modules.get("asyncssh") or await asyncio.get_running_loop().run_in_executor(
        None, importlib.import_module, "asyncssh"
    )

    options = {
        "username": username,
        "port": port,
        "known_hosts": known_hosts or None,
        # asyncssh also loads "<key>-cert.pub" alongside the key, for certificate auth.
        "client_keys": [key_path] if key_path else None,
        "connect_timeout": 15,
    }
    commands = ["show mac-learning"] + (["show arp"] if include_arp else [])
    try:
        async with asyncssh.connect(host, **options) as conn:
            outputs = await _run_commands(conn, commands)
    except (OSError, asyncssh.Error, asyncio.TimeoutError) as err:
        raise SshError(f"{host}: {err}") from err

    tables = SwitchTables(host=host, macs=parse_mac_learning(outputs[0]))
    if include_arp and len(outputs) > 1:
        tables.arp = parse_arp(outputs[1])
    if not tables.macs:
        # Say what the switch sent instead (an authorisation error, a prompt, nothing at all), so it can be fixed.
        got = " ".join(outputs[0].split())[:240] if outputs and outputs[0].strip() else "nothing"
        raise SshError(f"{host}: no MAC entries parsed from 'show mac-learning'; the switch replied: {got}")
    return tables
