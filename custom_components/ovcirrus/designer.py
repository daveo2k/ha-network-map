"""UNP designer: describe a UNP (name, VLAN, where it applies, access rules) and see the Cirrus requests it takes.

PREVIEW ONLY. Nothing here talks to Cirrus. It turns a friendly design into the requests the Cirrus API documents
(unified policies -> a policy list -> the Access Role Profile with its assignments) and checks them against what
the integration already knows, so the result can be read before any write step exists.

The request shapes follow Cirrus's published OpenAPI spec, corrected against a unified policy built by hand in
Cirrus (action under "qos" with DROP/ACCEPT, YES/IGNORE option flags, port ranges as "22:22"). Policy lists and
the UNP that uses one are still to be confirmed against a hand-built example before anything is sent.
"""

from __future__ import annotations

import ipaddress
import re
from typing import Any

# ---------------------------------------------------------------- services
# Well-known services with their registered ports (IANA service name and port registry, plus vendor docs for
# smart-home protocols). proto: TCP, UDP, TCP/UDP or ICMP. ports: "22", "67-68" or "80,443".
SERVICES: list[dict] = [
    {"id": s[0], "name": s[1], "proto": s[2], "ports": s[3], "group": s[4]}
    for s in [
        # Essentials
        ("dns", "DNS", "TCP/UDP", "53", "Essentials"),
        ("dhcp", "DHCP (to the server)", "UDP", "67", "Essentials"),
        ("ntp", "NTP (time)", "UDP", "123", "Essentials"),
        ("icmp", "Ping (ICMP)", "ICMP", "", "Essentials"),
        ("mdns", "mDNS / Bonjour", "UDP", "5353", "Essentials"),
        ("ssdp", "SSDP / UPnP discovery", "UDP", "1900", "Essentials"),
        ("dot", "DNS over TLS", "TCP", "853", "Essentials"),
        # Web
        ("http", "HTTP", "TCP", "80", "Web"),
        ("https", "HTTPS", "TCP", "443", "Web"),
        ("quic", "HTTPS over QUIC (HTTP/3)", "UDP", "443", "Web"),
        ("http-alt", "HTTP alternate", "TCP", "8080", "Web"),
        ("https-alt", "HTTPS alternate", "TCP", "8443", "Web"),
        # Remote access & files
        ("ssh", "SSH / SFTP", "TCP", "22", "Remote access & files"),
        ("telnet", "Telnet", "TCP", "23", "Remote access & files"),
        ("ftp", "FTP", "TCP", "21", "Remote access & files"),
        ("tftp", "TFTP", "UDP", "69", "Remote access & files"),
        ("rdp", "Remote Desktop (RDP)", "TCP/UDP", "3389", "Remote access & files"),
        ("vnc", "VNC", "TCP", "5900", "Remote access & files"),
        ("smb", "Windows file sharing (SMB)", "TCP", "445", "Remote access & files"),
        ("netbios", "NetBIOS", "UDP", "137-138", "Remote access & files"),
        ("afp", "Apple file sharing (AFP)", "TCP", "548", "Remote access & files"),
        ("nfs", "NFS", "TCP/UDP", "2049", "Remote access & files"),
        ("rsync", "rsync", "TCP", "873", "Remote access & files"),
        # Mail
        ("smtp", "SMTP", "TCP", "25", "Mail"),
        ("submission", "Mail submission", "TCP", "587", "Mail"),
        ("smtps", "SMTP over TLS", "TCP", "465", "Mail"),
        ("imaps", "IMAP over TLS", "TCP", "993", "Mail"),
        ("pop3s", "POP3 over TLS", "TCP", "995", "Mail"),
        # VPN
        ("wireguard", "WireGuard", "UDP", "51820", "VPN"),
        ("openvpn", "OpenVPN", "UDP", "1194", "VPN"),
        ("ipsec", "IPsec (IKE + NAT-T)", "UDP", "500,4500", "VPN"),
        # Smart home
        ("ha", "Home Assistant", "TCP", "8123", "Smart home"),
        ("mqtt", "MQTT", "TCP", "1883", "Smart home"),
        ("mqtts", "MQTT over TLS", "TCP", "8883", "Smart home"),
        ("esphome", "ESPHome native API", "TCP", "6053", "Smart home"),
        ("homekit", "HomeKit (HAP)", "TCP", "51827", "Smart home"),
        ("matter", "Matter", "UDP", "5540", "Smart home"),
        ("coap", "CoAP", "UDP", "5683", "Smart home"),
        ("hue", "Philips Hue bridge", "TCP", "80,443", "Smart home"),
        ("tuya", "Tuya local", "TCP", "6668", "Smart home"),
        ("tuya-disc", "Tuya discovery", "UDP", "6666-6667", "Smart home"),
        ("kasa", "TP-Link Kasa / Tapo local", "TCP", "9999", "Smart home"),
        ("modbus", "Modbus TCP", "TCP", "502", "Smart home"),
        # Media
        ("airplay", "AirPlay", "TCP", "7000,7100", "Media"),
        ("cast", "Chromecast / Google Cast", "TCP", "8008-8009", "Media"),
        ("sonos", "Sonos", "TCP", "1400", "Media"),
        ("spotify", "Spotify Connect", "TCP", "4070", "Media"),
        ("plex", "Plex", "TCP", "32400", "Media"),
        ("rtsp", "RTSP (camera streams)", "TCP", "554", "Media"),
        ("onvif", "ONVIF (camera control)", "TCP", "2020", "Media"),
        ("sip", "SIP (VoIP)", "TCP/UDP", "5060", "Media"),
        ("rtp", "RTP (VoIP audio)", "UDP", "10000-20000", "Media"),
        # Printing
        ("ipp", "IPP printing", "TCP", "631", "Printing"),
        ("jetdirect", "Raw printing (JetDirect)", "TCP", "9100", "Printing"),
        ("lpd", "LPD printing", "TCP", "515", "Printing"),
        # Network management
        ("snmp", "SNMP", "UDP", "161", "Network management"),
        ("snmp-trap", "SNMP traps", "UDP", "162", "Network management"),
        ("syslog", "Syslog", "UDP", "514", "Network management"),
        ("radius", "RADIUS", "UDP", "1812-1813", "Network management"),
        ("ldap", "LDAP", "TCP", "389", "Network management"),
        ("ldaps", "LDAP over TLS", "TCP", "636", "Network management"),
        ("kerberos", "Kerberos", "TCP/UDP", "88", "Network management"),
        ("unifi-inform", "UniFi device inform", "TCP", "8080", "Network management"),
        ("unifi-stun", "UniFi STUN", "UDP", "3478", "Network management"),
        # Databases
        ("mysql", "MySQL / MariaDB", "TCP", "3306", "Databases"),
        ("postgres", "PostgreSQL", "TCP", "5432", "Databases"),
        ("mssql", "Microsoft SQL Server", "TCP", "1433", "Databases"),
        ("redis", "Redis", "TCP", "6379", "Databases"),
        ("mongodb", "MongoDB", "TCP", "27017", "Databases"),
        ("influxdb", "InfluxDB", "TCP", "8086", "Databases"),
        # Games & other
        ("xbox", "Xbox Live", "UDP", "3074", "Games"),
        ("psn", "PlayStation Network", "TCP", "3478-3480", "Games"),
        ("steam", "Steam", "UDP", "27000-27100", "Games"),
    ]
]
SERVICE_BY_ID = {s["id"]: s for s in SERVICES}

PRIVATE_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16"]
PRIVATE_GROUP = "Private-ranges"  # the Cirrus IP group the designer creates when none holds exactly PRIVATE_RANGES


def group_cidrs(group: dict) -> set[str]:
    """A Cirrus IP group's ranges as CIDRs. Cirrus reads them back as {ip: mask}; writes take a list."""
    ips = group.get("ips") if isinstance(group, dict) else None
    items = ips.items() if isinstance(ips, dict) else ((x, None) for x in ips or [])
    out: set[str] = set()
    for ip, mask in items:
        try:
            out.add(str(ipaddress.ip_network(f"{ip}/{mask}" if mask else str(ip), strict=False)))
        except ValueError:
            continue
    return out


def private_group(groups: list[dict]) -> tuple[dict, bool]:
    """(the IP group to use for 'local addresses', whether it has to be created). An existing NETWORK group
    holding exactly the private ranges is reused; otherwise a new one is named, avoiding names already taken."""
    want = set(PRIVATE_RANGES)
    for g in groups or []:
        if isinstance(g, dict) and (g.get("type") or "NETWORK") == "NETWORK" and group_cidrs(g) == want:
            return g, False
    taken = {str(g.get("name") or "").lower() for g in groups or [] if isinstance(g, dict)}
    name, k = PRIVATE_GROUP, 2
    while name.lower() in taken:
        name, k = f"{PRIVATE_GROUP}-{k}", k + 1
    return {"name": name, "type": "NETWORK", "ips": list(PRIVATE_RANGES)}, True


def _group_ref(group: dict) -> dict:
    """How a policy names an IP group: the group as Cirrus reads it back (id once it exists)."""
    return {k: group[k] for k in ("id", "name", "type", "ips") if k in group}


# ---------------------------------------------------------------- service groups
# Cirrus builds them in three layers, all confirmed live (2026-12-04): a service port (a port number), a policy
# service (one protocol + one destination service port, unique name), and a service group (a named list of
# policy services, TCP and UDP mixed). A group member must be an existing policy service: Cirrus looks it up by
# name and refuses a port given directly. A rule names the group in l4Services.serviceGroup (type USE_EXISTING).
SG_PREFIX = "sg:"


def _sp_key(sp: Any) -> tuple[str, int, int] | None:
    """A service port (as Cirrus reads it back) -> (protocol, start, end)."""
    if not isinstance(sp, dict):
        return None
    try:
        a = int(sp["startPort"])
        b = int(sp.get("endPort") or a)
    except (KeyError, TypeError, ValueError):
        return None
    return str(sp.get("protocol") or "").upper(), a, b


def _ps_key(ps: Any) -> tuple[str, int, int] | None:
    """A policy service that matches one destination port range only -> (protocol, start, end); else None."""
    if not isinstance(ps, dict) or ps.get("srcServicePort"):
        return None
    return _sp_key(ps.get("dstServicePort"))


def sg_members(group: Any) -> list[tuple[str, int, int]]:
    """A Cirrus service group's members as (protocol, start, end), in its order."""
    g = group if isinstance(group, dict) else {}
    rows = g.get("services") or (g.get("data") or {}).get("services") or []
    out = []
    for m in rows:
        k = _ps_key((m or {}).get("service") or m)
        if k and k not in out:
            out.append(k)
    return out


def ports_text(keys: list[tuple[str, int, int]]) -> str:
    """[(TCP,80,80),(TCP,443,443),(UDP,53,53)] -> 'TCP 80, 443; UDP 53'."""
    by: dict[str, list[str]] = {}
    for p, a, b in keys:
        by.setdefault(p, []).append(str(a) if a == b else f"{a}-{b}")
    return "; ".join(f"{p} {', '.join(v)}" for p, v in by.items())


def sg_catalogue(groups: list[dict] | None) -> list[dict]:
    """Cirrus's service groups as designer services (id 'sg:<name>'), for the rule picker."""
    return [{"id": SG_PREFIX + g["name"], "name": g["name"], "proto": "GROUP", "ports": ports_text(sg_members(g)),
             "group": "Cirrus service groups", "in_cirrus": True}
            for g in groups or [] if isinstance(g, dict) and g.get("name")]

# Starting points; each fills the rule list, which can then be edited.
TEMPLATES: list[dict] = [
    {
        "id": "guest",
        "name": "Guest: internet only",
        "description": "Addresses, DNS and the web; nothing local.",
        "rules": [
            {"action": "allow", "service": "dhcp", "dest": {"kind": "any"}},
            {"action": "allow", "service": "dns", "dest": {"kind": "gateway"}},
            {"action": "allow", "service": "ntp", "dest": {"kind": "internet"}},
            {"action": "block", "service": "any", "dest": {"kind": "local"}},
            {"action": "allow", "service": "any", "dest": {"kind": "internet"}},
        ],
    },
    {
        "id": "iot",
        "name": "IoT: Home Assistant + internet basics",
        "description": "Talks to Home Assistant, gets time and DNS; nothing else local.",
        "rules": [
            {"action": "allow", "service": "dhcp", "dest": {"kind": "any"}},
            {"action": "allow", "service": "dns", "dest": {"kind": "gateway"}},
            {"action": "allow", "service": "ntp", "dest": {"kind": "internet"}},
            {"action": "allow", "service": "any", "dest": {"kind": "ha"}},
            {"action": "allow", "service": "https", "dest": {"kind": "internet"}},
        ],
    },
    {
        "id": "isolated",
        "name": "Isolated: internet only, no local devices",
        "description": "Like guest but with no local DNS (uses the internet).",
        "rules": [
            {"action": "allow", "service": "dhcp", "dest": {"kind": "any"}},
            {"action": "block", "service": "any", "dest": {"kind": "local"}},
            {"action": "allow", "service": "any", "dest": {"kind": "internet"}},
        ],
    },
    {"id": "open", "name": "No rules (VLAN only)", "description": "Today's behaviour: the gateway firewall decides.", "rules": []},
]

DEST_KINDS = {
    "any": "anywhere",
    "internet": "the internet (not local addresses)",
    "local": "any local address",
    "gateway": "the gateway",
    "ha": "Home Assistant",
    "network": "a network",
    "cidr": "an address or range",
}

# Cirrus's built-in service ports (Unified Access > Policy groups > Service ports), as read from Cirrus on
# 2026-11-25. Used when the live list can't be read; the live list also includes ports the user added.
CIRRUS_DEFAULT_PORTS: list[dict] = [
    {"protocol": p, "name": n, "startPort": a, "endPort": None}
    for p, n, a in [
        ("TCP", "IRC (6666)", 6666), ("TCP", "NNTP (119)", 119), ("TCP", "IPX (213)", 213), ("TCP", "IRC (6668)", 6668),
        ("TCP", "NNTP-SSL (563)", 563), ("TCP", "Lotus ccmail (3264)", 3264), ("TCP", "Finger (79)", 79),
        ("TCP", "WinFrame-ICA (1494)", 1494), ("TCP", "America On-Line (5190)", 5190), ("TCP", "POP2 (109)", 109),
        ("TCP", "Lotus Notes (1352)", 1352), ("TCP", "Gnutella Service (6346)", 6346), ("TCP", "News (2009)", 2009),
        ("TCP", "BGP (179)", 179), ("TCP", "NetBIOS Session Service (139)", 139), ("TCP", "IMAP (143)", 143),
        ("TCP", "Microsoft SQL Server 6.0 (1433)", 1433), ("TCP", "Oracle SQL Net (1525)", 1525), ("TCP", "IRC (6667)", 6667),
        ("TCP", "TELNET (23)", 23), ("TCP", "IRC (6669)", 6669), ("TCP", "LDAP (389)", 389), ("TCP", "Kerberos (750)", 750),
        ("TCP", "Oracle SQL Net (1521)", 1521), ("TCP", "HTTP (80)", 80), ("TCP", "HylaFAX (4559)", 4559), ("TCP", "SMTP (25)", 25),
        ("TCP", "LDAP-SSL (636)", 636), ("TCP", "Napster (8875)", 8875), ("TCP", "NetBIOS Name Service (137)", 137),
        ("TCP", "HTTP-alt (8080)", 8080), ("TCP", "Ident (113)", 113), ("TCP", "POP3 over SSL (995)", 995), ("TCP", "IRC (6665)", 6665),
        ("TCP", "POP3 (110)", 110), ("TCP", "NetBIOS Datagram Service (138)", 138), ("TCP", "SMTP over SSL (465)", 465),
        ("TCP", "DNS (53)", 53), ("TCP", "VDOLive (7000)", 7000), ("TCP", "Novell Netware (396)", 396), ("TCP", "FTP (21)", 21),
        ("TCP", "Real Time Streaming Protocol (554)", 554), ("TCP", "HTTP-SSL (443)", 443), ("TCP", "Gnutella Router (6347)", 6347),
        ("UDP", "NetBIOS Datagram (138)", 138), ("UDP", "StreamWorks (1558)", 1558), ("UDP", "NetBIOS Name Service (137)", 137),
        ("UDP", "Bootp client (68)", 68), ("UDP", "SNMP Trap (162)", 162), ("UDP", "NetBIOS Session (139)", 139),
        ("UDP", "RADIUS (1812)", 1812), ("UDP", "DNS (53)", 53), ("UDP", "RIP Routing Information Protocol (520)", 520),
        ("UDP", "InterNet Phone (22555)", 22555), ("UDP", "Bootp server (67)", 67), ("UDP", "TFTP (69)", 69),
        ("UDP", "RADIUS Accounting (1813)", 1813), ("UDP", "NTP Network Time protocol (123)", 123), ("UDP", "TACACS (49)", 49),
        ("UDP", "SNMP (161)", 161),
    ]
]
IN_CIRRUS = "In Cirrus"
MORE_CIRRUS = "More Cirrus services"
NEW_SUFFIX = " (added to Cirrus when used)"


def _port_index(ports: list[dict]) -> dict[tuple[str, int, int], str]:
    """(protocol, start, end) -> Cirrus service port name."""
    out: dict[tuple[str, int, int], str] = {}
    for p in ports or []:
        try:
            a = int(p["startPort"])
            b = int(p.get("endPort") or a)
        except (KeyError, TypeError, ValueError):
            continue
        out.setdefault((str(p.get("protocol") or "").upper(), a, b), p.get("name") or f"{a}")
    return out


def _parts(svc: dict) -> list[tuple[str, int, int]]:
    protos = ["TCP", "UDP"] if svc["proto"] == "TCP/UDP" else [svc["proto"]] if svc["proto"] in ("TCP", "UDP") else []
    return [(p, a, b) for p in protos for a, b in (_ports(svc["ports"]) or [])]


def catalogue(ports: list[dict]) -> list[dict]:
    """The designer's service list: Cirrus's own service ports first (our friendly entries when every port they
    need already exists in Cirrus, then the rest of Cirrus's list), then our entries that would add new ports."""
    idx = _port_index(ports)
    used: set[tuple[str, int, int]] = set()
    have, new = [], []
    for s in SERVICES:
        parts = _parts(s)
        missing = [p for p in parts if p not in idx]
        if s["proto"] == "ICMP" or not missing:
            used.update(parts)
            have.append({**s, "group": IN_CIRRUS, "in_cirrus": True, "cirrus_names": [idx[p] for p in parts]})
        else:
            new.append({**s, "group": s["group"] + NEW_SUFFIX, "in_cirrus": False,
                        "adds": [f"{p} {a}" if a == b else f"{p} {a}-{b}" for p, a, b in missing]})
    more = []
    for (proto, a, b), pname in idx.items():
        if (proto, a, b) in used:
            continue
        more.append({"id": f"cp:{proto}:{a}-{b}", "name": re.sub(r"\s*\([\d\-]+\)$", "", pname) or pname, "proto": proto,
                     "ports": str(a) if a == b else f"{a}-{b}", "group": MORE_CIRRUS, "in_cirrus": True, "cirrus_names": [pname]})
    more.sort(key=lambda x: x["name"].lower())
    return have + more + new


NAME_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")
NAME_MAX = 32  # Cirrus doesn't publish a limit for UNP names; AOS names are kept short to be safe
POLICY_NAME_MAX = 22  # Cirrus refuses longer policy names ("Max length of policy name is: 22"); lists kept to it too


def _policy_name(unp: str, n: int, slug: str) -> str:
    """'<unp>-NN-<slug>' within 22 characters: the number always stays (it keeps the names unique), the service
    part is shortened first, then the UNP part."""
    num = f"-{n:02d}"
    base = unp[: POLICY_NAME_MAX - len(num)]
    return (base + num + ("-" + slug)[: POLICY_NAME_MAX - len(base) - len(num)]).rstrip("-")


def list_name(unp: str) -> str:
    return f"{unp[: POLICY_NAME_MAX - 6]}-rules"


def service_search(iana: dict[str, str], query: str, limit: int = 25, services: list[dict] | None = None) -> list[dict]:
    """Catalogue entries (Cirrus's and ours) plus IANA registry ports matching a name or port number."""
    q = (query or "").strip().lower()
    if not q:
        return []
    def rank(name: str, ports: str) -> int:
        n = name.lower()
        return 0 if q == ports or n == q else 1 if n.startswith(q) else 2 if re.search(rf"\b{re.escape(q)}", n) else 3

    out = sorted((s for s in (services or SERVICES) if q in s["name"].lower() or q == s["ports"] or q in s["id"]),
                 key=lambda s: rank(s["name"], s["ports"]))
    hits = []
    for port, name in iana.items():
        if (q == port or q in (name or "").lower()) and not any(s["ports"] == port for s in out):
            hits.append({"id": f"iana:{port}", "name": f"{name} (IANA)", "proto": "TCP", "ports": port, "group": "IANA registry", "in_cirrus": False})
    hits.sort(key=lambda h: (rank(h["name"][:-7], h["ports"]), int(h["ports"])))
    return (out + hits)[:limit]


def _ports(text: str) -> list[tuple[int, int]] | None:
    """'80,443' / '67-68' / '22' -> [(80,80),(443,443)] ; None when invalid."""
    out = []
    for part in str(text or "").replace(" ", "").split(","):
        if not part:
            continue
        m = re.fullmatch(r"(\d{1,5})(?:-(\d{1,5}))?", part)
        if not m:
            return None
        a, b = int(m.group(1)), int(m.group(2) or m.group(1))
        if not (1 <= a <= b <= 65535):
            return None
        out.append((a, b))
    return out


def _service(rule: dict, iana: dict[str, str], extra: dict[str, dict] | None = None) -> dict | None:
    sid = rule.get("service") or "any"
    if sid == "any":
        return {"id": "any", "name": "anything", "proto": "", "ports": ""}
    if sid == "custom":
        c = rule.get("custom") or {}
        proto = str(c.get("proto") or "TCP").upper()
        return {"id": "custom", "name": c.get("name") or "", "proto": proto, "ports": str(c.get("ports") or "")}
    if sid.startswith("iana:"):
        port = sid[5:]
        proto = str((rule.get("custom") or {}).get("proto") or "TCP/UDP").upper()
        return {"id": sid, "name": iana.get(port, f"port {port}"), "proto": proto, "ports": port}
    return SERVICE_BY_ID.get(sid) or (extra or {}).get(sid)


def _svc_label(s: dict) -> str:
    if s["id"] == "any":
        return "anything"
    if s["proto"] == "ICMP":
        return s["name"]
    if s["proto"] == "GROUP":
        return f"service group {s['name']}" + (f" ({s['ports']})" if s["ports"] else "")
    if not s["name"]:
        return f"{s['proto']} {s['ports']}"
    return f"{s['name']} ({s['proto']} {s['ports']})" if s["ports"] else s["name"]


def _slug(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9]+", "-", text).strip("-")[:12] or "rule"


def _dest_token(kind: str, dest: dict, nets: dict) -> str:
    """Short destination word for policy names, so 'CCTV-05-NVR-any' reads as 'to the NVR, anything'."""
    if dest.get("label"):
        return _slug(str(dest["label"]))
    if kind == "network":
        return _slug((nets.get(dest.get("network_id")) or {}).get("name") or "net")
    if kind == "cidr":
        try:
            net = ipaddress.IPv4Network(str(dest.get("cidr") or "").strip(), strict=False)
        except ValueError:
            return "net"
        return f"ip{str(net.network_address).split('.')[-1]}" if net.prefixlen == 32 else "net"
    return {"any": "any", "internet": "inet", "local": "lan", "gateway": "gw", "ha": "HA"}.get(kind, _slug(kind))


def _mask(net: ipaddress.IPv4Network) -> tuple[str, str]:
    return str(net.network_address), str(net.netmask)


def build_preview(design: dict, ctx: dict) -> dict:
    """design: {name, vlan, targets:[target ids], rules:[{action, service, custom, dest:{kind, network_id, cidr}, inbound}],
               default_deny (default true: block everything the rules don't allow, like a firewall)}
    ctx: {org_id, networks, targets:[{id, kind, name, group_id|device_mac, device_sn, site_id, devices?}], unps:[names],
          vlans:[ints], ha_ip, iana}
    Returns {ok, errors, warnings, notes, summary, requests}. Sends nothing."""
    errors: list[str] = []
    warnings: list[str] = []
    notes: list[str] = []
    iana = ctx.get("iana") or {}
    org = ctx.get("org_id") or "{orgId}"
    base = f"/ov/v1/organizations/{org}/network-configuration"
    cirrus_ports = ctx.get("service_ports") or CIRRUS_DEFAULT_PORTS
    port_idx = _port_index(cirrus_ports)
    extra = {s["id"]: s for s in catalogue(cirrus_ports) if s["id"].startswith("cp:")}
    nets = {n["id"]: n for n in ctx.get("networks") or []}
    # Local addresses as one Cirrus IP group (one switch rule per service instead of five), when Cirrus's IP
    # groups could be read; design["ip_group"] = False keeps one rule per range.
    pgroup, pgroup_new, pgroup_used = None, False, False
    if ctx.get("ip_groups") is not None and design.get("ip_group", True) is not False:
        pgroup, pgroup_new = private_group(ctx["ip_groups"])

    # Service groups a rule can use ("sg:<name>"): Cirrus's own, plus groups defined in the design, which are
    # created when a rule uses them (or reuse a Cirrus group of that name holding the same ports).
    cirrus_sgs = {g["name"]: g for g in ctx.get("service_groups") or [] if isinstance(g, dict) and g.get("name")}
    sgs: dict[str, dict] = {n: {"name": n, "members": [(k, n) for k in sg_members(g)], "cirrus": g, "new": False}
                            for n, g in cirrus_sgs.items()}
    for j, sgd in enumerate(design.get("service_groups") or [], 1):
        gname = str((sgd or {}).get("name") or "").strip()
        if not gname or not re.fullmatch(r"[A-Za-z0-9_.\- ]+", gname) or len(gname) > NAME_MAX:  # Cirrus allows spaces here
            errors.append(f"Service group {j}: give it a name of letters, numbers, spaces, '-', '_' or '.' (up to {NAME_MAX}).")
            continue
        members: list[tuple[tuple[str, int, int], str]] = []
        for sid in sgd.get("services") or []:
            s = _service({"service": sid}, iana, extra)
            if not s or s["proto"] not in ("TCP", "UDP", "TCP/UDP") or not _ports(s["ports"]):
                errors.append(f"Service group {gname}: {sid} can't go in a group (only TCP or UDP services with ports).")
                continue
            members.extend((k, s["name"]) for k in _parts(s) if k not in [m[0] for m in members])
        if not members:
            errors.append(f"Service group {gname}: add at least one service.")
            continue
        have = cirrus_sgs.get(gname)
        if have is not None and set(sg_members(have)) != {m[0] for m in members}:
            errors.append(f"Cirrus already has a service group called {gname} with other services ({ports_text(sg_members(have))}); rename yours.")
            continue
        sgs[gname] = {"name": gname, "members": members, "cirrus": have, "new": have is None}
    for gname, sg in sgs.items():
        extra[SG_PREFIX + gname] = {"id": SG_PREFIX + gname, "name": gname, "proto": "GROUP",
                                    "ports": ports_text([m[0] for m in sg["members"]]), "sg": gname,
                                    "sg_id": (sg["cirrus"] or {}).get("id")}
    sg_used: list[str] = []

    name = str(design.get("name") or "").strip()
    if not name:
        errors.append("Give the UNP a name.")
    elif not NAME_RE.match(name):
        errors.append("Use letters, numbers, '-', '_' or '.' in the name (no spaces).")
    elif len(name) > NAME_MAX:
        warnings.append(f"The name is longer than {NAME_MAX} characters; switches may truncate or reject it.")
    if name and name.lower() in {u.lower() for u in ctx.get("unps") or []}:
        errors.append(f"A UNP called {name} already exists in Cirrus.")

    vlan = design.get("vlan")
    try:
        vlan = int(vlan) if vlan not in (None, "", "ssid") else None
    except (TypeError, ValueError):
        errors.append("The VLAN must be a number.")
        vlan = None
    if vlan is not None and not 2 <= vlan <= 4090:
        errors.append("The VLAN must be between 2 and 4090 (the range Cirrus accepts for a UNP).")
    # Several networks can share a VLAN number (an ISP's WAN VLAN, say): prefer the one with a private subnet.
    cands = [n for n in nets.values() if vlan and n.get("vlan") == vlan]
    cands.sort(key=lambda n: (not ipaddress.IPv4Network(n["cidr"]).is_private if n.get("cidr") else True, not n.get("gateway")))
    vnet = cands[0] if cands else None
    if len(cands) > 1:
        warnings.append(f"VLAN {vlan} is used by more than one gateway network ({', '.join(n['name'] + ' ' + n['cidr'] for n in cands)}). "
                        f"Rules aimed at 'the gateway' use {vnet['name']} ({vnet.get('gateway') or 'no gateway'}); check that's the right one.")
    if vlan and not vnet:
        warnings.append(f"No network on the gateway uses VLAN {vlan}: devices would get no address unless something else serves it.")
    if vlan and vlan not in set(ctx.get("vlans") or []):
        warnings.append(f"VLAN {vlan} isn't configured on your switches in Cirrus yet; it must exist (and be tagged towards the APs and the gateway) first.")

    by_id = {t["id"]: t for t in ctx.get("targets") or []}
    targets = [by_id[t] for t in design.get("targets") or [] if t in by_id]
    if not targets:
        errors.append("Pick at least one switch or AP group to apply it to.")
    if vlan is None and any(t["kind"] != "AP group" for t in targets):
        errors.append("A switch or device group assignment needs a VLAN (only AP groups can leave it to the SSID).")
    for t in targets:
        if t.get("devices") == 0:
            warnings.append(f"{t['kind']} '{t['name']}' has no devices in it, so this assignment would not reach any switch or AP.")
    if vlan is None and targets:
        notes.append("No VLAN: on AP groups devices stay on their SSID's VLAN (Cirrus stores this as VLAN 0).")

    # ---- rules -> policies
    gw_ip = (vnet or {}).get("gateway")
    ha_ip = ctx.get("ha_ip")
    summary: list[str] = []
    policies: list[dict] = []
    rules = design.get("rules") or []
    local_blocked = False
    for i, rule in enumerate(rules, 1):
        svc = _service(rule, iana, extra)
        if not svc:
            errors.append(f"Rule {i}: unknown service.")
            continue
        if svc["proto"] == "GROUP":
            if rule.get("inbound"):
                errors.append(f"Rule {i}: 'inbound' can't use a service group; add a rule per service instead.")
                continue
            if svc["sg"] not in sg_used:
                sg_used.append(svc["sg"])
        elif svc["proto"] not in ("", "ICMP") and svc["id"] != "any":
            if svc["proto"] not in ("TCP", "UDP", "TCP/UDP"):
                errors.append(f"Rule {i}: protocol must be TCP, UDP or TCP/UDP.")
                continue
            if _ports(svc["ports"]) is None or not svc["ports"]:
                errors.append(f"Rule {i}: ports must look like 22, 67-68 or 80,443.")
                continue
        action = "Accept" if rule.get("action") == "allow" else "Drop"
        # Inbound: match the device's replies by their source port, so the destination can open connections to
        # this port on the device (a UNP list only sees traffic from the device, so replies hit its block rules).
        inbound = bool(rule.get("inbound"))
        if inbound and (svc["id"] == "any" or svc["proto"] in ("", "ICMP")):
            if svc["proto"] != "ICMP":
                errors.append(f"Rule {i}: 'inbound' needs a service with ports (SSH, VNC…), not 'anything'.")
                continue
            notes.append(f"Rule {i}: ICMP has no ports, so 'inbound' changes nothing; allowing ICMP to the destination already answers its pings.")
            inbound = False
        dest = rule.get("dest") or {"kind": "any"}
        kind = dest.get("kind") or "any"
        dests: list[tuple[str, ipaddress.IPv4Network | None]] = []  # (label, network or None = anywhere)
        label = DEST_KINDS.get(kind, kind)
        if kind == "any":
            dests = [("anywhere", None)]
        elif kind == "local":
            dests = ([(f"local addresses (IP group {pgroup['name']})", "group")] if pgroup
                     else [(r, ipaddress.IPv4Network(r)) for r in PRIVATE_RANGES])
        elif kind == "internet":
            # An ACL can't say "not local": block the same service to local ranges first, then allow it anywhere.
            dests = [("anywhere", None)]
        elif kind == "gateway":
            if not gw_ip:
                errors.append(f"Rule {i}: the gateway's address isn't known (pick a VLAN that has a gateway network).")
                continue
            dests = [(f"the gateway {gw_ip}", ipaddress.IPv4Network(f"{gw_ip}/32"))]
        elif kind == "ha":
            if not ha_ip:
                errors.append(f"Rule {i}: Home Assistant's address isn't known.")
                continue
            dests = [(f"Home Assistant {ha_ip}", ipaddress.IPv4Network(f"{ha_ip}/32"))]
        elif kind == "network":
            n = nets.get(dest.get("network_id"))
            if not n:
                errors.append(f"Rule {i}: pick a network.")
                continue
            dests = [(f"{n['name']} {n['cidr']}", ipaddress.IPv4Network(n["cidr"]))]
            label = f"{n['name']} ({n['cidr']})"
        elif kind == "cidr":
            try:
                net = ipaddress.IPv4Network(str(dest.get("cidr") or "").strip(), strict=False)
            except ValueError:
                errors.append(f"Rule {i}: '{dest.get('cidr')}' isn't an address or range like 192.168.1.10 or 10.0.0.0/8.")
                continue
            dests = [(str(net), net)]
            label = str(net)
        if dest.get("label"):
            label = f"{dest['label']} ({label})"
        if inbound:
            summary.append(f"{i}. {'Allow' if action == 'Accept' else 'Block'} {label} connecting in to {_svc_label(svc)} "
                           "on the device (matches the device's replies by source port)")
        else:
            summary.append(f"{i}. {'Allow' if action == 'Accept' else 'Block'} {_svc_label(svc)} to {label}")
        # Policy names read destination then service ('NVR-any', 'gw-dns-udp'); a rule's own name replaces both.
        svc_tok = _slug(svc["name"] if (svc["id"] == "custom" and svc["name"]) or svc["proto"] == "GROUP"
                        else svc["id"].replace("iana:", "p"))
        own = _slug(str(rule.get("name") or "").strip()) if str(rule.get("name") or "").strip() else ""
        split = svc["proto"] == "TCP/UDP"

        def tail(proto, dtok=None, own=own, svc_tok=svc_tok, kind=kind, dest=dest, split=split, inbound=inbound):
            dw = dtok or _dest_token(kind, dest, nets)
            words = (own,) if own else (dw,) if dw.lower() == svc_tok.lower() else (dw, svc_tok)  # 'NTP', not 'NTP-ntp'
            # Inbound reads 'in-<service>-<from>' so the cut to 22 characters keeps the service: 'Pi-Test-05-in-ssh-House'.
            lead = "in" if inbound and not own else ""
            if lead and len(words) == 2:
                words = (words[1], words[0])
            return "-".join(x for x in (lead, *words, (proto or "").lower() if split else "") if x)
        protos = ["TCP", "UDP"] if svc["proto"] == "TCP/UDP" else [svc["proto"]] if svc["proto"] else [None]
        ranges = (_ports(svc["ports"]) or [None]) if svc["proto"] in ("TCP", "UDP", "TCP/UDP") else [None]
        combos = [(p, r) for p in protos for r in ranges]  # a condition holds one protocol and one port range
        if kind == "local" and svc["id"] == "any" and action == "Drop":
            local_blocked = True
        if kind == "internet" and not local_blocked:  # an earlier "block anything local" already covers it
            for net in ([None] if pgroup else PRIVATE_RANGES):
                for proto, rng in combos:
                    policies.append(_policy(name, len(policies) + 1, svc, proto, rng, "Drop",
                                            ipaddress.IPv4Network(net) if net else None,
                                            f"rule {i}: keep {_svc_label(svc)} off local addresses",
                                            ("no-" + tail(proto)) if own else tail(proto, "lan"), inbound, group=pgroup if not net else None))
                    if not net and not inbound:  # one rule for all local addresses: the same for every UNP
                        policies[-1].update(band="local", ctail=tail(proto, "lan", own=""))
            pgroup_used = pgroup_used or bool(pgroup)
        for lbl, net in dests:
            for proto, rng in combos:
                # Say which part of the rule this is, so a rule split over TCP and UDP doesn't show as "rule 2" twice.
                rtxt = (f"{rng[0]}" if rng[0] == rng[1] else f"{rng[0]}-{rng[1]}") if isinstance(rng, tuple) and len(ranges) > 1 else ""
                part = " ".join(x for x in ((proto or "") if len(protos) > 1 else "", rtxt) if x) if len(combos) > 1 else ""
                verb = "allow" if action == "Accept" else "block"
                why = (f"rule {i}: {verb} {lbl} connecting in to {_svc_label(svc)} (replies by source port)" if inbound
                       else f"rule {i}: {verb} {_svc_label(svc)} to {lbl}") + (f" ({part})" if part else "")
                is_group = net == "group"
                pgroup_used = pgroup_used or is_group
                policies.append(_policy(name, len(policies) + 1, svc, proto, rng, action, None if is_group else net, why,
                                        tail(proto), inbound, group=pgroup if is_group else None))
                # Rules that name no address of this UNP's own are the same for every UNP, so they can be shared.
                if kind == "any" and svc["id"] == "any":  # a catch-all: stays last ("block everything") or stays own
                    if action == "Drop":
                        policies[-1].update(band="deny", ctail="deny-all")
                elif not inbound and kind in ("any", "internet") and net is None:
                    policies[-1].update(band="top" if kind == "any" else "inet",
                                        ctail=tail(proto, "any" if kind == "any" else "inet", own=""))
                elif not inbound and kind == "local" and is_group and action == "Drop":
                    policies[-1].update(band="local", ctail=tail(proto, "lan", own=""))

    warnings.extend(_shadowed(rules, gw_ip, ha_ip, nets, iana, extra))
    ends_blocked = bool(rules) and _is_block_all(rules[-1])
    default_deny = design.get("default_deny", True) is not False
    if not rules:
        notes.append("No access rules: the UNP only picks the VLAN, as your UNPs do today. The gateway firewall decides the rest.")
    elif default_deny and not ends_blocked and any(_allows_all(r) for r in rules):
        notes.append("A rule already allows anything to the internet, so nothing would be left for 'Block everything else' to block; no deny rule is added.")
    elif default_deny and not ends_blocked:
        # Like a firewall's implicit deny: switches allow unmatched traffic, so the deny has to be a real last rule.
        any_svc = {"id": "custom", "name": "deny all", "proto": "", "ports": ""}
        policies.append(_policy(name, len(policies) + 1, any_svc, None, None, "Drop", None, "block everything else (implicit deny)", "deny-all"))
        policies[-1].update(band="deny", ctail="deny-all")
        summary.append(f"{len(rules) + 1}. Then block everything else (implicit deny)")
    elif not default_deny and not ends_blocked:
        notes.append("Anything not matched by a rule is allowed (the switches' default). Turn on 'Block everything else' for an allow-list.")
    def in_group(r: dict, port: int) -> bool:  # a rule using a service group that holds this port
        sid = str(r.get("service") or "")
        sg = sgs.get(sid[len(SG_PREFIX):]) if sid.startswith(SG_PREFIX) else None
        return bool(sg) and any(a <= port <= b for (_, a, b), _ in sg["members"])

    if rules and (default_deny or ends_blocked):
        allows = [r for r in rules if r.get("action") == "allow"]
        if not any((r.get("service") in ("dhcp", "any") or in_group(r, 67)) and (r.get("dest") or {}).get("kind", "any") in ("any", "internet") for r in allows):
            warnings.append("Everything else is blocked but no rule allows DHCP to anywhere, so devices won't get an address.")
        if not any(r.get("service") in ("dns", "dot", "any") or in_group(r, 53) or in_group(r, 853) for r in allows):
            warnings.append("Everything else is blocked but no rule allows DNS, so devices can't look up names.")
    if len(policies) > 60:
        warnings.append(f"{len(policies)} switch rules: large lists use more ACL space on the switches and APs.")

    # OmniSwitch applies the matching rule with the highest precedence, so number them counting down from the
    # first rule; every switch rule gets its own number (equal numbers leave the order to the switch).
    # With shared rules (the default), rules that are the same for every UNP become 'Com-' rules in fixed
    # precedence bands, reused when Cirrus already has them; this UNP's own rules sit between the bands.
    use_common = design.get("common", True) is not False
    if use_common and (not pgroup or ctx.get("policies") is None):
        use_common = False
        notes.append("Cirrus's IP groups or rules couldn't be read, so this UNP gets its own copy of every rule (no shared Com- rules).")
    shared_out: dict = {"reused": [], "new": []}
    if use_common:
        sg_ports = {n: [m[0] for m in sg["members"]] for n, sg in sgs.items()}
        policies = _share_commons(policies, ctx["policies"], name, errors, warnings, sg_ports, shared_out)
        if shared_out["reused"] or shared_out["new"]:
            notes.append("Shared rules: " + "; ".join(x for x in (
                f"uses {', '.join(shared_out['reused'])} (already in Cirrus)" if shared_out["reused"] else "",
                f"creates {', '.join(shared_out['new'])}" if shared_out["new"] else "") if x)
                + ". Other UNPs reuse them; deleting this UNP leaves them in Cirrus.")
    else:
        total = len(policies)
        for idx, p in enumerate(policies):
            p["policy"]["precedence"] = (total - idx) * 10
    rule_prec: dict[str, list[int]] = {}  # design rule number ("deny" for the implicit deny) -> [highest, lowest]
    policy_rules: list[int] = []  # per switch rule, the design rule (1-based) it comes from; 0 for the implicit deny
    for p in policies:
        prec = p["policy"]["precedence"]
        m = re.match(r"rule (\d+)", p["why"])
        policy_rules.append(int(m.group(1)) if m else 0)
        key = m.group(1) if m else "deny"
        lo_hi = rule_prec.setdefault(key, [prec, prec])
        lo_hi[0], lo_hi[1] = max(lo_hi[0], prec), min(lo_hi[1], prec)

    # Every port range uses Cirrus's own service port when one matches; otherwise a new one is created first,
    # named the way Cirrus's own form names them ("MQTT (1883)", "Plex (32400)", "DHCP (67-68)").
    new_ports: dict[tuple[str, int, int], dict] = {}
    for p in policies:
        svc_name = p.pop("svc_name")
        l4 = p["policy"]["condition"].get("l4Services") or {}
        side = "src" if l4.get("srcPortRange") else "dst"
        rng = l4.get(f"{side}PortRange")
        if not rng:
            continue
        a, b = (int(x) for x in rng.split(":"))
        key = (l4["protocol"], a, b)
        if key not in port_idx and key not in new_ports:
            label = re.sub(r"\s*\(.*\)$", "", svc_name).strip() or "Custom"
            new_ports[key] = {"name": f"{label} ({a})" if a == b else f"{label} ({a}-{b})", "protocol": key[0],
                              "startPort": a, "endPort": None if a == b else b}
        l4[f"{side}PortName"] = port_idx.get(key) or new_ports[key]["name"]

    # A new service group needs a policy service per port: an existing one matching that one port is reused,
    # otherwise one is made ('tcp_443'), on a new service port when Cirrus has none for it.
    new_ps: dict[tuple[str, int, int], dict] = {}
    new_sg: list[dict] = []
    live_ps = ctx.get("policy_services")
    ps_by_key: dict[tuple[str, int, int], str] = {}
    for ps in live_ps or []:
        k = _ps_key(ps)
        if k and ps.get("name"):
            ps_by_key.setdefault(k, ps["name"])
    ps_taken = {str((ps or {}).get("name") or "").lower() for ps in live_ps or []}
    for gname in sg_used:
        sg = sgs[gname]
        if not sg["new"]:
            notes.append(f"Uses the Cirrus service group {gname} ({ports_text([m[0] for m in sg['members']])}).")
            continue
        if live_ps is None or ctx.get("service_groups") is None:
            errors.append(f"Cirrus's policy services or service groups couldn't be read, so {gname} can't be created safely.")
            continue
        names = []
        for key, label in sg["members"]:
            if key in ps_by_key:
                names.append(ps_by_key[key])
                continue
            if key not in new_ps:
                proto, a, b = key
                if key not in port_idx and key not in new_ports:
                    new_ports[key] = {"name": f"{label} ({a})" if a == b else f"{label} ({a}-{b})", "protocol": proto,
                                      "startPort": a, "endPort": None if a == b else b}
                base_n = f"{proto.lower()}_{a}" if a == b else f"{proto.lower()}_{a}-{b}"
                psn, k2 = base_n, 2
                while psn.lower() in ps_taken:
                    psn, k2 = f"{base_n}-{k2}", k2 + 1
                ps_taken.add(psn.lower())
                port = port_idx.get(key) or new_ports[key]["name"]
                new_ps[key] = {"name": psn, "protocol": proto, "childStatus": False,
                               "dstServicePort": {"name": port, "protocol": proto, "startPort": a, **({"endPort": b} if b != a else {})}}
            names.append(new_ps[key]["name"])
        new_sg.append({"name": gname, "services": [{"name": n} for n in names]})
        reused = sum(1 for k, _ in sg["members"] if k in ps_by_key)
        notes.append(f"Service group {gname} ({ports_text([m[0] for m in sg['members']])}) is created from {len(names)} policy services"
                     + (f", {reused} already in Cirrus" if reused else "") + ". It stays in Cirrus if the UNP is deleted, like service ports.")
    if new_ports:
        notes.append(f"{len(new_ports)} service port(s) aren't in Cirrus yet and would be added: "
                     + ", ".join(f"{v['name']} {v['protocol']}" for v in new_ports.values()) + ".")

    assignment = _assignment(targets, vlan)
    plist = list_name(name) if name else "-rules"
    requests: list[dict] = []
    if pgroup_used:
        notes.append(f"Local addresses ({', '.join(PRIVATE_RANGES)}) are matched with the Cirrus IP group {pgroup['name']}"
                     + (", created first." if pgroup_new else ".") + " One switch rule per service instead of five.")
        if pgroup_new:
            requests.append({"method": "POST", "path": f"{base}/configuration-groups/ip-groups",
                             "purpose": f"Create the IP group {pgroup['name']} with the {len(PRIVATE_RANGES)} local address ranges",
                             "body": {"name": pgroup["name"], "type": "NETWORK", "ips": list(PRIVATE_RANGES)}})
    for v in new_ports.values():
        # Cirrus's web app uses /api/organizations/... (not the documented /ov/v1) for service ports.
        requests.append({"method": "POST", "path": f"/organizations/{org}/network-configuration/service-ports",
                         "purpose": f"Add the service port {v['name']} to Cirrus", "body": v})
    for v in new_ps.values():
        sp = v["dstServicePort"]
        requests.append({"method": "POST", "path": f"{base}/policy-services",
                         "purpose": f"Create the policy service {v['name']} ({sp['name']}, {v['protocol']})", "body": v})
    for g in new_sg:
        requests.append({"method": "POST", "path": f"{base}/service-groups",
                         "purpose": f"Create the service group {g['name']} ({', '.join(s['name'] for s in g['services'])})", "body": g})
    pa = _policy_assignment(targets)
    for p in policies:
        why = p.pop("why")
        if p.get("reuse"):
            continue
        shared_txt = f"shared rule {p['policy']['name']}, " if p.get("band") and use_common else ""
        requests.append({"method": "POST", "path": f"{base}/unified-policies", "purpose": f"Switch rule: {shared_txt}{why}",
                         "body": {"policy": p["policy"]}})  # hand-built policies carry no assignment of their own
    if policies:
        requests.append({"method": "POST", "path": f"{base}/unified-policy-lists", "purpose": "Group the rules into one policy list",
                         "body": {"policyList": {"name": plist, "policies": [p["policy"]["name"] for p in policies]}, "assignment": pa}})
    # Matches the "Test" UNP built by hand: an existing list referenced by name with its policy names.
    arp = {"arpName": name, "useExistingPolicyList": bool(policies), "useExistingAclAndQos": False,
           "useExistingLocationPolicy": True, "useExistingPeriodPolicy": True, "mappingType": "Vlan",
           # Cirrus requires these even when unused; all set to "off", as a new UNP in the web app starts.
           "walledGarden": {"allowDomains": [], "socialLoginVendor": []},
           "clientSessionLogging": {"clientSessionLoggingStatus": False, "loggingLevel": "NONE"},
           "authFlag": False, "mobileTag": False, "redirectStatus": False, "dhcpOption82Status": False,
           "childStatus": False, "clientIsolationAllowedList": []}
    if policies:
        arp["policyList"] = {"name": plist, "policies": [p["policy"]["name"] for p in policies]}
    requests.append({"method": "POST", "path": f"{base}/arps", "purpose": "Create the UNP (Access Role Profile) and map its VLAN on each target",
                     "body": {"arp": arp, "assignment": assignment}})
    notes.append("Changes reach the switches at their next rediscovery, which can take up to an hour.")
    return {
        "ok": not errors,
        "errors": errors,
        "warnings": warnings,
        "notes": notes,
        "summary": summary,
        "network": vnet and {k: vnet.get(k) for k in ("name", "cidr", "gateway")},
        "policy_count": len(policies),
        "rule_precedence": rule_prec,
        "policy_rules": policy_rules,  # lines up with "policies"
        "ip_group": {"name": pgroup["name"], "create": pgroup_new} if pgroup_used else None,
        "service_groups": [{"name": n, "create": sgs[n]["new"], "ports": ports_text([m[0] for m in sgs[n]["members"]])} for n in sg_used],
        "members": [p["policy"]["name"] for p in policies],
        "policies": [p["policy"] for p in policies],  # every switch rule as the design makes it (reused shared ones too)
        "shared": shared_out if use_common else None,
        "requests": requests if not errors else [],
    }


# ---------------------------------------------------------------- shared ('Com-') rules
# A Cirrus rule has one precedence in every list that uses it, so shared rules live in fixed bands that work
# for every UNP: rules to anywhere on top, each UNP's own rules (exceptions to local addresses) below them, then
# 'local addresses' drops, then internet allows (the lan drop of a pair must beat its inet allow), then deny-all.
COM_PREFIX = "Com-"
COM_BANDS = {"top": (990, 901), "local": (400, 301), "inet": (300, 201), "deny": (10, 1)}
OWN_TOP, OWN_LOW = 890, 410  # this UNP's own rules, every 10


def is_common(name: Any) -> bool:
    return str(name or "").startswith(COM_PREFIX)


def _pol_key(pol: dict) -> tuple:
    """What a rule matches and does, for spotting the same rule under any name (as built or as read back)."""
    cond = pol.get("condition") or {}
    l3, l4 = cond.get("l3Ips") or {}, cond.get("l4Services") or {}
    act = ((pol.get("action") or {}).get("qos") or {}).get("disposition")

    def side(s: str) -> tuple:
        g = _l3_group(l3, s)
        if g:
            return ("group", tuple(sorted(group_cidrs(g))) or g.get("name"))
        return ("net", _cidr(l3.get(f"{s}IpAddress"), l3.get(f"{s}Mask")))
    sg = l4.get("serviceGroup")
    if isinstance(sg, dict) and (sg.get("name") or sg.get("id")):
        svc: tuple = ("sg", sg.get("name") or sg.get("id"))
    else:
        svc = ((l4.get("protocol") or "").upper(), l4.get("dstPortRange") or "", l4.get("srcPortRange") or "")
    return (act, side("dst"), side("src"), svc, _when(pol))


def _when(pol: dict) -> tuple:
    """When a rule applies: its schedule and whether it's switched on. The designer always makes ('ALL_THE_TIME',
    on); a rule given a schedule or switched off in Cirrus differs from the design even if it matches the same traffic."""
    vp = pol.get("validityPeriod") or {}
    kind = str(vp.get("type") or "ALL_THE_TIME").upper()
    detail: tuple = ()
    if kind != "ALL_THE_TIME":  # the days, months and hours a custom schedule names
        detail = tuple(sorted((k, repr(v)) for k, v in vp.items() if k not in ("id", "name", "type") and v
                              and not (isinstance(v, list) and not any(x is not None for x in v))))
    on = str((pol.get("advancedOptions") or {}).get("enabled") or "YES").upper() != "NO"
    return (kind, detail, on)


def _when_text(pol: dict) -> str:
    """' (weekdays only)', ' (switched off)' or '' for a rule that always applies, for describe_policy()."""
    kind, detail, on = _when(pol)
    bits = []
    if kind != "ALL_THE_TIME":
        bits.append(kind.lower().replace("_", " ") + (" only" if not detail else ", a custom schedule"))
    if not on:
        bits.append("switched off")
    return f" ({'; '.join(bits)})" if bits else ""


# ---------------------------------------------------------------- full comparison
# Read-back noise: ids, Cirrus's own '__' labels, status, copies of groups embedded in a rule, assignments (compared
# on their own), port labels. Unset, false, zero, 'NONE' and 0.0.0.0 all mean "not set", as Cirrus mixes them.
_NOISE = {"id", "childStatus", "configStatus", "isInUse", "conflictedFieldNames", "assignments", "inUseAssignments",
          "data", "policiesData", "aclAndQos", "saveAsDistinct", "site", "device", "mappingType"}


def _flat(obj: Any, path: str = "") -> dict[str, Any]:
    """Every setting in a Cirrus object as 'a.b.c' -> value, without read-back noise; groups by name."""
    out: dict[str, Any] = {}
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in _NOISE or k.endswith("PortName") or (k == "name" and path):
                continue
            p = f"{path}.{k}" if path else k
            if isinstance(v, dict) and (k in ("serviceGroup", "locationPolicy", "periodPolicy") or k.endswith("IpGroup")):
                if v.get("name") or v.get("id"):
                    out[p] = v.get("name") or v.get("id")
                continue
            out.update(_flat(v, p))
    elif isinstance(obj, list):
        items = [x for x in obj if x is not None]
        if items:
            out[path] = tuple(sorted(repr(sorted(_flat(x).items())) if isinstance(x, dict) else repr(x) for x in items))
    elif obj not in (None, False, "", 0, "NONE", "0.0.0.0"):
        out[path] = obj
    return out


_LABELS = {
    "action.qos.disposition": "allow/block", "action.qos.priority": "priority", "precedence": "precedence",
    "validityPeriod.type": "schedule", "advancedOptions.enabled": "on/off", "advancedOptions.logMatches": "logging",
    "advancedOptions.reflexive": "reflexive", "advancedOptions.sendTrap": "send trap", "advancedOptions.save": "save",
    "advancedOptions.defaultList": "default list", "condition.l3Ips.fragment": "fragments",
    "condition.l3Ips.srcIpAddress": "source address", "condition.l3Ips.srcMask": "source mask",
    "condition.l3Ips.srcIpGroup": "source IP group", "condition.l3Ips.dstIpAddress": "destination",
    "condition.l3Ips.dstMask": "destination mask", "condition.l3Ips.dstIpGroup": "destination IP group",
    "condition.l4Services.protocol": "protocol", "condition.l4Services.dstPortRange": "destination port",
    "condition.l4Services.srcPortRange": "source port", "condition.l4Services.serviceGroup": "service group",
}


def _label(path: str) -> str:
    if path in _LABELS:
        return _LABELS[path]
    parts = path.split(".")
    return " ".join(re.sub(r"(?<!^)(?=[A-Z])", " ", p).lower() for p in (parts[1:] if parts[0] == "condition" else parts))


def _val(v: Any) -> str:
    return "not set" if v is None else "on" if v is True else ", ".join(str(x) for x in v) if isinstance(v, tuple) else str(v)


_RULE_DEFAULTS = {"advancedOptions.enabled": "YES", "advancedOptions.reflexive": "IGNORE", "advancedOptions.logMatches": "NO",
                  "advancedOptions.save": "YES", "advancedOptions.sendTrap": "IGNORE", "advancedOptions.defaultList": "NO",
                  "validityPeriod.type": "ALL_THE_TIME"}


def _rflat(pol: dict) -> dict[str, Any]:
    """_flat for a switch rule, with the settings Cirrus fills in when they're left out."""
    return {**_RULE_DEFAULTS, **_flat(pol)}


def field_diff(design: dict, now: dict, skip: tuple = ("name",), rule: bool = True) -> list[str]:
    """Every setting that differs between what the designer makes and what Cirrus has, as 'logging: NO → YES'."""
    fl = _rflat if rule else _flat
    a, b = fl(design), fl(now)
    def show(v: Any, other: Any) -> str:  # a flag left out is off
        return "off" if v is None and isinstance(other, bool) else "on" if v is True else _val(v)
    return [f"{_label(k)}: {show(a.get(k), b.get(k))} → {show(b.get(k), a.get(k))}" for k in sorted(set(a) | set(b))
            if not any(k == x or k.startswith(x + ".") for x in skip) and a.get(k) != b.get(k)]


# What a design rule can say about a switch rule; anything else set in Cirrus can't be pulled back into a design.
_DESIGN_PATHS = {"name", "precedence", "action.qos.disposition", "condition.l3Ips.dstIpAddress", "condition.l3Ips.dstMask",
                 "condition.l3Ips.useExistingDstIpGroup", "condition.l3Ips.dstIpGroup", "condition.l4Services.protocol",
                 "condition.l4Services.dstPortRange", "condition.l4Services.srcPortRange", "condition.l4Services.serviceGroup",
                 "condition.l4Services.serviceGroup.type"}


def _unsayable(pol: dict) -> str | None:
    """Why no design rule can make this live switch rule (the settings only Cirrus can hold), or None."""
    made = _rflat(_policy("x", 1, {"id": "any", "name": "", "proto": "", "ports": ""}, None, None, "Accept", None, "")["policy"])
    have = _rflat(pol)
    bad = [k for k in sorted(set(made) | set(have)) if k not in _DESIGN_PATHS and ".useExisting" not in k and made.get(k) != have.get(k)]
    if not bad:
        return None
    txt = []
    for k in bad:
        if k == "advancedOptions.enabled" and str(have.get(k)).upper() == "NO":
            txt.append("keep a rule that's switched off")
        elif k == "validityPeriod.type" or k.startswith("validityPeriod."):
            txt.append("give a rule a schedule") if "give a rule a schedule" not in txt else None
        else:
            txt.append(f"set {_label(k)} ({_val(have.get(k))})")
    return "the design can't " + "; ".join(txt)


def unp_drift(expected_arp: dict, live_arp: dict, expected_targets: dict[str, str | None],
              live_assign: list[dict], list_name_: str | None, list_targets: set[str] | None) -> list[str]:
    """Differences in the UNP itself and where it and its list are assigned. expected_targets: target (switch MAC or
    group id) -> VLAN as the design sets it; live_assign: the UNP's assignments as Cirrus returns them by id;
    list_targets: where the policy list is assigned (None when unknown)."""
    lines = [f"UNP setting {x}" for x in field_diff(expected_arp, live_arp, skip=("arpName", "policyList", "mappingType"), rule=False)]
    live_pl = ((live_arp.get("policyList") or {}).get("name"))
    if list_name_ and live_pl != list_name_:
        lines.append(f"UNP uses policy list {live_pl or 'none'} (the design uses {list_name_}).")
    live_t: dict[str, str | None] = {}
    for a in live_assign or []:
        t = a.get("deviceMac") or a.get("groupId") or (a.get("group") or {}).get("id")
        if t:
            vl = (a.get("vlanTunnelMapping") or {}).get("vlans") or []
            live_t[str(t).upper()] = ",".join(str(v) for v in vl) or None
    exp_t = {str(k).upper(): v for k, v in expected_targets.items()}
    for t in sorted(set(exp_t) - set(live_t)):
        lines.append(f"UNP no longer assigned to {t} (the design assigns it there).")
    for t in sorted(set(live_t) - set(exp_t)):
        lines.append(f"UNP also assigned to {t} in Cirrus (not in the design).")
    for t in sorted(set(exp_t) & set(live_t)):
        if (exp_t[t] or "0") != (live_t[t] or "0"):
            lines.append(f"UNP on {t} maps VLAN {live_t[t] or 'none'} (the design maps {exp_t[t] or 'none'}).")
    if list_targets is not None:
        lt = {str(t).upper() for t in list_targets}
        for t in sorted(set(exp_t) - lt):
            lines.append(f"Policy list {list_name_} isn't assigned to {t} (the UNP is).")
        for t in sorted(lt - set(exp_t)):
            lines.append(f"Policy list {list_name_} is also assigned to {t} (not in the design).")
    return lines


def category_text(c: dict) -> list[str]:
    """An IoT category's settings as short facts, for comparing and showing."""
    out = [f"matches {', '.join(c.get('hierarchyMapping') or []) or c.get('fullPath') or 'nothing'}",
           f"UNP {c.get('accessRoleProfile') or 'none'}", f"enforcement {'on' if c.get('enforcementStatus') else 'off'}"]
    if c.get("macBased"):
        out.append("MAC-based")
    return out + [f"MAC {m}" for m in sorted(str(x).upper() for x in c.get("macMapping") or [])]


def arp_policy_ref(arp: dict | None, word: str) -> str | None:
    """The location or period policy an Access Role Profile (UNP) applies, by name; word: 'location' or 'period'.
    They're applied at the ARP level. The exact key isn't confirmed (none was attached when this was written), so
    any key naming that policy counts: 'locationPolicy': {name} or a name string, '...PolicyName', and so on."""
    for k, v in (arp or {}).items():
        lk = k.lower()
        if word in lk and "polic" in lk and not lk.startswith("useexisting"):
            ref = (v.get("name") or v.get("id")) if isinstance(v, dict) else v
            if ref not in (None, "", False, True):
                return str(ref)
    return None


def policy_facts(p: dict) -> list[str]:
    """A location or period policy's settings as short facts ('timeZone: nzst'), for comparing and showing."""
    def when(v: Any) -> Any:
        if isinstance(v, dict) and "year" in v:
            return f"{v.get('year'):04}-{v.get('month') or 0:02}-{v.get('day') or 0:02} {v.get('hour') or 0:02}:{v.get('minute') or 0:02}"
        return v
    return sorted(f"{_label(k)}: {_val(v)}" for k, v in _flat({k: when(v) for k, v in p.items()}).items() if k != "name")


def objects_snapshot(live: list[dict], service_groups: list | None, ip_groups: list | None,
                     categories: list | None = None, unp: str | None = None, arp: dict | None = None,
                     location: list | None = None, period: list | None = None) -> dict:
    """The shared building blocks this list's rules use, as they are now: each service group's members (policy
    service -> protocol and port) and each IP group's ranges; and the IoT categories that send devices to this UNP.
    Compared later to catch edits made inside them."""
    sg_used, ipg_used = set(), set()
    for p in live:
        f = _flat(p)
        if f.get("condition.l4Services.serviceGroup"):
            sg_used.add(str(f["condition.l4Services.serviceGroup"]))
        for k in ("condition.l3Ips.dstIpGroup", "condition.l3Ips.srcIpGroup"):
            if f.get(k):
                ipg_used.add(str(f[k]))
    snap: dict = {"service_groups": {}, "ip_groups": {}}
    for g in service_groups or []:
        g = _obj(g, "serviceGroup")
        if g.get("name") in sg_used:
            members = []
            for s in g.get("services") or (g.get("data") or {}).get("services") or []:
                if not isinstance(s, dict):
                    members.append(str(s))
                    continue
                s = s.get("service") if isinstance(s.get("service"), dict) else s
                for side in ("dst", "src"):
                    sp = s.get(f"{side}ServicePort") or {}
                    if sp:
                        a, b = sp.get("startPort"), sp.get("endPort") or sp.get("startPort")
                        members.append(f"{s.get('name')}: {sp.get('protocol') or s.get('protocol')} {side} {a}" + (f"-{b}" if b != a else ""))
            snap["service_groups"][g["name"]] = sorted(members)
    for g in ip_groups or []:
        g = _obj(g, "ipGroup")
        if g.get("name") in ipg_used:
            snap["ip_groups"][g["name"]] = sorted(group_cidrs(g))
    for kind, word, rows in (("location_policies", "location", location), ("period_policies", "period", period)):
        if rows is not None and arp is not None:
            used = arp_policy_ref(arp, word)
            snap[kind] = {r.get("name"): policy_facts(r) for r in rows if isinstance(r, dict) and used
                          and used in (str(r.get("name")), str(r.get("id")))}
    if categories is not None and unp:
        snap["iot_categories"] = {c.get("name"): category_text(c) for c in categories
                                  if isinstance(c, dict) and c.get("accessRoleProfile") == unp}
    return snap


def objects_drift(before: dict, now: dict) -> list[str]:
    """What changed inside the shared service groups and IP groups since the designer last ran."""
    lines = []
    for kind, word in (("service_groups", "Service group"), ("ip_groups", "IP group"), ("iot_categories", "IoT category"),
                       ("location_policies", "Location policy"), ("period_policies", "Period policy")):
        if kind not in before or kind not in now:
            continue  # not read then, or can't be read now: nothing to compare
        b, n = before.get(kind) or {}, now.get(kind) or {}
        cat = kind != "service_groups" and kind != "ip_groups"
        for name in sorted(set(b) | set(n)):
            if name not in n:
                lines.append(f"{word} {name} " + (("no longer sends devices to this UNP, or is gone." if kind == "iot_categories"
                                                   else "is no longer used by this UNP, or is gone.") if cat
                                                  else "is no longer used by these rules, or is gone."))
                continue
            if name not in b:
                if cat:  # a rule naming a new group shows as changed already; a category has no rule
                    lines.append(f"{word} {name} " + ("now sends devices to this UNP" if kind == "iot_categories"
                                                      else "is now used by this UNP") + f" ({'; '.join(n[name])}).")
                continue
            gone, new = sorted(set(b[name]) - set(n[name])), sorted(set(n[name]) - set(b[name]))
            if gone or new:
                lines.append(f"{word} {name} changed in Cirrus: " + "; ".join(
                    x for x in (f"now has {', '.join(new)}" if new else "", f"no longer has {', '.join(gone)}" if gone else "") if x) + ".")
    return lines


def _overlap(a: dict, b: dict, sg_ports: dict) -> bool:
    """Whether some packet could match both rules (destination and service; erring towards yes)."""
    def nets(pol: dict) -> list | None:
        l3 = (pol.get("condition") or {}).get("l3Ips") or {}
        g = _l3_group(l3, "dst")
        if g:
            return [ipaddress.ip_network(c) for c in group_cidrs(g)] or None
        c = _cidr(l3.get("dstIpAddress"), l3.get("dstMask"))
        return [ipaddress.ip_network(c, strict=False)] if c else None

    def svcs(pol: dict) -> list | None:
        l4 = (pol.get("condition") or {}).get("l4Services") or {}
        sg = l4.get("serviceGroup")
        if isinstance(sg, dict) and (sg.get("name") or sg.get("id")):
            keys = sg_members(sg) or sg_ports.get(sg.get("name")) or []
            return [(p, "dst", x, y) for p, x, y in keys] or None
        proto = (l4.get("protocol") or "").upper()
        if not proto:
            return None
        if proto == "ICMP":
            return [("ICMP", None, 0, 0)]
        side = "src" if l4.get("srcPortRange") else "dst" if l4.get("dstPortRange") else None
        if not side:
            return [(proto, None, 0, 65535)]
        x, _, y = str(l4[f"{side}PortRange"]).partition(":")
        return [(proto, side, int(x), int(y or x))]

    na, nb = nets(a), nets(b)
    if na is not None and nb is not None and not any(x.overlaps(y) for x in na for y in nb):
        return False
    sa, sb = svcs(a), svcs(b)
    if sa is None or sb is None:
        return True
    for pa, sda, a1, a2 in sa:
        for pb, sdb, b1, b2 in sb:
            if pa != pb:
                continue
            if pa == "ICMP" or sda is None or sdb is None:
                return True
            if sda == sdb and a1 <= b2 and b1 <= a2:
                return True
    return False


def _share_commons(policies: list[dict], live: list[dict], unp: str, errors: list, warnings: list,
                   sg_ports: dict, shared_out: dict) -> list[dict]:
    """Turn the rules marked with a band into shared Com- rules (reusing one Cirrus already has that does the same),
    number this UNP's own rules between the bands, and warn where that changes which rule wins."""
    live_com = [p for p in live if is_common(p.get("name"))]
    by_key: dict = {}
    for lp in live_com:
        by_key.setdefault(_pol_key(lp), lp)
    taken = {str(p.get("name") or "").lower() for p in live}
    used = {lp.get("precedence") for lp in live_com}
    design_order: list[dict] = []
    seen: set = set()
    for p in policies:
        band = p.get("band")
        if not band:
            design_order.append(p)
            continue
        k = _pol_key(p["policy"])
        if k in seen:  # the same shared rule twice in one design: once is enough
            continue
        seen.add(k)
        hi, lo = COM_BANDS[band]
        lp = by_key.get(k)
        if lp and lo <= (lp.get("precedence") or 0) <= hi:
            p["policy"]["name"], p["policy"]["precedence"], p["reuse"] = lp["name"], lp["precedence"], True
            shared_out["reused"].append(lp["name"])
        else:
            base = (COM_PREFIX + p["ctail"])[:POLICY_NAME_MAX].rstrip("-")
            nm, j = base, 2
            while nm.lower() in taken:
                suf = f"-{j}"
                nm, j = base[: POLICY_NAME_MAX - len(suf)].rstrip("-") + suf, j + 1
            prec = next((x for x in range(hi, lo - 1, -1) if x not in used), None)
            if prec is None:
                errors.append(f"No free precedence left for shared rules between {lo} and {hi}; delete unused Com- rules first.")
                continue
            taken.add(nm.lower())
            used.add(prec)
            p["policy"]["name"], p["policy"]["precedence"] = nm, prec
            shared_out["new"].append(nm)
        design_order.append(p)
    own = [p for p in design_order if not p.get("band")]
    if len(own) > (OWN_TOP - OWN_LOW) // 10 + 1:
        errors.append(f"{len(own)} rules of this UNP's own; at most {(OWN_TOP - OWN_LOW) // 10 + 1} fit between the shared rules.")
    for k, p in enumerate(own):
        p["policy"]["precedence"] = OWN_TOP - 10 * k
        p["policy"]["name"] = _policy_name(unp, k + 1, p["tail"])
    # The bands can put a rule ahead of one the design listed first: say so where both could match a packet
    # and they disagree, since that packet's fate changes.
    told: set = set()
    for i, a in enumerate(design_order):
        for b in design_order[i + 1:]:
            pa, pb = a["policy"], b["policy"]
            if (pb["precedence"] > pa["precedence"] and pa["action"]["qos"]["disposition"] != pb["action"]["qos"]["disposition"]
                    and (a["why"], b["why"]) not in told and _overlap(pa, pb, sg_ports)):
                told.add((a["why"], b["why"]))
                warnings.append(f"With shared rules, '{b['why']}' ({pb['name']}) now comes before '{a['why']}' ({pa['name']}): "
                                "traffic matching both gets the first one's answer.")
    return sorted(design_order, key=lambda p: -p["policy"]["precedence"])


def _base_name(name: Any, unp: str) -> str:
    """A rule's name without its rebuild tag ('Pi-Test-r05-x' -> 'Pi-Test-05-x'); shared names as they are."""
    name = str(name or "")
    return name if is_common(name) else _retag(name, unp, "")


def drift(unp: str, expected: list[dict], live: list[dict], removed: Any = ()) -> dict:
    """What differs between the rules a stored design makes and the rules Cirrus has in the list now, by what
    each rule does (names and rebuild tags aside): changed, added by hand, missing, or in another order.
    removed: rule names taken out with 'remove' (the design still lists them)."""
    rm = {_base_name(n, unp) for n in removed or ()}
    exp = [p for p in expected if _base_name(p.get("name"), unp) not in rm]
    ek = {_full(p) for p in exp}
    lk = {_full(p) for p in live}
    exp_left = {_base_name(p.get("name"), unp): p for p in exp if _full(p) not in lk}
    out: dict = {"changed": [], "added": [], "missing": [], "order": False}
    for lp in sorted(live, key=lambda p: -(p.get("precedence") or 0)):
        if _full(lp) in ek:
            continue
        e = exp_left.pop(_base_name(lp.get("name"), unp), None)
        if e is None:
            # Same traffic, different settings: the design may name its rule differently (a shared rule gets a
            # '-2' twin when a scheduled one can't be reused), so pair them by what they match.
            what = _pol_key(lp)[:-1]
            k = next((k for k, p in exp_left.items() if _pol_key(p)[:-1] == what), None)
            e = exp_left.pop(k) if k is not None else None
        if e:
            out["changed"].append({"name": lp.get("name"), "now": describe_policy(lp), "design": describe_policy(e),
                                   "fields": field_diff(e, lp)})
        else:
            out["added"].append({"name": lp.get("name"), "text": describe_policy(lp)})
    out["missing"] = [{"name": p.get("name"), "text": describe_policy(p)} for p in exp_left.values()]
    both = ek & lk

    def seq(rules: list[dict]) -> list:
        s: list = []
        for p in sorted(rules, key=lambda p: -(p.get("precedence") or 0)):
            k = _full(p)
            if k in both and k not in s:
                s.append(k)
        return s
    out["order"] = seq(exp) != seq(live)
    out["in_sync"] = not (out["changed"] or out["added"] or out["missing"] or out["order"])
    return out


def _full(pol: dict) -> frozenset:
    """Every setting of a switch rule but its name and precedence (order is compared on its own)."""
    return frozenset((k, v) for k, v in _rflat(pol).items() if k not in ("name", "precedence"))


def _changed_item(c: dict) -> tuple:
    return ("changed", c["now"], c["design"], tuple(x for x in c.get("fields") or [] if not x.startswith("precedence:")))


def drift_lines(dr: dict) -> list[str]:
    """drift() as short lines for the panel."""
    lines = [f"Changed in Cirrus: {c['name']} " + (f"now '{c['now']}' (the design makes '{c['design']}')" if c['now'] != c['design'] else "")
             + ("; " if c['now'] != c['design'] and c.get('fields') else "") + "; ".join(c.get("fields") or []) + "."
             for c in dr.get("changed") or []]
    lines += [f"Added in Cirrus, not in the design: {a['name']} ('{a['text']}')." for a in dr.get("added") or []]
    lines += [f"In the design but not in Cirrus: {m['name']} ('{m['text']}')." for m in dr.get("missing") or []]
    if dr.get("order"):
        lines.append("The rules' order (precedence) in Cirrus differs from the design.")
    return lines + list(dr.get("unp") or []) + list(dr.get("objects") or [])


def _drift_items(dr: dict) -> frozenset:
    """drift() as a set of differences, by what the rules do (names change when a design is renumbered)."""
    return frozenset([_changed_item(c) for c in dr.get("changed") or []]
                     + [("added", a["text"]) for a in dr.get("added") or []]
                     + [("missing", m["text"]) for m in dr.get("missing") or []]
                     + ([("order",)] if dr.get("order") else []))


def rules_from_policy(pol: dict, ctx: dict, name: str = "") -> list[dict]:
    """Design rules that could make this live switch rule, likeliest first; [] when no design rule can (a source
    address, a protocol with no port). Only a guess: adopt() keeps one only if the rebuilt design matches Cirrus."""
    cond = pol.get("condition") or {}
    l3, l4 = cond.get("l3Ips") or {}, {k: v for k, v in (cond.get("l4Services") or {}).items() if v}
    if _unsayable(pol):
        return []
    action ="allow" if ((pol.get("action") or {}).get("qos") or {}).get("disposition") == "ACCEPT" else "block"
    proto = str(l4.get("protocol") or "").upper()
    sg = l4.get("serviceGroup")
    services: list[tuple[str, dict | None, bool]] = []  # (service id, custom, inbound)
    if isinstance(sg, dict) and sg.get("name"):
        services = [(SG_PREFIX + sg["name"], None, False)]
    elif proto == "ICMP":
        services = [("icmp", None, False)]
    elif not proto:
        services = [("any", None, False)]
    elif proto in ("TCP", "UDP"):
        rng = l4.get("srcPortRange") or l4.get("dstPortRange")
        if not rng:
            return []
        a, _, b = str(rng).partition(":")
        ports = a if not b or a == b else f"{a}-{b}"
        inbound = bool(l4.get("srcPortRange"))
        services = [(s["id"], None, inbound) for s in SERVICES if s["proto"] == proto and s["ports"] == ports]
        services.append(("custom", {"proto": proto, "ports": ports, "name": ""}, inbound))
    else:
        return []
    g = _l3_group(l3, "dst")
    cidr = _cidr(l3.get("dstIpAddress"), l3.get("dstMask"))
    if g:
        dests = [{"kind": "local"}]
    elif not cidr:
        dests = [{"kind": "any"}]
    else:
        dests = []
        ip = cidr[:-3] if cidr.endswith("/32") else None
        if ip and ip == ctx.get("ha_ip"):
            dests.append({"kind": "ha"})
        if ip and any(n.get("gateway") == ip for n in ctx.get("networks") or []):
            dests.append({"kind": "gateway"})
        dests += [{"kind": "network", "network_id": n["id"]} for n in ctx.get("networks") or [] if n.get("cidr") == cidr]
        dests.append({"kind": "cidr", "cidr": cidr})
    out = []
    for sid, custom, inbound in services:
        for d in dests:
            r: dict = {"action": action, "service": sid, "dest": d}
            if custom:
                r["custom"] = custom
            if inbound:
                r["inbound"] = True
            if name:
                r["name"] = name
            out.append(r)
    return out


def adopt(design: dict, live: list[dict], build: Any, drift_of: Any, ctx: dict) -> dict:
    """Pull simple Cirrus edits back into a stored design: a rule changed, added or deleted in Cirrus becomes the
    design rule that makes it. Each change is kept only when the design, rebuilt with it, differs from Cirrus in
    fewer ways and in no new way, so nothing is guessed. build(design) -> preview; drift_of(preview) -> drift().
    Shared Com- rules and order changes are left alone (they affect other UNPs, or need the designer)."""
    cur = {**design, "rules": [dict(r) for r in design.get("rules") or []]}
    pv = build(cur)
    dr = drift_of(pv) if pv.get("ok") else None
    if dr is None:
        return {"ok": False, "errors": ["The stored design can't be built now, so Cirrus can't be compared with it."] + (pv.get("errors") or []),
                "adopted": [], "left": [], "design": design}
    have = _drift_items(dr)
    adopted: list[str] = []
    left: list[str] = []

    def try_designs(cands: list[tuple[dict, str]]) -> bool:
        nonlocal cur, pv, dr, have
        for d, text in cands:
            p2 = build(d)
            if not p2.get("ok"):
                continue
            d2 = drift_of(p2)
            if d2 is None:
                continue
            i2 = _drift_items(d2)
            if i2 < have:  # fewer differences, and none it didn't have before
                cur, pv, dr, have = d, p2, d2, i2
                adopted.append(text)
                return True
        return False

    def rule_of(pol_name: str) -> int | None:
        names = [p.get("name") for p in pv.get("policies") or []]
        return (pv.get("policy_rules") or [])[names.index(pol_name)] if pol_name in names else None

    def with_rules(rules: list[dict]) -> dict:
        return {**cur, "rules": rules}

    by_name = {p.get("name"): p for p in live}
    for c in list(dr.get("changed") or []):
        if _changed_item(c) not in have:
            continue
        why = _unsayable(by_name.get(c["name"]) or {})
        if is_common(c["name"]):
            left.append(f"{c['name']} ('{c['now']}') is a shared rule other UNPs can use"
                        + (f", and {why}" if why else "") + "; change it back in Cirrus or in the designer.")
            continue
        if why:
            left.append(f"{c['name']} ('{c['now']}'): {why}; change it back in Cirrus or in the designer.")
            continue
        exp = next((p for p in pv.get("policies") or [] if describe_policy(p) == c["design"]), None)
        i = rule_of(exp.get("name")) if exp else None
        rules = cur["rules"]
        if not i:
            left.append(f"{c['name']} ('{c['now']}'): no single design rule makes it.")
            continue
        old = rules[i - 1]
        cands = [(with_rules([*rules[: i - 1], r, *rules[i:]]), f"Rule {i} now: {c['now']} (was {c['design']}).")
                 for r in rules_from_policy(by_name.get(c["name"]) or {}, ctx, old.get("name") or "")]
        if not try_designs(cands):
            left.append(f"{c['name']} ('{c['now']}'): its design rule makes more than this one switch rule, "
                        "or no design rule can say it; change it in the designer.")
    for m in list(dr.get("missing") or []):
        if ("missing", m["text"]) not in have:
            continue
        exp = next((p for p in pv.get("policies") or [] if describe_policy(p) == m["text"]), None)
        i = rule_of(exp.get("name")) if exp else None
        if i == 0:
            ok = try_designs([({**cur, "default_deny": False}, "'Block everything else' is off: its rule was deleted in Cirrus.")])
        elif i:
            rules = cur["rules"]
            ok = try_designs([(with_rules([*rules[: i - 1], *rules[i:]]), f"Rule {i} removed ({m['text']}): deleted in Cirrus.")])
        else:
            ok = False
        if not ok:
            left.append(f"{m['name']} ('{m['text']}') was deleted in Cirrus, but its design rule makes other switch rules too.")
    for a in list(dr.get("added") or []):
        if ("added", a["text"]) not in have:
            continue
        lp = by_name.get(a["name"]) or {}
        rules = cur["rules"]
        cands = [(with_rules([*rules[:k], r, *rules[k:]]), f"New rule {k + 1}: {a['text']} (added in Cirrus as {a['name']}).")
                 for r in rules_from_policy(lp, ctx) for k in range(len(rules), -1, -1)]
        if not try_designs(cands):
            why = _unsayable(lp)
            left.append(f"{a['name']} ('{a['text']}') was added in Cirrus, but " + (why or "no design rule makes it in that place") + ".")
    if dr.get("order"):
        left.append("The rules' order in Cirrus differs from the design; reorder them in the designer.")
    return {"ok": True, "errors": [], "adopted": adopted, "left": left, "design": cur, "drift": dr,
            "in_sync": dr.get("in_sync", False), "summary": pv.get("summary") or []}


def _is_catch_all_drop(pol: dict) -> bool:
    """A live policy that drops everything: no service, and no addresses or 0.0.0.0/0 both ways."""
    cond = pol.get("condition") or {}
    l3 = cond.get("l3Ips") or {}
    l4 = {k: v for k, v in (cond.get("l4Services") or {}).items() if v}
    wide = (all(l3.get(k) in (None, "", "0.0.0.0") for k in ("srcIpAddress", "srcMask", "dstIpAddress", "dstMask"))
            and not _l3_group(l3, "dst") and not _l3_group(l3, "src"))
    return ((pol.get("action") or {}).get("qos") or {}).get("disposition") == "DROP" and not l4 and wide


def _cidr(ip: Any, mask: Any) -> str | None:
    """'192.168.69.0' + '255.255.255.0' -> '192.168.69.0/24'; None for no address or 0.0.0.0/0."""
    if not ip or ip == "0.0.0.0":
        return None
    try:
        return str(ipaddress.ip_network(f"{ip}/{mask or '255.255.255.255'}", strict=False))
    except ValueError:
        return f"{ip}/{mask}"


def _l3_group(l3: dict, side: str) -> dict | None:
    """The IP group a rule's source or destination uses, if any ('useExisting…IpGroup' with the group)."""
    g = l3.get(f"{side}IpGroup")
    if l3.get(f"useExisting{side.capitalize()}IpGroup") and g:
        return g if isinstance(g, dict) else {"name": str(g)}
    return None


def _l3_side(l3: dict, side: str) -> str | None:
    g = _l3_group(l3, side)
    if g:
        cidrs = sorted(group_cidrs(g), key=lambda c: ipaddress.ip_network(c))
        return f"IP group {g.get('name') or '?'}" + (f" ({', '.join(cidrs)})" if cidrs else "")
    return _cidr(l3.get(f"{side}IpAddress"), l3.get(f"{side}Mask"))


def describe_policy(pol: dict) -> str:
    """One line for a live switch rule, e.g. 'Allow TCP 443 to anywhere' or 'Block ICMP to 10.0.0.0/8'."""
    cond = pol.get("condition") or {}
    l3 = cond.get("l3Ips") or {}
    l4 = cond.get("l4Services") or {}
    act = "Allow" if ((pol.get("action") or {}).get("qos") or {}).get("disposition") == "ACCEPT" else "Block"
    proto = (l4.get("protocol") or "").upper()

    def ports(r: Any) -> str:
        a, _, b = str(r).partition(":")
        return a if not b or a == b else f"{a}-{b}"

    sg = l4.get("serviceGroup")
    if isinstance(sg, dict) and (sg.get("name") or sg.get("id")):
        keys = sg_members(sg)
        svc = f"service group {sg.get('name') or sg.get('id')}" + (f" ({ports_text(keys)})" if keys else "")
    elif l4.get("srcPortRange"):
        svc = f"replies from {proto} {ports(l4['srcPortRange'])}".replace("  ", " ")
    elif l4.get("dstPortRange"):
        svc = f"{proto} {ports(l4['dstPortRange'])}".strip()
    else:
        svc = proto or "everything"
    dst = _l3_side(l3, "dst") or "anywhere"
    src = _l3_side(l3, "src")
    return f"{act} {svc} to {dst}" + (f" from {src}" if src else "") + _when_text(pol)


def _retag(name: str, unp: str, tag: str) -> str:
    """'Pi-Test-05-lan-ntp' -> 'Pi-Test-r05-lan-ntp' (tag 'r') and back (tag ''), within 22 characters, so a
    rebuilt list's rules can be created before the old ones are deleted."""
    m = re.match(r"^(.*?)-[a-z]?(\d{2})(?:-(.*))?$", name)
    n, rest = (int(m.group(2)), m.group(3) or "") if m else (0, name)
    num = f"-{tag}{n:02d}"
    base = unp[: POLICY_NAME_MAX - len(num)]
    return (base + num + ("-" + rest if rest else "")[: POLICY_NAME_MAX - len(base) - len(num)]).rstrip("-")


def build_rebuild(design: dict, live: list[dict], list_members: list[str], made: list[str], ctx: dict,
                  list_name_: str, shared: set[str] | None = None, taken: set[str] | None = None) -> dict:
    """Rebuild a UNP's policy list from its design: create the new switch rules (with names the live ones don't
    use), point the list at them in one update, then delete the old ones. The UNP itself is left alone.
    live/list_members: the list as Cirrus has it now; made: rule names the designer created; shared: rule names
    other policy lists use (never deleted). Sends nothing."""
    unp = design.get("name") or ""
    sub = {**ctx, "unps": [u for u in ctx.get("unps") or [] if u.lower() != unp.lower()]}
    pv = build_preview(design, sub)
    out = {k: pv.get(k) for k in ("ok", "errors", "warnings", "notes", "summary", "rule_precedence", "ip_group", "service_groups")}
    out.update({"requests": [], "new_policies": [], "old_policies": list(list_members), "list": list_name_, "policy_count": 0})
    if not pv["ok"]:
        return out
    if not design.get("rules"):
        out["ok"] = False
        out["errors"] = ["Keep at least one rule; to drop all rules, delete the UNP instead."]
        return out
    keep = [q for q in pv["requests"] if not q["path"].endswith(("/unified-policy-lists", "/arps"))]
    # The first name style (Pi-Test-05, Pi-Test-r05, Pi-Test-s05, ...) that no rule in Cirrus or the list uses,
    # so the new rules can be created before the old ones are deleted.
    busy = set(taken or ()) | set(list_members)
    names = [((q.get("body") or {}).get("policy") or {}).get("name") for q in keep]
    names = [n for n in names if n and not is_common(n)]  # shared rules keep their names
    # Alternate with the list's current style first ('' <-> 'r'), as before; then any free letter.
    now_r = any(re.match(rf"^{re.escape(unp[:POLICY_NAME_MAX - 4])}-r\d{{2}}", m) for m in list_members)
    order = ("", "s", "t", "u", "v", "w") if now_r else ("r", "s", "t", "u", "v", "w")
    tag = next((t for t in order if not any(_retag(n, unp, t) in busy for n in names)), None)
    if tag is None:
        out["ok"] = False
        out["errors"] = ["Every spare name style for these rules is taken in Cirrus; delete unused rules first."]
        return out
    for q in keep:
        pol = (q.get("body") or {}).get("policy")
        if pol:
            old = pol["name"]
            if not is_common(old):
                pol["name"] = _retag(old, unp, tag)
                q["purpose"] = q["purpose"].replace(old, pol["name"])
            out["new_policies"].append(pol["name"])
    # The list: every rule of the new design, shared ones Cirrus already has included (they aren't created).
    members = [m if is_common(m) else _retag(m, unp, tag) for m in pv.get("members") or out["new_policies"]]
    out["members"] = members
    out["shared"] = pv.get("shared")
    org = ctx.get("org_id") or "{orgId}"
    base = f"/ov/v1/organizations/{org}/network-configuration"
    keep.append({"method": "PUT", "path": f"{base}/unified-policy-lists",
                 "purpose": f"Point {list_name_} at the {len(members)} new rules (replacing {len(list_members)})",
                 "body": {"policyList": {"name": list_name_, "policies": members}, "assignments": _preview_assignments(pv)}})
    shared = shared or set()
    made_set = set(made)
    by = {p.get("name"): p for p in live}
    foreign = [n for n in list_members if n not in made_set and not is_common(n)]
    if foreign:
        out["warnings"].append(f"Not made by the designer, so taken out of {list_name_} but not deleted: {', '.join(foreign)}.")
    old = [n for n in list_members if n in made_set and n not in shared and not is_common(n)]
    ids = [(by.get(n) or {}).get("id") for n in old]
    ids = [int(i) if str(i).isdigit() else i for i in ids if i is not None]
    if ids:
        keep.append({"method": "DELETE", "path": f"{base}/unified-policies",
                     "purpose": f"Delete the {len(ids)} old switch rule{'s' if len(ids) > 1 else ''}", "body": {"ids": ids}})
    out["requests"] = keep
    out["policy_count"] = len(members)
    out["notes"] = [n for n in out["notes"] or [] if not n.startswith("Changes reach")] + [
        f"{len(list_members)} switch rules now; {len(members)} after the rebuild. The UNP and its VLAN don't change.",
        "Changes reach the switches at their next rediscovery, which can take up to an hour."]
    return out


def build_remove(live: list[dict], list_members: list[str], names: list[str], list_name_: str, org: str,
                 shared: set[str] | None = None) -> dict:
    """Take switch rules out of a UNP's policy list: the list is updated without them, then the rules themselves
    are deleted (unless another policy list also uses one, which is left in Cirrus). Sends nothing.
    live: the list's policies now; list_members: its member names now; shared: rule names other lists use."""
    out = {"ok": False, "errors": [], "warnings": [], "notes": [], "summary": [], "requests": [], "list": list_name_,
           "removed": [], "kept": []}
    names = list(dict.fromkeys(n for n in names if n))
    if not names:
        out["errors"].append("Tick at least one rule to remove.")
        return out
    missing = [n for n in names if n not in list_members]
    if missing:
        out["errors"].append(f"Not in {list_name_} now: {', '.join(missing)}.")
        return out
    left = [m for m in list_members if m not in names]
    if not left:
        out["errors"].append(f"That would empty {list_name_}; delete the UNP instead.")
        return out
    by = {p.get("name"): p for p in live}
    for n in sorted(names, key=lambda n: -((by.get(n) or {}).get("precedence") or 0)):
        p = by.get(n) or {}
        out["summary"].append(f"Remove {n} (precedence {p.get('precedence', '?')}): {describe_policy(p) if p else 'rule not readable'}")
        if p and _is_catch_all_drop(p):
            out["warnings"].append(f"{n} blocks everything no other rule allows. Without it the UNP allows all other traffic.")
    shared = shared or set()
    out["kept"] = [n for n in names if n in shared or is_common(n)]
    out["removed"] = [n for n in names if n not in out["kept"]]
    if [n for n in out["kept"] if n in shared]:
        out["notes"].append(f"Another policy list also uses {', '.join(n for n in out['kept'] if n in shared)}, so it's taken out of {list_name_} but not deleted.")
    if [n for n in out["kept"] if is_common(n) and n not in shared]:
        out["notes"].append(f"{', '.join(n for n in out['kept'] if is_common(n) and n not in shared)}: shared rule, so it's taken out of {list_name_} but left in Cirrus for other UNPs.")
    base = f"/ov/v1/organizations/{org}/network-configuration"
    out["requests"].append({"method": "PUT", "path": f"{base}/unified-policy-lists",
                            "purpose": f"Take {len(names)} rule{'s' if len(names) > 1 else ''} out of the policy list {list_name_}",
                            "body": {"policyList": {"name": list_name_, "policies": left}}})
    ids = [(by.get(n) or {}).get("id") for n in out["removed"]]
    ids = [int(i) if str(i).isdigit() else i for i in ids if i is not None]
    if ids:
        out["requests"].append({"method": "DELETE", "path": f"{base}/unified-policies",
                                "purpose": f"Delete the {len(ids)} removed switch rule{'s' if len(ids) > 1 else ''}",
                                "body": {"ids": ids}})
    out["notes"].append("Changes reach the switches at their next rediscovery, which can take up to an hour.")
    out["ok"] = True
    return out


def build_append(design: dict, new_rules: list[dict], live: list[dict], ctx: dict, list_name_: str, list_members: list[str]) -> dict:
    """Add rules to a UNP the designer made, without touching its existing rules.
    design: the stored design; new_rules: rules in the design format; live: the list's policies as Cirrus has them
    now (name, precedence, condition, action); list_members: the list's policy names now.
    The new rules go after the existing ones and above a final block-everything rule, in the free precedence
    numbers between them. Returns {ok, errors, warnings, notes, summary, requests, new_policies, ...}. Sends nothing."""
    unp = design.get("name") or ""
    out = {"ok": False, "errors": [], "warnings": [], "notes": [], "summary": [], "requests": [], "policy_count": 0,
           "new_policies": [], "rule_precedence": {}}
    if not new_rules:
        out["errors"].append("Add at least one rule.")
        return out
    if not live:
        out["errors"].append(f"Couldn't read {list_name_}'s current rules from Cirrus, so there's nowhere safe to put new ones.")
        return out
    sub = {**ctx, "unps": [u for u in ctx.get("unps") or [] if u.lower() != unp.lower()]}
    # A list built with shared rules gets its new rules the same way; an older list keeps its own numbering.
    use_common = any(is_common(m) for m in list_members)
    pv = build_preview({**design, "rules": new_rules, "default_deny": False, "common": use_common}, sub)
    out["errors"] = pv["errors"]
    out["warnings"] = [w for w in pv["warnings"] if w.startswith(("Rule ", "With shared rules"))]
    out["notes"] = [n for n in pv["notes"] if n.startswith(("Rule ", "Shared rules", "Cirrus's IP groups")) or "service port" in n
                    or "IP group" in n or "service group" in n]
    out["ip_group"] = pv.get("ip_group")
    out["service_groups"] = pv.get("service_groups")
    if use_common and pv.get("shared") is None and not out["errors"]:
        out["errors"].append(f"{list_name_} uses shared rules, but Cirrus's rules couldn't be read to place new ones; try again shortly.")
    if out["errors"]:
        return out
    groups = [q for q in pv["requests"] if q["path"].endswith("/ip-groups")]
    ports = [q for q in pv["requests"] if q["path"].endswith(("/service-ports", "/policy-services", "/service-groups"))]
    pols = [q for q in pv["requests"] if q["path"].endswith("/unified-policies")]
    if use_common:
        return _append_shared(out, pv, groups, ports, pols, live, list_members, unp, design, ctx, list_name_)

    # Where they go: below every existing rule, above a final catch-all drop (if the list ends with one).
    ordered = sorted(live, key=lambda p: p.get("precedence") or 0, reverse=True)
    last = ordered[-1]
    if _is_catch_all_drop(last):
        hi = ordered[-2].get("precedence") if len(ordered) > 1 else 65535
        lo = last.get("precedence") or 0
        where = f"after the existing rules, above {last.get('name')} (block everything else)"
    else:
        hi, lo = last.get("precedence") or 0, 0
        where = "after the existing rules (the list has no final block rule)"
    free = list(range(hi - 1, lo, -1))
    if len(pols) > len(free):
        out["errors"].append(f"{len(pols)} new switch rules but only {len(free)} free precedence numbers between {lo} and {hi}; "
                             "recreate the UNP with the new rules instead.")
        return out

    # Numbers continue from the highest NN already used in the list's names.
    base = unp[: POLICY_NAME_MAX - 3]
    used = [int(m.group(1)) for p in live if (m := re.match(rf"^{re.escape(base)}-(\d\d)(?:-|$)", p.get("name") or ""))]
    start = (max(used) if used else len(live)) + 1
    if start + len(pols) - 1 > 99:
        out["errors"].append("The rule numbers would pass 99; recreate the UNP instead.")
        return out
    taken = {p.get("name") for p in live}
    new_names = []
    for k, q in enumerate(pols):
        pol = q["body"]["policy"]
        old = pol["name"]
        new = f"{base}-{start + k:02d}" + old[len(f"{base}-{k + 1:02d}"):]
        if new in taken:
            out["errors"].append(f"{new} already exists in the list.")
        pol["name"], pol["precedence"] = new, free[k]
        new_names.append(new)
        q["purpose"] = re.sub(r"^Switch rule: ", f"Switch rule {new} (precedence {free[k]}): ", q["purpose"])
    if out["errors"]:
        return out

    offset = len(design.get("rules") or [])
    out["summary"] = [re.sub(r"^(\d+)\.", lambda m: f"{int(m.group(1)) + offset}.", s) for s in pv["summary"]]
    out["notes"].append(f"The new rules go {where}: precedence {free[len(pols) - 1]}–{free[0]}. Existing rules are not changed.")
    out["notes"].append("Changes reach the switches at their next rediscovery, which can take up to an hour.")
    org = ctx.get("org_id") or "{orgId}"
    members = [*list_members, *new_names]
    out["requests"] = [*groups, *ports, *pols, {
        "method": "PUT", "path": f"/ov/v1/organizations/{org}/network-configuration/unified-policy-lists",
        "purpose": f"Add the {len(new_names)} new rule{'s' if len(new_names) > 1 else ''} to the policy list {list_name_}",
        "body": {"policyList": {"name": list_name_, "policies": members}, "assignments": _preview_assignments(pv)}}]
    out.update(ok=True, policy_count=len(pols), new_policies=new_names, list=list_name_,
               # The preview numbered its rules (total - index) * 10; map those onto the real numbers used here.
               rule_precedence={str(int(k) + offset): [free[len(pols) - a // 10], free[len(pols) - b // 10]]
                                for k, (a, b) in pv["rule_precedence"].items() if k != "deny"})
    return out


def _append_shared(out: dict, pv: dict, groups: list, ports: list, pols: list, live: list[dict], list_members: list[str],
                   unp: str, design: dict, ctx: dict, list_name_: str) -> dict:
    """build_append for a list with shared rules: shared rules join in their bands (made only if Cirrus lacks
    them), this UNP's new rules go below its existing own rules, above the shared 'local addresses' drops."""
    own_q = [q for q in pols if not is_common(q["body"]["policy"]["name"])]
    live_own = [p for p in live if not is_common(p.get("name"))]
    lowest = min((p.get("precedence") or 0 for p in live_own), default=OWN_TOP + 10)
    room = lowest - OWN_LOW
    step = 10 if room // 10 >= len(own_q) else 1
    free = list(range(lowest - step, OWN_LOW - 1, -step))
    if len(own_q) > len(free):
        out["errors"].append(f"{len(own_q)} new rules but only {len(free)} free precedence numbers below {lowest}; rebuild the UNP instead.")
        return out
    base = unp[: POLICY_NAME_MAX - 3]
    used = [int(m.group(1)) for p in live if (m := re.match(rf"^{re.escape(base)}-(\d\d)(?:-|$)", p.get("name") or ""))]
    start = (max(used) if used else len(live_own)) + 1
    if start + len(own_q) - 1 > 99:
        out["errors"].append("The rule numbers would pass 99; rebuild the UNP instead.")
        return out
    taken = {p.get("name") for p in live}
    new_own = []
    for k, q in enumerate(own_q):
        pol = q["body"]["policy"]
        old = pol["name"]
        new = f"{base}-{start + k:02d}" + old[len(f"{base}-{k + 1:02d}"):]
        if new in taken:
            out["errors"].append(f"{new} already exists in the list.")
        pol["name"], pol["precedence"] = new, free[k]
        new_own.append(new)
        q["purpose"] = re.sub(r"^Switch rule: ", f"Switch rule {new} (precedence {free[k]}): ", q["purpose"])
    if out["errors"]:
        return out
    joins = [m for m in pv.get("members") or [] if is_common(m) and m not in list_members]
    offset = len(design.get("rules") or [])
    out["summary"] = [re.sub(r"^(\d+)\.", lambda m: f"{int(m.group(1)) + offset}.", s) for s in pv["summary"]]
    if own_q:
        out["notes"].append(f"This UNP's new rules go below its own existing rules: precedence {free[len(own_q) - 1]}–{free[0]}. "
                            "Existing rules are not changed.")
    if joins:
        out["notes"].append(f"Shared rules join the list in their fixed places: {', '.join(joins)}.")
    out["notes"].append("Changes reach the switches at their next rediscovery, which can take up to an hour.")
    org = ctx.get("org_id") or "{orgId}"
    added = [*new_own, *joins]
    if not added:
        out["errors"].append(f"{list_name_} already has all of these rules.")
        return out
    members = [*list_members, *added]
    out["requests"] = [*groups, *ports, *pols, {
        "method": "PUT", "path": f"/ov/v1/organizations/{org}/network-configuration/unified-policy-lists",
        "purpose": f"Add the {len(added)} new rule{'s' if len(added) > 1 else ''} to the policy list {list_name_}",
        "body": {"policyList": {"name": list_name_, "policies": members}, "assignments": _preview_assignments(pv)}}]
    rp: dict[str, list[int]] = {}
    for q in pols:
        m = re.search(r"rule (\d+)", q["purpose"])
        prec = q["body"]["policy"]["precedence"]
        if m:
            lo_hi = rp.setdefault(str(int(m.group(1)) + offset), [prec, prec])
            lo_hi[0], lo_hi[1] = max(lo_hi[0], prec), min(lo_hi[1], prec)
    out.update(ok=True, policy_count=len(pols), new_policies=[q["body"]["policy"]["name"] for q in pols], list=list_name_,
               members=members, shared=pv.get("shared"), rule_precedence=rp)
    return out


def request_kind(q: dict) -> str:
    """Which record a designer request adds to: groups (IP groups), policy_services, service_groups, ports,
    policies, list, arp; 'change' for updates and deletes."""
    path, b = q.get("path") or "", q.get("body") or {}
    if q.get("method") != "POST":
        return "change"
    for suffix, kind in (("/ip-groups", "groups"), ("/policy-services", "policy_services"),
                         ("/service-groups", "service_groups"), ("/service-ports", "ports")):
        if path.endswith(suffix):
            return kind
    return "arp" if "arp" in b else "list" if "policyList" in b else "policies" if "policy" in b else "ports"


def track_done(done: dict, q: dict, made: dict | None = None) -> None:
    """Note what a request Cirrus accepted created, for undo and for the UNP's record."""
    kind = request_kind(q)
    body = q.get("body") or {}
    if kind == "arp":
        done["arp"] = (made or {}).get("arp") or body["arp"].get("arpName")
    elif kind == "list":
        done["list"] = (made or {}).get("list") or body["policyList"].get("name")
    elif kind == "policies":
        # Shared rules are noted apart: deleting this UNP (or rebuilding it) must leave them for the others.
        done.setdefault("commons" if is_common(body["policy"]["name"]) else "policies", []).append(body["policy"]["name"])
    elif kind != "change":
        done.setdefault(kind, []).append(body.get("name"))


def keep_record(done: dict, rec: dict | None = None) -> dict:
    """What a run created -> the UNP's record. IP groups, policy services and service groups go under keys that
    deleting the UNP leaves alone (like service ports they may be shared); only an undo deletes them."""
    rec = dict(rec or {})
    keys = {"groups": "ip_groups", "policy_services": "policy_services_made", "service_groups": "service_groups_made",
            "commons": "commons_made"}
    for k, v in done.items():
        if k in keys or k in ("ports", "policies"):
            key = keys.get(k, k)
            rec[key] = [*(rec.get(key) or []), *v]
        else:
            rec[k] = v
    return rec


def created_names(preview: dict) -> dict:
    """What a preview's requests create, by name: {arp, list, policies, ports}."""
    out: dict[str, Any] = {"arp": None, "list": None, "policies": [], "ports": [], "groups": [],
                           "policy_services": [], "service_groups": []}
    for q in preview.get("requests") or []:
        b = q.get("body") or {}
        if request_kind(q) in ("groups", "policy_services", "service_groups"):
            out[request_kind(q)].append(b.get("name"))
        elif "arp" in b:
            out["arp"] = b["arp"].get("arpName")
        elif "policyList" in b:
            out["list"] = b["policyList"].get("name")
        elif "policy" in b:
            if not is_common(b["policy"].get("name")):  # shared rules are never this UNP's to delete
                out["policies"].append(b["policy"].get("name"))
        elif q["path"].endswith("/service-ports"):
            out["ports"].append(b.get("name"))
    return out


def row_name_id(row: Any) -> tuple[str | None, Any]:
    """(name, id) of a unified policy or policy list row, flat or wrapped in {policy:{}} / {policyList:{}}."""
    if not isinstance(row, dict):
        return None, None
    obj = row.get("policy") or row.get("policyList") or row
    if not isinstance(obj, dict):
        obj = row
    return obj.get("name") or row.get("name"), obj.get("id", row.get("id"))


def _dest_nets(rule: dict, gw_ip: str | None, ha_ip: str | None, nets: dict) -> list | str | None:
    """A rule's destinations: "any", "internet", a list of networks, or None if unknown."""
    d = rule.get("dest") or {"kind": "any"}
    k = d.get("kind") or "any"
    try:
        if k in ("any", "internet"):
            return k
        if k == "local":
            return [ipaddress.IPv4Network(r) for r in PRIVATE_RANGES]
        if k == "gateway" and gw_ip:
            return [ipaddress.IPv4Network(f"{gw_ip}/32")]
        if k == "ha" and ha_ip:
            return [ipaddress.IPv4Network(f"{ha_ip}/32")]
        if k == "network" and d.get("network_id") in nets:
            return [ipaddress.IPv4Network(nets[d["network_id"]]["cidr"])]
        if k == "cidr":
            return [ipaddress.IPv4Network(str(d.get("cidr") or "").strip(), strict=False)]
    except ValueError:
        return None
    return None


def _is_block_all(rule: dict) -> bool:
    return rule.get("action") != "allow" and (rule.get("service") or "any") == "any" and (rule.get("dest") or {}).get("kind", "any") == "any"


def _allows_all(rule: dict) -> bool:
    """An allow of anything to anywhere or to the internet: nothing reaches a later catch-all deny."""
    return rule.get("action") == "allow" and (rule.get("service") or "any") == "any" and (rule.get("dest") or {}).get("kind", "any") in ("any", "internet")


def _shadowed(rules: list[dict], gw_ip, ha_ip, nets: dict, iana: dict, extra: dict | None = None) -> list[str]:
    """Rules that can never match because an earlier 'anything' rule already catches all their traffic."""
    out = []
    for j, later in enumerate(rules):
        ld = _dest_nets(later, gw_ip, ha_ip, nets)
        if ld is None:
            continue
        svc = _service(later, iana, extra)
        what = _svc_label(svc) if svc else "its service"
        seen_nets: list = []  # destinations already decided for all traffic by earlier rules
        seen_internet = False
        for i, early in enumerate(rules[:j]):
            if (early.get("service") or "any") != "any":
                continue
            ed = _dest_nets(early, gw_ip, ha_ip, nets)
            covered = (
                ed == "any"
                or (ed == "internet" and ld == "internet")
                or (isinstance(ed, list) and isinstance(ld, list) and all(any(n.subnet_of(e) for e in ed) for n in ld))
            )
            if covered:
                verb = "allows" if early.get("action") == "allow" else "blocks"
                out.append(f"Rule {j + 1} ({what}) never matches: rule {i + 1} already {verb} all of that traffic. Move it above rule {i + 1}.")
                break
            if ed == "internet":
                seen_internet = True
            elif isinstance(ed, list):
                seen_nets.extend(ed)
            local_done = all(any(ipaddress.IPv4Network(r).subnet_of(e) for e in seen_nets) for r in PRIVATE_RANGES)
            if ld == "any" and seen_internet and local_done:
                out.append(f"Rule {j + 1} ({what}) never matches: the rules above it already decide all local and internet traffic. Move it higher.")
                break
    return out


def _policy(unp: str, n: int, svc: dict, proto: str | None, rng: tuple[int, int] | None, action: str,
            dst: ipaddress.IPv4Network | None, why: str, tail: str = "rule", inbound: bool = False,
            group: dict | None = None) -> dict:
    cond: dict[str, Any] = {}
    if group is not None:
        # Matches a rule hand-built in Cirrus with an existing IP group ("private-subnets"), as read back.
        cond["l3Ips"] = {"useExistingDstIpGroup": True, "dstIpGroup": _group_ref(group)}
    elif dst is not None and dst.prefixlen:
        addr, mask = _mask(dst)
        cond["l3Ips"] = {"dstIpAddress": addr, "dstMask": mask}
    if svc["proto"] == "ICMP":
        cond["l4Services"] = {"protocol": "ICMP"}
    elif svc["proto"] == "GROUP":
        # As a rule hand-built in Cirrus with "Web browsing" reads back (less the group copy it embeds); the
        # coordinator fills in the id of a group created earlier in the same run.
        cond["l4Services"] = {"serviceGroup": {"name": svc["sg"], "type": "USE_EXISTING", **({"id": svc["sg_id"]} if svc.get("sg_id") else {})}}
    elif proto:
        cond["l4Services"] = {"protocol": proto}
        if rng:
            a, b = rng
            # Cirrus stores "22:22" even for one port. An inbound rule matches the device's replies, whose source
            # port is the service port (srcPortRange mirrors dstPortRange; unverified until a create is read back).
            cond["l4Services"]["srcPortRange" if inbound else "dstPortRange"] = f"{a}:{b}"
    if not cond:
        # "Anything to anywhere": Cirrus stores it as 0.0.0.0/0 both ways (from a hand-built "Drop everything").
        cond["l3Ips"] = {"srcIpAddress": "0.0.0.0", "srcMask": "0.0.0.0", "dstIpAddress": "0.0.0.0", "dstMask": "0.0.0.0"}
    pol = {
        "name": _policy_name(unp, n, tail),
        "condition": cond,
        # Shapes match policies hand-built in Cirrus ("Block SSH" and "Allow ICMP"): action.qos with DROP/ACCEPT,
        # YES/IGNORE flags. Cirrus leaves reflexive at IGNORE for allow rules too, so the designer does the same.
        # No priority: Cirrus reads hand-built rules back with priority 0 but refuses 0 on create (1-7 only);
        # leaving it out keeps the packets' own priority.
        "action": {"qos": {"disposition": action.upper()}},
        "advancedOptions": {"enabled": "YES", "reflexive": "IGNORE",
                            "logMatches": "NO", "save": "YES", "sendTrap": "IGNORE", "defaultList": "NO"},
        "validityPeriod": {"type": "ALL_THE_TIME"},
    }
    return {"policy": pol, "why": why, "tail": tail, "svc_name": svc["name"] if svc["name"] else f"{proto or ''} port".strip()}


def _assignment(targets: list[dict], vlan: int | None) -> dict:
    # Only the fields the API spec lists for a write (site and serial are read-side extras).
    mapping = {"mappingType": "Vlan", "useExistingTunnel": False, "vlans": [str(vlan or 0)]}
    groups = [{"deviceGroupId": t["group_id"], "vlanTunnelMapping": mapping} for t in targets if t.get("group_id")]
    devices = [{"deviceMac": t["device_mac"], "vlanTunnelMapping": mapping} for t in targets if t.get("device_mac")]
    mode = "DEVICE_GROUP_AND_DEVICE" if groups and devices else "DEVICE_GROUP" if groups else "DEVICE_MAC"
    return {"deviceGroups": groups, "devices": devices, "mode": mode}


def _policy_assignment(targets: list[dict]) -> dict:
    # Policy lists take siteId on each entry (Cirrus refuses without it) and deviceSN on devices; ARPs take neither.
    groups = [{"deviceGroupId": t["group_id"], "siteId": t.get("site_id")} for t in targets if t.get("group_id")]
    devices = [{"deviceMac": t["device_mac"], "deviceSN": t.get("device_sn"), "siteId": t.get("site_id")}
               for t in targets if t.get("device_mac")]
    mode = "DEVICE_GROUP_AND_DEVICE" if groups and devices else "DEVICE_GROUP" if groups else "DEVICE_MAC"
    return {"deviceGroups": groups, "devices": devices, "mode": mode}


def _obj(row: Any, key: str) -> dict:
    """A Cirrus row's body, flat or wrapped in {key: {...}}."""
    if not isinstance(row, dict):
        return {}
    inner = row.get(key)
    return inner if isinstance(inner, dict) else row


def _member_names(obj: dict, *keys: str) -> list[str]:
    for k in keys:
        if obj.get(k):
            return [m if isinstance(m, str) else ((m or {}).get("service") or m or {}).get("name") for m in obj[k]]
    return []


def policy_audit(policies: list, lists: list, arps: list, ip_groups: list | None = None,
                 service_groups: list | None = None, policy_services: list | None = None,
                 service_ports: list | None = None, categories: list | None = None,
                 location_policies: list | None = None, period_policies: list | None = None) -> dict:
    """Which Cirrus policy objects are in use and which aren't (a read; nothing is sent).

    A switch rule is used when a rule list holds it; a list when an Access Role Profile (UNP) points at it;
    an IP group, service group, policy service or custom service port when something above it names it.
    """
    lists_by_rule: dict[str, list[str]] = {}
    list_rows = []
    for r in lists or []:
        o = _obj(r, "policyList")
        members = _member_names(o, "policies", "policiesData")
        for m in members:
            lists_by_rule.setdefault(m, []).append(o.get("name"))
        list_rows.append({"name": o.get("name"), "id": o.get("id"), "rules": len(members), "default": o.get("defaultList") in ("YES", True)})
    arps_by_list: dict[str, list[str]] = {}
    for a in arps or []:
        pl = a.get("policyList")
        n = pl.get("name") if isinstance(pl, dict) else pl
        if n:
            arps_by_list.setdefault(n, []).append(a.get("arpName") or a.get("name"))
    ipg_use: dict[str, list[str]] = {}
    sg_use: dict[str, list[str]] = {}
    ps_use: dict[str, list[str]] = {}
    port_use: dict[str, list[str]] = {}
    rule_rows = []
    for r in policies or []:
        o = _obj(r, "policy")
        name = o.get("name")
        c = o.get("condition") or {}
        l3, l4 = c.get("l3Ips") or {}, c.get("l4Services") or {}
        for k in ("dstIpGroup", "srcIpGroup", "mCastIpGroup"):
            if isinstance(l3.get(k), dict) and l3[k].get("name"):
                ipg_use.setdefault(l3[k]["name"], []).append(name)
        sg = l4.get("serviceGroup")
        if isinstance(sg, dict) and sg.get("name"):
            sg_use.setdefault(sg["name"], []).append(name)
        ps = l4.get("service")
        if isinstance(ps, dict) and ps.get("name"):
            ps_use.setdefault(ps["name"], []).append(name)
        for k in ("dstPortName", "srcPortName"):
            if l4.get(k):
                port_use.setdefault(l4[k], []).append(name)
        in_lists = lists_by_rule.get(name, [])
        rule_rows.append({"name": name, "id": o.get("id"), "lists": in_lists,
                          "switches": len(r.get("assignments") or o.get("assignments") or []),
                          "used": bool(in_lists) or o.get("advancedOptions", {}).get("defaultList") == "YES"})
    for g in service_groups or []:
        go = _obj(g, "serviceGroup")
        for m in _member_names(go, "services") or _member_names(go.get("data") or {}, "services"):
            ps_use.setdefault(m, []).append(f"group {go.get('name')}")
    for p in policy_services or []:
        po = _obj(p, "policyService")
        for k in ("dstServicePort", "srcServicePort"):
            sp = po.get(k)
            if isinstance(sp, dict) and sp.get("name"):
                port_use.setdefault(sp["name"], []).append(f"service {po.get('name')}")

    def rows(items, key, use):
        out = []
        for it in items or []:
            o = _obj(it, key)
            n = o.get("name")
            out.append({"name": n, "id": o.get("id"), "used_by": use.get(n, [])})
        return out

    custom_ports = [p for p in service_ports or [] if not (p.get("isDefault") or p.get("default") or p.get("predefined"))]
    for lr in list_rows:
        lr["profiles"] = arps_by_list.get(lr["name"], [])
    live_lists = {lr["name"] for lr in list_rows if lr["profiles"] or lr["default"]}
    for rr in rule_rows:
        rr["live"] = any(n in live_lists for n in rr["lists"])
    out = {
        "rules": rule_rows,
        "lists": list_rows,
        "ip_groups": rows(ip_groups, "ipGroup", ipg_use) if ip_groups is not None else None,
        "service_groups": rows(service_groups, "serviceGroup", sg_use) if service_groups is not None else None,
        "policy_services": rows(policy_services, "policyService", ps_use) if policy_services is not None else None,
        "custom_service_ports": [{"name": p.get("name"), "id": p.get("id"), "protocol": p.get("protocol"),
                                  "port": p.get("startPort"), "used_by": port_use.get(p.get("name"), [])} for p in custom_ports],
    }
    arp_names = {(_obj(a, "arp")).get("arpName") for a in arps or []}
    out["iot_categories"] = None if categories is None else [
        {"name": c.get("name"), "custom": c.get("type") == "CUSTOM", "matches": c.get("hierarchyMapping") or [],
         "unp": c.get("accessRoleProfile") or None, "enforced": bool(c.get("enforcementStatus")),
         "macs": len(c.get("macMapping") or []), "unp_missing": bool(c.get("accessRoleProfile")) and c.get("accessRoleProfile") not in arp_names}
        for c in categories if isinstance(c, dict)]
    for kind, word, rows_ in (("location_policies", "location", location_policies), ("period_policies", "period", period_policies)):
        if rows_ is None:
            out[kind] = None
            continue
        users: dict = {}
        for a in arps or []:
            ao = _obj(a, "arp")
            ref = arp_policy_ref(ao, word)
            if ref:
                users.setdefault(ref, []).append(ao.get("arpName"))
        out[kind] = [{"name": r.get("name"), "id": r.get("id"), "settings": policy_facts(r),
                      "used_by": users.get(str(r.get("name")), []) + users.get(str(r.get("id")), [])}
                     for r in rows_ if isinstance(r, dict)]
    out["unused"] = {
        "rules": [r["name"] for r in rule_rows if not r["used"]],
        "rules_only_in_unused_lists": [r["name"] for r in rule_rows if r["used"] and not r["live"] and r["lists"]],
        "lists": [lr["name"] for lr in list_rows if not lr["profiles"] and not lr["default"]],
        **{k: [x["name"] for x in (out[k] or []) if not x["used_by"]] for k in ("ip_groups", "service_groups", "policy_services", "custom_service_ports",
                                                                                 "location_policies", "period_policies")},
    }
    return out


def list_assignments(pa: dict | None) -> list[dict]:
    """A policy list POST's `assignment` ({deviceGroups, devices, mode}) as the `assignments` a list PUT takes.
    Without these a PUT changes the list's members but Cirrus deploys the new rules to no switch."""
    out: list[dict] = []
    for g in (pa or {}).get("deviceGroups") or []:
        out.append({"mode": "DEVICE_GROUP", "groupId": g.get("deviceGroupId"), "siteId": g.get("siteId"), "assignmentType": "ASSIGN"})
    for d in (pa or {}).get("devices") or []:
        out.append({"mode": "DEVICE_MAC", "deviceMac": d.get("deviceMac"), "serialNumber": d.get("deviceSN"),
                    "siteId": d.get("siteId"), "assignmentType": "ASSIGN"})
    return out


def _preview_assignments(pv: dict) -> list[dict]:
    for q in pv.get("requests") or []:
        if q.get("path", "").endswith("/unified-policy-lists") and (q.get("body") or {}).get("assignment"):
            return list_assignments(q["body"]["assignment"])
    return []


# Plain settings of an existing UNP sent back unchanged when it is re-sent (never its rules or captive portal).
ARP_RESEND_KEEP = ("arpName", "mappingType", "authFlag", "mobileTag", "redirectStatus", "dhcpOption82Status", "childStatus",
                   "inactivityInterval", "clientSessionLogging", "walledGarden", "clientIsolationAllowedList",
                   "bandwidthControl", "useExistingAclAndQos", "useExistingLocationPolicy", "useExistingPeriodPolicy")


def arp_resend(detail: dict, list_name_: str, members: list[str], org: str) -> dict | None:
    """Re-send a UNP after its policy list changed. Seen live: a list update Cirrus reports SUCCESSFUL can leave
    the switch on the old rules; pushing the UNP again (as re-applying it in the web app does) is what reached
    the switch. detail: the UNP as Cirrus returns it by name or id ({arp, assignments}). Every switch / group
    assignment is sent back as it is, so none is dropped. None when the UNP has no assignment to push to."""
    src = detail.get("arp") if isinstance(detail.get("arp"), dict) else detail
    name = src.get("arpName") or src.get("name")
    out_assign: list[dict] = []
    for a in detail.get("assignments") or []:
        if not isinstance(a, dict):
            continue
        vt = a.get("vlanTunnelMapping") or {}
        entry = {"mode": a.get("mode"), "assignmentType": "ASSIGN"}
        if a.get("mode") == "DEVICE_MAC" and a.get("deviceMac"):
            entry["deviceMac"] = a["deviceMac"]
        elif a.get("mode") == "DEVICE_GROUP" and (a.get("groupId") or (a.get("group") or {}).get("id")):
            entry["groupId"] = a.get("groupId") or a["group"]["id"]
        else:
            continue
        if vt:
            entry["vlanTunnelMapping"] = {"mappingType": vt.get("mappingType") or "Vlan",
                                          "useExistingTunnel": bool(vt.get("useExistingTunnel")),
                                          **({"vlans": [str(v) for v in vt["vlans"]]} if vt.get("vlans") else {}),
                                          **({k: vt[k] for k in ("tunnelName", "tunnelId") if vt.get(k)})}
        out_assign.append(entry)
    if not name or not out_assign:
        return None
    arp = {k: src[k] for k in ARP_RESEND_KEEP if k in src}
    arp.update({"arpName": name, "useExistingPolicyList": True, "policyList": {"name": list_name_, "policies": list(members)}})
    arp.setdefault("mappingType", "Vlan")
    where = ", ".join(a.get("deviceMac") or a.get("groupId") for a in out_assign)
    return {"method": "PUT", "path": f"/ov/v1/organizations/{org}/network-configuration/arps",
            "purpose": f"Re-send the UNP {name} so the switch picks up the new list ({where})",
            "soft": True, "body": {"arp": arp, "assignments": out_assign}}
