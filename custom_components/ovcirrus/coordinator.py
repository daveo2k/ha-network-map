"""Data coordinator for OmniVista Cirrus."""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import pathlib
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.helpers.storage import Store
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .access import add_seen_vlans, parse_alerts, parse_sessions, parse_unps, ssid_inventory
from .api import CirrusApiError, CirrusAuthError, CirrusClient, CirrusError, CirrusForbiddenError
from .assets import AssetCache
from .history import RateHistory
from .statsdb import LinkStatsDB
from . import snmp
from .insights import DEFAULT_RULES, DEFAULT_SUSTAINED_MBPS, DISMISS_SECONDS, InsightEngine
from .const import (
    EVENT_INSIGHT,
    CONF_INSIGHT_RULES,
    CONF_INSIGHT_SUSTAINED,
    STATS_DB_FILE,
    CONF_STATS_HISTORY,
    CONF_STATS_KEEP_DAYS,
    DEFAULT_STATS_KEEP_DAYS,
    CONF_LINK_STATS,
    CONF_PORT_STATS_INTERVAL,
    DEFAULT_PORT_STATS_INTERVAL,
    CONF_DISCOVERY_INTERVAL,
    CONF_DNS_MODE,
    CONF_DNS_PREFER,
    CONF_DNS_SERVERS,
    CONF_DNS_SHORT,
    CONF_MANUAL_DEVICES,
    CONF_ORG_ID,
    CONF_SCAN_INTERVAL,
    CONF_SITE_IDS,
    CONF_SNMP_AUTH_KEY,
    CONF_SNMP_AUTH_PROTO,
    CONF_SNMP_ENABLED,
    CONF_SNMP_PORT,
    CONF_SNMP_PRIV_KEY,
    CONF_SNMP_PRIV_PROTO,
    CONF_SNMP_USERNAME,
    CONF_SSH_ARP,
    CONF_SSH_ENABLED,
    CONF_SSH_HOSTS,
    CONF_SSH_INTERVAL,
    CONF_SSH_KEY_PATH,
    CONF_SSH_KNOWN_HOSTS,
    CONF_SSH_PORT,
    CONF_SSH_USERNAME,
    PHOTOS_URL,
    CONF_RATE_FINE_HOURS,
    CONF_RATE_INTERVAL,
    CONF_RATE_LONG_DAYS,
    CONF_RATE_PERSIST,
    DEFAULT_RATE_FINE_HOURS,
    DEFAULT_RATE_INTERVAL,
    DEFAULT_RATE_LONG_DAYS,
    CONF_UNIFI_ENABLED,
    CONF_UNIFI_HOST,
    CONF_UNIFI_PASSWORD,
    CONF_UNIFI_SITE,
    CONF_UNIFI_USERNAME,
    CONF_UNIFI_VERIFY_SSL,
    DEFAULT_DISCOVERY_INTERVAL,
    DEFAULT_SCAN_INTERVAL,
    DEFAULT_SSH_INTERVAL,
    DEFAULT_SSH_PORT,
    DOMAIN,
    EVENT_ALERT,
    EVENT_NEW_CLIENT,
    TOPOLOGY_INTERVAL,
)
from homeassistant.helpers import issue_registry as ir

from .discovery import discover, full_scan
from .dns import ReverseResolver, parse_servers
from .identify import HaDevice, identify, is_private_mac
from .ipam import Reservation, Sighting, build_ipam, merge_networks, parse_cirrus_interfaces, parse_unifi_networks
from . import designer, firewall, probe, registration
from .mac_table import SshError, SwitchTables, fetch_switch_tables, norm_mac
from .store import EntryStore
from .topology import MapExtras, build_site_map, model_slug, walk_nodes
from .unifi import UnifiClient, UnifiError

_LOGGER = logging.getLogger(__name__)


_IANA_CACHE: dict[str, str] | None = None


def _iana_ports() -> dict[str, str]:
    """Port -> service name from the bundled IANA registry (blocking read; call in an executor)."""
    global _IANA_CACHE
    if _IANA_CACHE is None:
        try:
            with open(pathlib.Path(__file__).with_name("iana_ports.json"), encoding="utf-8") as fh:
                _IANA_CACHE = {str(k): v for k, v in json.load(fh).items()}
        except (OSError, ValueError):
            _IANA_CACHE = {}
    return _IANA_CACHE


def _iot_profiles(rows: list[dict]) -> dict[str, dict]:
    """Cirrus IoT inventory rows -> {MAC: profile}. A MAC can have a row per place it was seen; the best
    scored category wins and the DHCP options and looked-up hosts are merged."""

    def hosts(v: Any) -> list[str]:
        v = (v or "").strip().strip("[]")
        return [h.strip().strip("'\"") for h in v.split(",") if h.strip().strip("'\"")]

    out: dict[str, dict] = {}
    for r in sorted(rows, key=lambda r: str(r.get("updated_at") or "")):
        mac = norm_mac(r.get("endpoint_mac"))
        if not mac:
            continue
        p = out.setdefault(mac, {"category": None, "score": 0, "name": None, "manufacturer": None, "opt55": None,
                                 "opt60": None, "hosts": [], "user_agents": [], "seen_on": [], "updated": None})
        try:
            score = int(r.get("score") or 0)
        except (TypeError, ValueError):
            score = 0
        if r.get("category_hierarchy") and score >= (p["score"] or 0):
            p["category"], p["score"], p["name"] = r["category_hierarchy"], score, r.get("endpoint_name") or None
        man = r.get("manufacturer")
        if man and man.lower() != "private":
            p["manufacturer"] = man
        for key, src in (("opt55", "prof_opt55"), ("opt60", "prof_opt60")):
            if r.get(src):
                p[key] = r[src]
        for h in hosts(r.get("prof_hosts")):
            if h not in p["hosts"]:
                p["hosts"].append(h)
        for h in hosts(r.get("prof_user_agents")):
            if h not in p["user_agents"]:
                p["user_agents"].append(h)
        where = " · ".join(x for x in (r.get("device_name"), r.get("nwcontext_port_description") or r.get("nwcontext_port")) if x)
        if where and where not in p["seen_on"]:
            p["seen_on"].insert(0, where)  # newest first
        p["updated"] = r.get("updated_at") or p["updated"]
    return out


@dataclass
class CirrusData:
    """Snapshot of everything fetched in one refresh."""

    sites: dict[str, dict] = field(default_factory=dict)
    devices: dict[str, dict] = field(default_factory=dict)  # serial -> device
    clients: dict[str, dict] = field(default_factory=dict)  # MAC -> wireless session
    topology: dict[str, dict] = field(default_factory=dict)  # site_id -> raw topology
    node_status: dict[str, str] = field(default_factory=dict)  # MAC -> online/offline
    lldp: dict[str, list] = field(default_factory=dict)  # switch serial -> lldp entries
    ports: dict[str, list] = field(default_factory=dict)  # switch serial -> port status
    port_vlans: dict[str, dict] = field(default_factory=dict)  # serial -> port -> {"untagged", "tagged"}
    # serial -> port name -> counters and the rates worked out since the previous poll (port_stats)
    port_stats: dict[str, dict] = field(default_factory=dict)
    port_stats_at: float = 0.0  # monotonic time of the counters in port_stats
    vlans: dict[str, dict] = field(default_factory=dict)  # VLAN id -> {"name", "up"}
    dns_names: dict[str, str] = field(default_factory=dict)  # ip -> PTR name
    radios: dict[str, list] = field(default_factory=dict)  # AP serial -> [radio dicts]
    rf_profiles: dict[str, str] = field(default_factory=dict)  # AP serial -> RF profile name
    switch_tables: dict[str, SwitchTables] = field(default_factory=dict)
    ssh_errors: dict[str, str] = field(default_factory=dict)
    unifi: dict = field(default_factory=dict)  # {"wan": {...}, "clients": {mac: {...}}}
    unifi_error: str | None = None
    unifi_networks: list = field(default_factory=list)  # UniFi networkconf rows
    unifi_known: list = field(default_factory=list)  # UniFi rest/user rows (incl. fixed-IP reservations)
    ip_interfaces: list = field(default_factory=list)  # switch IP interfaces from Cirrus
    unps: dict[str, dict] = field(default_factory=dict)  # Access Role Profile name -> summary
    sessions: dict[str, dict] = field(default_factory=dict)  # MAC -> UPAM online session
    access_error: str | None = None  # why UNP data is missing (e.g. no UPAM rights)
    alerts: list = field(default_factory=list)  # Cirrus alerts, newest first
    alerts_error: str | None = None
    alerts_raw: dict = field(default_factory=dict)  # alert id -> the record as Cirrus sent it (for the details view)
    ipam: dict = field(default_factory=dict)  # see ipam.build_ipam
    iot: dict = field(default_factory=dict)  # MAC -> Cirrus IoT inventory profile (see _iot_profiles)
    unifi_firewall: dict = field(default_factory=dict)  # raw UniFi firewall parts (see UnifiClient.firewall)
    firewall: dict = field(default_factory=dict)  # see firewall.build
    maps: dict[str, dict] = field(default_factory=dict)  # site_id -> card tree


# Packet counters only SNMP supplies (Cirrus has no outbound unicast/multicast), and the per-second rates kept for them.
PKT_COUNTERS = ("ifInUcastPkts", "ifInMulticastPkts", "ifInBroadcastPkts", "ifOutUcastPkts", "ifOutMulticastPkts", "ifOutBroadcastPkts")
PKT_RATES = ("rx_ucast_pps", "rx_mcast_pps", "rx_bcast_pps", "tx_ucast_pps", "tx_mcast_pps", "tx_bcast_pps")


def _cirrus_ts(v) -> float | None:
    """A Cirrus ISO time ("2026-12-08T09:32:31.105Z") as epoch seconds, or None."""
    if not isinstance(v, str) or not v:
        return None
    try:
        return datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _int(v) -> int | None:
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def parse_port_vlans(rows: list[dict]) -> dict[str, dict]:
    """Cirrus ports-vlan-list -> {port: {"untagged": [ids], "tagged": [ids]}} (active VLANs only)."""
    result: dict[str, dict] = {}
    for row in rows or []:
        port = row.get("slot")
        if not port:
            continue
        untagged = [v["vlanNumber"] for v in row.get("untaggedVlans") or [] if v.get("vlanNumber") is not None]
        tagged = [
            v["vlanNumber"]
            for v in row.get("taggedVlans") or []
            if v.get("vlanNumber") is not None and v.get("status") != "inactive"
        ]
        if not untagged and row.get("defaultVlan") is not None:
            untagged = [row["defaultVlan"]]
        result[port] = {"untagged": untagged, "tagged": sorted(set(tagged))}
    return result


def parse_ssh_hosts(value: Any) -> dict[str, str]:
    """SSH addresses per switch serial.

    Current format: {serial: host} from the setup form ('' means do not SSH to that switch).
    Older format: 'SERIAL=host' lines; a bare address applies to every switch ('*').
    """
    if isinstance(value, dict):
        return {str(k): str(v or "").strip() for k, v in value.items()}
    result: dict[str, str] = {}
    for part in (value or "").replace("\n", ",").split(","):
        part = part.strip()
        if "=" in part:
            serial, host = part.split("=", 1)
            if serial.strip() and host.strip():
                result[serial.strip()] = host.strip()
        elif part:
            result["*"] = part
    return result


class CirrusCoordinator(DataUpdateCoordinator[CirrusData]):
    """Polls Cirrus (plus switches over SSH, the UniFi gateway and DNS, when enabled)."""

    config_entry: ConfigEntry

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        client: CirrusClient,
        assets: AssetCache,
        store: EntryStore,
    ) -> None:
        super().__init__(
            hass,
            _LOGGER,
            config_entry=entry,
            name=DOMAIN,
            update_interval=timedelta(seconds=entry.options.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL)),
        )
        self.client = client
        self.assets = assets
        self.store = store
        self.org_id: str = entry.data[CONF_ORG_ID]
        self._topology_at = 0.0
        self._port_stats_at = 0.0
        self.stats_db: LinkStatsDB | None = None
        self._stats_maintained = 0.0
        self.insight_engine = InsightEngine()
        self.insights: list[dict] = []
        self._insights_at = 0.0
        self._ssh_at = 0.0
        self.snmp_errors: dict[str, str] = {}
        self._unifi_cfg_at = 0.0
        self._sessions_ok = False  # at least one successful read, so a failure can fall back to it
        self._alerts_ok = False
        self._alerts_warned = False  # warn once, then keep failures at debug level
        self._alert_defs: tuple[float, list] | None = None  # (fetched at, alert definitions)
        self._groups: tuple[float, list] | None = None  # (fetched at, device groups) for the UNP designer
        self._svc_ports: tuple[float, list | None] | None = None  # (fetched at, Cirrus service ports or None)
        self._ipgroups: tuple[float, list | None] | None = None  # (fetched at, Cirrus IP groups or None)
        self._svcgroups: tuple[float, dict] | None = None  # (fetched at, {service_groups, policy_services})
        self._cache = CirrusData()
        self._scanning: set[str] = set()
        opts = entry.options
        mode = opts.get(CONF_DNS_MODE, "off")
        self.resolver: ReverseResolver | None = (
            ReverseResolver(mode, parse_servers(opts.get(CONF_DNS_SERVERS))) if mode in ("system", "server") else None
        )
        self.unifi: UnifiClient | None = (
            UnifiClient(
                opts.get(CONF_UNIFI_HOST, ""),
                opts.get(CONF_UNIFI_USERNAME, ""),
                entry.data.get(CONF_UNIFI_PASSWORD) or opts.get(CONF_UNIFI_PASSWORD, ""),
                opts.get(CONF_UNIFI_SITE, "default"),
                bool(opts.get(CONF_UNIFI_VERIFY_SSL, False)),
            )
            if opts.get(CONF_UNIFI_ENABLED) and opts.get(CONF_UNIFI_HOST)
            else None
        )

        self.rate_interval = int(opts.get(CONF_RATE_INTERVAL, DEFAULT_RATE_INTERVAL))
        self.rates = RateHistory(
            fine_seconds=int(float(opts.get(CONF_RATE_FINE_HOURS, DEFAULT_RATE_FINE_HOURS)) * 3600),
            long_seconds=int(float(opts.get(CONF_RATE_LONG_DAYS, DEFAULT_RATE_LONG_DAYS)) * 86400),
        )
        self._rates_unsub = None
        self._rates_busy = False
        self._rate_store: Store | None = (
            Store(hass, 1, f"{DOMAIN}.rates.{entry.entry_id}") if opts.get(CONF_RATE_PERSIST, True) else None
        )
        self._rate_save_pending = False

    RATE_SAVE_DELAY = 300  # write the saved history at most every 5 minutes (and when HA stops)

    async def start_rate_history(self) -> None:
        """Read the gateway's port rates into the history every sample interval (UniFi only)."""
        if not self.unifi or self._rates_unsub:
            return
        if self._rate_store:
            try:
                self.rates.load(await self._rate_store.async_load())
            except Exception as err:  # a damaged file must not stop the integration
                _LOGGER.warning("Could not read the saved bandwidth history: %s", err)
        else:  # saving turned off: drop any history saved earlier
            await Store(self.hass, 1, f"{DOMAIN}.rates.{self.config_entry.entry_id}").async_remove()
        self._rates_unsub = async_track_time_interval(
            self.hass, self._poll_rates, timedelta(seconds=max(5, self.rate_interval))
        )

    def _rate_data(self) -> dict:
        self._rate_save_pending = False
        return self.rates.to_dict()

    async def _poll_rates(self, _now=None) -> None:
        if self._rates_busy or not self.unifi:
            return
        self._rates_busy = True
        try:
            ports = await self.unifi.gateway_ports()
        except UnifiError as err:
            _LOGGER.debug("UniFi rate poll failed: %s", err)
            return
        finally:
            self._rates_busy = False
        for p in ports:
            key = p.get("ifname") or str(p.get("idx"))
            self.rates.names[key] = {"name": p.get("name"), "role": p.get("role"), "speed": p.get("speed"), "up": p.get("up")}
            if p.get("up"):
                self.rates.add(key, p.get("rx"), p.get("tx"))
        if self._rate_store and not self._rate_save_pending:
            self._rate_save_pending = True
            self._rate_store.async_delay_save(self._rate_data, self.RATE_SAVE_DELAY)

    @property
    def site_ids(self) -> list[str]:
        return list(self.config_entry.data.get(CONF_SITE_IDS) or [])

    @property
    def manual_devices(self) -> list[dict]:
        """Devices added from the map or the options (older options entries are still honoured)."""
        stored = {d.get("id"): d for d in self.store.manual}
        for dev in self.config_entry.options.get(CONF_MANUAL_DEVICES) or []:
            stored.setdefault(dev.get("id"), dev)
        return list(stored.values())

    def services_view(self) -> dict[str, dict]:
        """Scan results with your port names applied."""
        view: dict[str, dict] = {}
        for ip, result in self.store.services.items():
            services = []
            for svc in result.get("services") or []:
                label, scope = self.store.port_label(ip, svc["port"])
                if label:
                    svc = {**svc, "service": label, "label_scope": scope, "unknown": False, "labelled": True}
                services.append(svc)
            view[ip] = {**result, "services": services}
        return view

    # ---------------------------------------------------------------- link stats history
    def _stats_on(self) -> bool:
        opts = self.config_entry.options
        return bool(opts.get(CONF_LINK_STATS, True)) and bool(opts.get(CONF_STATS_HISTORY, True))

    async def _record_stats(self, data: CirrusData) -> None:
        """Write the links whose counters Cirrus refreshed this poll to the history database (in an executor)."""
        if not self._stats_on():
            self.insights = []
            return
        rows: list[dict] = []
        for c in data.clients.values():
            if c.pop("_fresh", False):
                phy = lambda v: (float(v) / 1000 if v and float(v) >= 10000 else v)  # noqa: E731  (kb/s -> Mb/s)
                rows.append({
                    "key": c["stat_key"], "down": c.get("rate_down"), "up": c.get("rate_up"), "interval": c.get("_interval"),
                    "rssi": c.get("rssi"), "snr": c.get("signal"), "phy_down": phy(c.get("txRate")), "phy_up": phy(c.get("rxRate")),
                })
        for ports in data.port_stats.values():
            for st in ports.values():
                if st.pop("_fresh", False):
                    # down = out of the switch port, towards the device
                    rows.append({"key": st["key"], "down": st.get("tx"), "up": st.get("rx"), "interval": st.get("interval")})
        now = time.time()
        try:
            if self.stats_db is None:
                self.stats_db = LinkStatsDB(self.hass.config.path(STATS_DB_FILE))
                await self.hass.async_add_executor_job(self.stats_db.rebuild_hourly)
            if rows:
                await self.hass.async_add_executor_job(self.stats_db.record, rows, now)
            if now - self._stats_maintained > 600:
                keep = int(self.config_entry.options.get(CONF_STATS_KEEP_DAYS, DEFAULT_STATS_KEEP_DAYS))
                await self.hass.async_add_executor_job(self.stats_db.maintain, keep, now)
                self._stats_maintained = now
        except Exception as err:  # noqa: BLE001  the history must never break the refresh
            _LOGGER.warning("Link stats history write failed: %s", err)
            return
        if rows or now - self._insights_at > 300:
            await self._run_insights(data, now)

    def _insight_links(self, data: CirrusData) -> list[dict]:
        links = []
        for mac, c in data.clients.items():
            if c.get("stat_key"):
                links.append({"key": c["stat_key"], "kind": "wifi", "client_mac": norm_mac(mac),
                              "device": c.get("apLocation") or c.get("apName"), "where": ""})
        for serial, ports in data.port_stats.items():
            dev = data.devices.get(serial) or {}
            name = dev.get("name") or dev.get("friendlyName") or serial
            for port, st in ports.items():
                if st.get("key"):
                    links.append({"key": st["key"], "kind": "port", "device": name, "device_mac": norm_mac(dev.get("macAddress")),
                                  "where": f"Port {port}: ", "speed": st.get("ifSpeed"), "oper": st.get("ifOperStatus"),
                                  "new_errors": st.get("new_errors")})
        return links

    async def _run_insights(self, data: CirrusData, now: float) -> None:
        """Look for odd behaviour in the link history; fire an event for each new finding."""
        opts = self.config_entry.options
        rules = opts.get(CONF_INSIGHT_RULES, DEFAULT_RULES)
        self._insights_at = now
        if not rules or not self.stats_db:
            self.insights = []
            return
        try:
            found, new = await self.hass.async_add_executor_job(
                self.insight_engine.evaluate, self.stats_db, self._insight_links(data), list(rules),
                float(opts.get(CONF_INSIGHT_SUSTAINED, DEFAULT_SUSTAINED_MBPS)), now,
            )
        except Exception as err:  # noqa: BLE001
            _LOGGER.warning("Link insights failed: %s", err)
            return
        self.insights = found
        for a in new:
            if not a["acknowledged"]:
                self.hass.bus.async_fire(EVENT_INSIGHT, {k: a.get(k) for k in (
                    "id", "rule", "type", "severity", "reason", "device", "device_mac", "client_mac", "key")})

    async def async_link_history(self, key: str, rng: str) -> dict:
        if not self.stats_db:
            return {"range": rng, "points": [], "off": not self._stats_on()}
        return await self.hass.async_add_executor_job(self.stats_db.series, key, rng)

    async def async_link_usage(self) -> dict:
        if not self.stats_db:
            return {"usage": {}, "off": not self._stats_on()}
        usage = await self.hass.async_add_executor_job(self.stats_db.usage)
        size = await self.hass.async_add_executor_job(self.stats_db.size)
        return {"usage": usage, **size}

    async def async_shutdown(self) -> None:
        if self.stats_db:
            await self.hass.async_add_executor_job(self.stats_db.close)
        if self._rates_unsub:
            self._rates_unsub()
            self._rates_unsub = None
        if self._rate_store and self.unifi:
            await self._rate_store.async_save(self._rate_data())
        await super().async_shutdown()
        if self.unifi:
            await self.unifi.close()
        await self.store.async_save()

    async def _async_update_data(self) -> CirrusData:
        try:
            return await self._update()
        except CirrusAuthError as err:
            raise ConfigEntryAuthFailed(str(err)) from err
        except CirrusApiError as err:
            raise UpdateFailed(str(err)) from err

    # ---------------------------------------------------------------- fetch
    async def _update(self) -> CirrusData:
        data = CirrusData()
        prev = self._cache
        now = time.monotonic()

        sites = await self.client.get_sites(self.org_id)
        wanted = set(self.site_ids) or {s["id"] for s in sites}
        data.sites = {s["id"]: s for s in sites if s["id"] in wanted}

        devices = await self.client.get_devices(self.org_id)
        data.devices = {
            d["serialNumber"]: d
            for d in devices
            if d.get("serialNumber") and (d.get("site") or {}).get("id") in data.sites
        }
        clients = await self.client.get_wireless_clients(self.org_id, list(data.sites))
        data.clients = {
            norm_mac(c.get("clientMac")) or c.get("clientMac"): c for c in clients if not c.get("terminated")
        }
        self._client_rates(data, prev, now)

        if now - self._topology_at > TOPOLOGY_INTERVAL or not prev.topology:
            await self._update_topology(data, prev)
            self._topology_at = now
        else:
            data.topology, data.lldp, data.ports = prev.topology, prev.lldp, prev.ports
            data.port_vlans, data.vlans = prev.port_vlans, prev.vlans
            data.ip_interfaces, data.unps = prev.ip_interfaces, {k: dict(v) for k, v in prev.unps.items()}
            data.iot = prev.iot
        # Switch port counters for the link stats, at their own interval (never faster than this poll).
        opts = self.config_entry.options
        if not opts.get(CONF_LINK_STATS, True):
            pass  # link stats off: no interface-list calls, nothing kept
        elif now - self._port_stats_at >= float(opts.get(CONF_PORT_STATS_INTERVAL, DEFAULT_PORT_STATS_INTERVAL)) - 5:
            await self._update_port_stats(data, prev, [s for s, d in data.devices.items() if d.get("deviceFamily") == "AOS"])
            self._port_stats_at = now
        else:
            data.port_stats, data.port_stats_at = prev.port_stats, prev.port_stats_at

        for topo in data.topology.values():
            for node in topo.get("nodes") or []:
                mac = norm_mac(node.get("macAddress"))
                if mac:
                    reach = (node.get("reachable") or "").lower()
                    data.node_status[mac] = {"on": "online", "off": "offline"}.get(reach, "unknown")

        await self._update_radios(data, prev)
        await self._update_access(data, prev)
        await self._update_ssh(data, prev, now)
        await self._update_unifi(data, prev, now)
        if self.resolver:
            data.dns_names = await self._resolve_names(data)

        self.assets.ensure_oui()
        data.maps = self._build_maps(data)
        data.ipam = self._build_ipam(data)
        data.firewall = self._build_firewall(data)
        self._observe(data)
        self._alert_events(data)
        self._schedule_discovery(data)
        self._cache = data
        await self._record_stats(data)
        return data

    @staticmethod
    def _client_rates(data: CirrusData, prev: CirrusData, now: float) -> None:
        """Current traffic of each wireless client (bytes/s, rate_down = to the client), from its session byte
        counters. Cirrus's own downRate/upRate are nearly always 0, and it refreshes the byte counters only every
        few minutes, so a rate is worked out when they move, over the time since they last moved."""
        for mac, c in data.clients.items():
            c["stat_key"] = f"wifi:{mac}"
            o = prev.clients.get(mac) or {}
            if not o or c.get("sessionStartTime") != o.get("sessionStartTime"):
                c["_bytes_at"] = now
                continue
            if c.get("txBytes") == o.get("txBytes") and c.get("rxBytes") == o.get("rxBytes"):
                for k in ("rate_down", "rate_up", "_bytes_at"):
                    if k in o:
                        c[k] = o[k]
                continue
            dt = now - o.get("_bytes_at", now)
            try:
                down, up = float(c["txBytes"]) - float(o["txBytes"]), float(c["rxBytes"]) - float(o["rxBytes"])
            except (KeyError, TypeError, ValueError):
                down = up = -1
            if dt > 5 and down >= 0 and up >= 0:
                c["rate_down"], c["rate_up"] = round(down / dt), round(up / dt)
                c["_interval"], c["_fresh"] = dt, True
            c["_bytes_at"] = now

    async def _update_port_stats(self, data: CirrusData, prev: CirrusData, switches: list[str]) -> None:
        """Switch port counters from Cirrus, with traffic (bytes/s) and new errors/discards.

        Cirrus refreshes these counters every few minutes, not every poll, so a rate is only worked out when a
        port's counters move: over the time since they last moved. Between refreshes the last rate is kept
        (with "age", seconds since the counters last moved). The octet counters are 32-bit and wrap, which is
        allowed for once per interval; a larger drop (switch reboot) gives no rate."""
        if not switches:
            return
        rows = await self._snmp_rows(data, switches)
        by_snmp = {r["vcSerialNumber"] for r in rows}
        rest = [s for s in switches if s not in by_snmp]
        if rest:
            try:
                rows += await self.client.get_interfaces(self.org_id, rest)
            except CirrusError as err:  # optional extra: never a reason to fail the refresh
                _LOGGER.debug("Interface list failed: %s", err)
                if not rows:
                    data.port_stats, data.port_stats_at = prev.port_stats, prev.port_stats_at
                    return
                for s in rest:
                    if s in prev.port_stats:
                        data.port_stats[s] = prev.port_stats[s]
        now = time.monotonic()
        known = set(switches)
        counters = ("ifInOctets", "ifOutOctets", "ifInErrors", "ifOutErrors", "ifInDiscards", "ifOutDiscards")
        for r in rows:
            serial = r.get("vcSerialNumber") or r.get("serialNumber") or (switches[0] if len(switches) == 1 else None)
            name = r.get("ifName")
            if serial not in known or not name:
                continue
            cur = {k: r.get(k) for k in ("ifName", "ifIndex", "ifAlias", "ifSpeed", "ifMtu", "ifOperStatus", *counters, *PKT_COUNTERS)}
            cur["key"] = f"port:{serial}:{name}"
            cur["source"] = r.get("source") or "cirrus"
            cur["_bits"] = r.get("_bits") or 32
            cur["_ts"] = r["_ts"] if r.get("_ts") is not None else _cirrus_ts(r.get("updatedAt"))
            old = (prev.port_stats.get(serial) or {}).get(name) or {}
            if old and (old.get("source") or "cirrus") != cur["source"]:
                old = {}  # the counters came from the other source last time: start the rate afresh
            moved = any(cur.get(k) != old.get(k) for k in counters)
            if not old or not moved:
                # Nothing new from Cirrus: keep what we worked out last time.
                for k in ("rx", "tx", "new_errors", "interval"):
                    if k in old:
                        cur[k] = old[k]
                cur["_at"] = old.get("_at", now)
                if old.get("_ts") is not None:
                    cur["_ts"] = old["_ts"]
                for k in PKT_RATES:
                    if k in old:
                        cur[k] = old[k]
            else:
                dt = now - old.get("_at", prev.port_stats_at or now)
                # Prefer the time Cirrus took the two readings over when HA happened to see them change: HA's
                # view lags by up to a poll, and the same lag skews every port at once.
                if cur["_ts"] is not None and old.get("_ts") is not None and cur["_ts"] - old["_ts"] > 5:
                    dt = cur["_ts"] - old["_ts"]

                def delta(k: str, wrap: bool = False) -> float | None:
                    try:
                        d = int(cur[k]) - int(old[k])  # int: a float loses bytes near 2**64
                    except (KeyError, TypeError, ValueError):
                        return None
                    if d < 0 and wrap:
                        # The octet counters are 32-bit: a fall is a wrap (at 5 MB/s they wrap every ~14 minutes,
                        # so the old value need not be near the top). More than the line rate could carry means
                        # the counters were reset instead.
                        d += 2 ** cur["_bits"]
                        line = float(cur.get("ifSpeed") or 0) / 8 * max(dt, 1) * 1.1
                        if line and d > line:
                            return None
                    return d if d >= 0 else None

                if dt > 5:
                    for k, out in (("ifInOctets", "rx"), ("ifOutOctets", "tx")):
                        d = delta(k, wrap=True)
                        cur[out] = round(d / dt) if d is not None else None
                    errs = [delta(k) for k in counters[2:]]
                    cur["new_errors"] = int(sum(e for e in errs if e is not None)) if any(e is not None for e in errs) else None
                    cur["interval"] = round(dt)
                    for k, out in zip(PKT_COUNTERS, PKT_RATES):
                        d = delta(k, wrap=True) if cur.get(k) is not None else None
                        if d is not None:
                            cur[out] = round(d / dt, 1)
                    cur["_fresh"] = cur.get("rx") is not None or cur.get("tx") is not None
                cur["_at"] = now
            cur["age"] = round(now - cur["_at"])
            data.port_stats.setdefault(serial, {})[name] = cur
        data.port_stats_at = now

    def _switch_hosts(self, data: CirrusData) -> dict[str, str]:
        """{serial: address} for direct reads: the SSH addresses from the options, else the address Cirrus knows."""
        overrides = parse_ssh_hosts(self.config_entry.options.get(CONF_SSH_HOSTS))
        out = {}
        for serial, dev in data.devices.items():
            if dev.get("deviceFamily") != "AOS":
                continue
            host = overrides[serial] if serial in overrides else overrides.get("*") or dev.get("ipAddress")
            if host:
                out[serial] = host
        return out

    async def _snmp_rows(self, data: CirrusData, switches: list[str]) -> list[dict]:
        """Port counters read from the switches themselves over SNMPv3, when that is set up. A switch that does
        not answer falls back to Cirrus for this poll (its error is kept for diagnostics)."""
        opts = self.config_entry.options
        if not opts.get(CONF_SNMP_ENABLED):
            self.snmp_errors = {}
            return []
        hosts = {s: h for s, h in self._switch_hosts(data).items() if s in switches}
        cfg = {
            "user": opts.get(CONF_SNMP_USERNAME, ""), "auth_key": self.config_entry.data.get(CONF_SNMP_AUTH_KEY, ""),
            "priv_key": self.config_entry.data.get(CONF_SNMP_PRIV_KEY, ""), "port": int(opts.get(CONF_SNMP_PORT, 161)),
            "auth_proto": opts.get(CONF_SNMP_AUTH_PROTO, "sha"), "priv_proto": opts.get(CONF_SNMP_PRIV_PROTO, "aes"),
        }
        rows: list[dict] = []
        errors: dict[str, str] = {}
        for serial, res in (await snmp.fetch_many(self.hass, hosts, cfg)).items():
            if isinstance(res, Exception):
                errors[serial] = str(res)
                if serial not in self.snmp_errors:
                    _LOGGER.warning("SNMP read of %s failed, using Cirrus for its ports: %s", serial, res)
                continue
            for r in res:
                r["vcSerialNumber"] = serial
            rows.extend(res)
        self.snmp_errors = errors
        return rows

    async def _update_topology(self, data: CirrusData, prev: CirrusData) -> None:
        switches = [s for s, d in data.devices.items() if d.get("deviceFamily") == "AOS"]
        topo_results, lldp_results, port_results, vlan_results, vlan_list = await asyncio.gather(
            asyncio.gather(*(self.client.get_topology(self.org_id, s) for s in data.sites), return_exceptions=True),
            asyncio.gather(*(self.client.get_lldp(self.org_id, s) for s in switches), return_exceptions=True),
            asyncio.gather(*(self.client.get_ports(self.org_id, s) for s in switches), return_exceptions=True),
            asyncio.gather(*(self.client.get_port_vlans(self.org_id, s) for s in switches), return_exceptions=True),
            self.client.get_vlans(self.org_id, list(data.sites)),
            return_exceptions=True,
        )
        for serial, res in zip(switches, vlan_results if isinstance(vlan_results, list) else []):
            data.port_vlans[serial] = prev.port_vlans.get(serial, {}) if isinstance(res, Exception) else parse_port_vlans(res)
        if isinstance(vlan_list, Exception):
            _LOGGER.debug("VLAN list failed: %s", vlan_list)
            data.vlans = prev.vlans
        else:
            data.vlans = {
                str(v["vlanId"]): {
                    "name": v.get("description") or f"VLAN {v['vlanId']}",
                    "up": bool((v.get("operStatus") or {}).get("enabled")),
                }
                for v in vlan_list
                if v.get("vlanId") is not None
            }
        for sid, res in zip(data.sites, topo_results):
            if isinstance(res, Exception):
                _LOGGER.warning("Topology fetch failed for site %s: %s", sid, res)
                if sid in prev.topology:
                    data.topology[sid] = prev.topology[sid]
            else:
                data.topology[sid] = res
        for serial, res in zip(switches, lldp_results):
            data.lldp[serial] = prev.lldp.get(serial, []) if isinstance(res, Exception) else res
        for serial, res in zip(switches, port_results):
            data.ports[serial] = prev.ports.get(serial, []) if isinstance(res, Exception) else res
        try:
            data.ip_interfaces = await self.client.get_ip_interfaces(self.org_id, list(data.sites))
        except CirrusError as err:  # optional extra: never a reason to ask for new credentials
            _LOGGER.debug("IP interfaces failed: %s", err)
            data.ip_interfaces = prev.ip_interfaces
        try:
            data.unps = parse_unps(await self._arps_with_assignments())
        except CirrusError as err:  # optional: needs UPAM rights
            _LOGGER.debug("Access Role Profiles failed: %s", err)
            data.unps = {k: {**v, "clients": 0, "seen_vlans": []} for k, v in prev.unps.items()}

        try:
            data.iot = _iot_profiles(await self.client.get_iot_inventory(self.org_id, list(data.sites)))
        except CirrusError as err:  # optional: needs rights to the IoT inventory
            _LOGGER.debug("IoT inventory failed: %s", err)
            data.iot = prev.iot

    async def _arps_with_assignments(self) -> list[dict]:
        """The ARP list, with each ARP's assignments replaced by the detailed ones (which carry the VLAN per
        switch / AP group). Read-only GETs; an ARP whose detail fails keeps the list's assignments."""
        rows = await self.client.get_access_role_profiles(self.org_id)
        ids = [r.get("id") for r in rows]
        sem = asyncio.Semaphore(4)

        async def one(arp_id):
            if arp_id is None:
                return None
            async with sem:
                return await self.client.get_access_role_profile(self.org_id, arp_id)

        details = await asyncio.gather(*(one(i) for i in ids), return_exceptions=True)
        for row, det in zip(rows, details):
            if isinstance(det, Exception):
                _LOGGER.debug("ARP %s detail failed: %s", row.get("id"), det)
            elif isinstance(det, dict) and isinstance(det.get("assignments"), list):
                row["assignments"] = det["assignments"]
                row["inUseAssignments"] = det.get("inUseAssignments") or []
                row["_detailed"] = True
        return rows

    async def _update_access(self, data: CirrusData, prev: CirrusData) -> None:
        """UPAM sessions (which UNP each client is in) and alerts. Optional: needs the rights to read them."""
        for u in data.unps.values():
            u["clients"], u["seen_vlans"] = 0, []
        sessions, alerts = await asyncio.gather(
            self.client.get_auth_sessions(self.org_id),
            self.client.get_alerts(self.org_id, list(data.sites)),
            return_exceptions=True,
        )
        if isinstance(sessions, CirrusForbiddenError):
            data.access_error = "The Cirrus application's user may not read UPAM authentication records"
        elif isinstance(sessions, Exception):
            _LOGGER.debug("UPAM sessions failed: %s", sessions)
            data.sessions, data.access_error = prev.sessions, prev.access_error
            if not self._sessions_ok:
                data.access_error = f"Could not read UPAM sessions from Cirrus: {sessions}"
        else:
            data.sessions = parse_sessions(sessions)
            self._sessions_ok = True
        add_seen_vlans(data.unps, data.sessions)
        if isinstance(alerts, CirrusForbiddenError):
            data.alerts_error = "The Cirrus application's user may not read alerts. Give it read access to alerts in Cirrus to see them here."
        elif isinstance(alerts, Exception):
            (_LOGGER.debug if self._alerts_warned else _LOGGER.warning)("Cirrus alerts read failed: %s", alerts)
            self._alerts_warned = True
            data.alerts, data.alerts_error, data.alerts_raw = prev.alerts, prev.alerts_error, prev.alerts_raw
            if not self._alerts_ok:  # nothing good to show: say so rather than "no alerts"
                data.alerts_error = f"Could not read alerts from Cirrus: {alerts}"
        else:
            data.alerts = parse_alerts(alerts)
            data.alerts_raw = {str(r["id"]): r for r in alerts or [] if isinstance(r, dict) and r.get("id")}
            self._alerts_ok = True

    async def _update_radios(self, data: CirrusData, prev: CirrusData) -> None:
        aps = {s: d for s, d in data.devices.items() if d.get("deviceFamily") == "AP" and d.get("macAddress")}
        sem = asyncio.Semaphore(8)

        async def one(serial: str, dev: dict):
            async with sem:
                return serial, await self.client.get_rf_details(self.org_id, dev["macAddress"])

        results = await asyncio.gather(*(one(s, d) for s, d in aps.items()), return_exceptions=True)
        for (serial, _), res in zip(aps.items(), results):
            if isinstance(res, Exception):
                _LOGGER.debug("RF details failed for %s: %s", serial, res)
                data.radios[serial] = prev.radios.get(serial, [])
                if serial in prev.rf_profiles:
                    data.rf_profiles[serial] = prev.rf_profiles[serial]
                continue
            rf = res[1] or {}
            data.radios[serial] = sorted(rf.get("radios") or [], key=lambda r: r.get("radio") or "")
            if rf.get("rfProfileName"):
                data.rf_profiles[serial] = rf["rfProfileName"]

    async def _update_ssh(self, data: CirrusData, prev: CirrusData, now: float) -> None:
        opts = self.config_entry.options
        if not opts.get(CONF_SSH_ENABLED):
            return
        interval = opts.get(CONF_SSH_INTERVAL, DEFAULT_SSH_INTERVAL)
        if now - self._ssh_at < interval and prev.switch_tables:
            data.switch_tables, data.ssh_errors = prev.switch_tables, prev.ssh_errors
            return
        overrides = parse_ssh_hosts(opts.get(CONF_SSH_HOSTS))
        targets = {}
        for serial, dev in data.devices.items():
            if dev.get("deviceFamily") != "AOS":
                continue
            host = overrides[serial] if serial in overrides else overrides.get("*") or dev.get("ipAddress")
            if host:  # an empty address in the form means "skip this switch"
                targets[serial] = host

        async def one(serial: str, host: str):
            return serial, await fetch_switch_tables(
                host,
                opts.get(CONF_SSH_USERNAME, ""),
                opts.get(CONF_SSH_KEY_PATH) or None,
                opts.get(CONF_SSH_KNOWN_HOSTS) or None,
                int(opts.get(CONF_SSH_PORT, DEFAULT_SSH_PORT)),
                bool(opts.get(CONF_SSH_ARP, True)),
            )

        results = await asyncio.gather(*(one(s, h) for s, h in targets.items()), return_exceptions=True)
        for (serial, host), res in zip(targets.items(), results):
            if isinstance(res, Exception):
                msg = str(res) if isinstance(res, SshError) else f"{host}: {res!r}"
                data.ssh_errors[serial] = msg
                _LOGGER.warning("MAC table read failed for %s: %s", serial, msg)
                if serial in prev.switch_tables:
                    data.switch_tables[serial] = prev.switch_tables[serial]
            else:
                data.switch_tables[serial] = res[1]
        self._ssh_at = now

    async def _update_unifi(self, data: CirrusData, prev: CirrusData, now: float) -> None:
        if not self.unifi:
            return
        data.unifi_networks, data.unifi_known = prev.unifi_networks, prev.unifi_known
        data.unifi_firewall = prev.unifi_firewall
        try:
            snap = await self.unifi.snapshot()
        except UnifiError as err:
            data.unifi, data.unifi_error = prev.unifi, str(err)
            _LOGGER.warning("UniFi gateway read failed: %s", err)
            return
        if now - self._unifi_cfg_at > TOPOLOGY_INTERVAL or not prev.unifi_networks:
            # Networks and reservations change rarely: read them with the topology.
            try:
                data.unifi_networks = await self.unifi.networks()
                data.unifi_known = await self.unifi.known_clients()
                self._unifi_cfg_at = now
            except UnifiError as err:
                _LOGGER.debug("UniFi networks / known clients failed: %s", err)
            try:
                data.unifi_firewall = await self.unifi.firewall()
            except UnifiError as err:
                data.unifi_firewall = {"errors": {"all": str(err)}}
        data.unifi = {
            "wan": snap["wan"],
            "gateway": snap.get("gateway"),
            "clients": {
                norm_mac(c.get("mac")): c for c in snap["clients"] if norm_mac(c.get("mac"))
            },
        }

    async def _resolve_names(self, data: CirrusData) -> dict[str, str]:
        ips: set[str] = {c.get("clientIp") for c in data.clients.values() if c.get("clientIp")}
        for tables in data.switch_tables.values():
            ips.update(tables.arp.values())
        for topo in data.topology.values():
            for node in topo.get("nodes") or []:
                for addr in node.get("managementAddresses") or []:
                    if addr.get("address"):
                        ips.add(addr["address"])
        ips.update(d.get("ipAddress") for d in data.devices.values() if d.get("ipAddress"))
        ips.update(c.get("ip") for c in (data.unifi.get("clients") or {}).values() if c.get("ip"))
        ips.update(m.get("ip") for m in self.manual_devices if m.get("ip"))
        try:
            return await self.resolver.resolve_many(ips)
        except Exception as err:  # noqa: BLE001 - DNS must never break polling
            _LOGGER.debug("Reverse DNS failed: %s", err)
            return {}

    # ---------------------------------------------------------------- identity
    def _ha_devices(self) -> dict[str, HaDevice]:
        """MAC -> what other HA integrations know about the device."""
        result: dict[str, HaDevice] = {}
        registry = dr.async_get(self.hass)
        # Walk devices per config entry: works on every supported HA version and gives the
        # owning integration directly, without the deprecated registry.devices mapping or
        # DeviceEntry.config_entries.
        for entry in self.hass.config_entries.async_entries():
            if entry.domain == DOMAIN:
                continue
            for device in dr.async_entries_for_config_entry(registry, entry.entry_id):
                macs = [norm_mac(v) for t, v in device.connections if t == dr.CONNECTION_NETWORK_MAC]
                macs = [m for m in macs if m]
                if not macs:
                    continue
                info = HaDevice(
                    name=device.name_by_user or device.name,
                    manufacturer=device.manufacturer,
                    model=device.model,
                    domain=entry.domain,
                )
                for mac in macs:
                    result.setdefault(mac, info)
        return result

    def _identities(self, data: CirrusData, ha: dict[str, HaDevice]) -> dict[str, dict]:
        unifi_clients = data.unifi.get("clients") or {}
        candidates: dict[str, dict] = {}
        for mac, c in data.clients.items():
            candidates[mac] = {"hostname": c.get("deviceName"), "os": c.get("osType"), "type": c.get("deviceType")}
        for tables in data.switch_tables.values():
            for entry in tables.macs:
                candidates.setdefault(entry.mac, {})
        for mac in unifi_clients:
            candidates.setdefault(mac, {})
        for dev in self.manual_devices:
            mac = norm_mac(dev.get("mac"))
            if mac:
                candidates.setdefault(mac, {})

        identities: dict[str, dict] = {}
        for mac, info in candidates.items():
            uc = unifi_clients.get(mac) or {}
            override = self.store.overrides.get(mac) or {}
            hostname = info.get("hostname") or uc.get("hostname")
            oui = None if is_private_mac(mac) else self.assets.vendor(mac)
            prof = data.iot.get(mac) or {}
            ident = identify(
                mac,
                hostname,
                oui_vendor=oui,
                cirrus_os=info.get("os"),
                cirrus_type=info.get("type"),
                ha=ha.get(mac),
                unifi_vendor=uc.get("oui"),
                override_type=override.get("type"),
                profile=prof,
                name=override.get("name") or uc.get("name"),
            )
            if uc.get("name"):
                ident.sources.append("UniFi")
            identities[mac] = {
                "name": override.get("name") or uc.get("name"),  # user-set names win
                "hostname": hostname,
                "ip": uc.get("ip") or uc.get("last_ip"),
                "label": ident.describe(),
                "type": ident.type,
                "type_label": ident.type_label,
                "icon": ident.icon,
                "vendor": ident.vendor,
                "brand": ident.brand,
                "model": ident.model,
                "private_mac": ident.private_mac,
                "logo": self.assets.logo(ident.logo_sources),
                "sources": list(dict.fromkeys(ident.sources)),
                "overridden": bool(override),
                "profile": prof or None,
            }
        return identities

    def _device_images(self, data: CirrusData) -> tuple[dict[str, str], dict[str, dict]]:
        """Model slug -> image URL (your files > bundled > NetBox) and NetBox port layouts."""
        images = dict(self.hass.data.get(DOMAIN, {}).get("images", {}))
        layouts: dict[str, dict] = {}
        models = {(d.get("modelName"), "Alcatel-Lucent") for d in data.devices.values() if d.get("deviceFamily") == "AOS"}
        gw_model = (data.unifi.get("wan") or {}).get("gateway_model")
        if gw_model:
            models.add((gw_model, "Ubiquiti"))
        for model, vendor in models:
            if not model:
                continue
            slug = model_slug(model)
            if slug not in images:
                url = self.assets.netbox_image(vendor, model)
                if url:
                    images[slug] = url
            if vendor == "Alcatel-Lucent":
                ports = self.assets.netbox_ports(vendor, model)
                if ports:
                    layouts[slug] = ports
        return images, layouts

    # ---------------------------------------------------------------- map
    def _build_maps(self, data: CirrusData) -> dict[str, dict]:
        ha = self._ha_devices()
        ha_names = {mac: d.name for mac, d in ha.items() if d.name}
        identities = self._identities(data, ha)
        images, layouts = self._device_images(data)
        opts = self.config_entry.options
        extras = MapExtras(
            identities=identities,
            manual=self.manual_devices,
            services=self.services_view(),
            wan=(data.unifi.get("wan") or None),
            gateway=(data.unifi.get("gateway") or None),
            port_layouts=layouts,
            port_vlans=data.port_vlans,
            port_stats=data.port_stats,
            vlans=data.vlans,
            radios={norm_mac(data.devices[s].get("macAddress")): r for s, r in data.radios.items()},
            rf_profiles={norm_mac(data.devices[s].get("macAddress")): p for s, p in data.rf_profiles.items()},
            entry_id=self.config_entry.entry_id,
            unifi_ips={m: c.get("ip") for m, c in (data.unifi.get("clients") or {}).items() if c.get("ip")},
            overrides=dict(self.store.overrides),
        )
        maps: dict[str, dict] = {}
        for sid, site in data.sites.items():
            try:
                maps[sid] = build_site_map(
                    site,
                    list(data.devices.values()),
                    data.topology.get(sid) or {},
                    data.lldp,
                    list(data.clients.values()),
                    data.switch_tables,
                    ha_names,
                    ports_by_serial=data.ports,
                    dns_names=data.dns_names,
                    prefer_dns=bool(opts.get(CONF_DNS_PREFER, False)),
                    dns_short=bool(opts.get(CONF_DNS_SHORT, True)),
                    images=images,
                    extras=extras,
                    link_stats=bool(self.config_entry.options.get(CONF_LINK_STATS, True)),
                )
                self._apply_photos(maps[sid])
                self._apply_access(maps[sid], data)
                maps[sid]["ssh_errors"] = list(data.ssh_errors.values())
                maps[sid]["link_stats"] = bool(self.config_entry.options.get(CONF_LINK_STATS, True))
                maps[sid]["positions"] = dict(self.store.positions.get(sid, {}))
                maps[sid]["switches"] = [
                    {"serial": s, "name": d.get("name") or s}
                    for s, d in data.devices.items()
                    if d.get("deviceFamily") == "AOS" and (d.get("site") or {}).get("id") == sid
                ]
                if data.unifi_error:
                    maps[sid]["unifi_error"] = data.unifi_error
            except Exception:  # noqa: BLE001 - never let the map break polling
                _LOGGER.exception("Failed to build network map for site %s", sid)
        return maps

    def _apply_access(self, site_map: dict, data: CirrusData) -> None:
        """Mark each client with the UNP (Access Role Profile) UPAM gave it, and list the site's UNPs."""
        counts: dict[str, int] = {}
        for node in walk_nodes(site_map["root"]):
            s = data.sessions.get(node.get("mac") or "")
            if not s or node.get("kind") in ("internet", "gateway", "switch", "ap"):
                continue
            if s.get("unp"):
                node["unp"] = s["unp"]
                counts[s["unp"]] = counts.get(s["unp"], 0) + 1
            rows = [
                ("Access role (UNP)", s.get("unp")),
                ("UNP VLAN", s.get("vlan")),
                ("Policy list", (data.unps.get(s.get("unp") or "") or {}).get("policy_list")),
                ("Access policy", s.get("policy")),
                ("Authentication", s.get("auth")),
                ("Auth user", s.get("user")),
            ]
            node["details"] = [*node.get("details", []), *[[k, str(v)] for k, v in rows if v not in (None, "")]]
        site_map["unps"] = [
            {**{k: u[k] for k in ("name", "policy_list", "vlans", "seen_vlans", "status")}, "clients": counts.get(name, 0)}
            for name, u in sorted(data.unps.items())
        ]
        if data.access_error:
            site_map["access_error"] = data.access_error

    def _build_firewall(self, data: CirrusData) -> dict:
        try:
            return firewall.build(
                data.unifi_firewall, data.unifi_networks, data.unifi_known, (data.unifi or {}).get("clients") or {}
            )
        except Exception:  # noqa: BLE001 - a firewall format we do not understand must not break the map
            _LOGGER.exception("Could not decode the UniFi firewall")
            return {"errors": {"decode": "Could not decode the gateway's firewall (see the log)."}}

    def unp_details(self) -> list[dict]:
        """Each UNP with where it is assigned, its VLANs, the gateway network on each and that network's
        firewall zone (for the UNPs view). Read-only."""
        if not self.data:
            return []
        nets = (self.data.ipam or {}).get("networks") or []
        zone_of = (self.data.firewall or {}).get("zone_of_network") or {}
        zname = {z["id"]: z["name"] for z in (self.data.firewall or {}).get("zones") or []}
        counts: dict[str, int] = {}
        seen_nets: dict[str, set[str]] = {}  # UNP -> network ids its online devices have addresses in
        wifi_vlans: dict[str, set[int]] = {}  # UNP -> VLANs its wireless clients are on
        uclients = (self.data.unifi or {}).get("clients") or {}
        parsed = []
        for n in nets:
            try:
                parsed.append((ipaddress.IPv4Network(n["cidr"]), n))
            except (KeyError, ValueError):
                continue
        for mac, s in (self.data.sessions or {}).items():
            if not s.get("unp"):
                continue
            counts[s["unp"]] = counts.get(s["unp"], 0) + 1
            ip = (uclients.get(mac) or {}).get("ip") or s.get("ip")
            try:
                addr = ipaddress.IPv4Address(str(ip)) if ip else None
            except ValueError:
                addr = None
            if addr:
                hit = next((n for net, n in parsed if addr in net), None)
                if hit:
                    seen_nets.setdefault(s["unp"], set()).add(hit["id"])
            wv = _int((self.data.clients.get(mac) or {}).get("vlanId"))
            if wv and wv > 1:
                wifi_vlans.setdefault(s["unp"], set()).add(wv)
        out = []
        for name, u in sorted(self.data.unps.items(), key=lambda kv: kv[0].lower()):
            vl = set(u.get("vlans") or []) | set(u.get("seen_vlans") or []) | wifi_vlans.get(name, set())
            on, ids = [], set()
            for n in nets:
                by_vlan = n.get("vlan") in vl
                by_ip = n["id"] in seen_nets.get(name, set())
                if not (by_vlan or by_ip) or n["id"] in ids:
                    continue
                ids.add(n["id"])
                if n.get("vlan") is not None:
                    vl.add(n["vlan"])
                zid = zone_of.get(n["id"]) if n.get("source") == "UniFi" else None
                on.append({"vlan": n.get("vlan"), "network": n["name"], "network_id": n["id"], "cidr": n["cidr"],
                           "source": n.get("source"), "zone_id": zid, "zone": zname.get(zid),
                           "how": "Cirrus VLAN" if by_vlan else "addresses of its online devices"})
            vl = sorted(vl)
            out.append({**{k: u.get(k) for k in ("name", "policy_list", "status", "assigned", "assignments", "detailed", "captive_portal", "bandwidth")},
                        "vlans": vl, "networks": on, "clients": counts.get(name, 0)})
        return out

    def ssid_details(self) -> list[dict]:
        """Each SSID as its connected clients show it: the VLAN(s) they are on (tagged, or untagged on the AP
        port's native VLAN), the network that is, and which UNPs they are in. A wireless device whose UNP sets
        no VLAN (or with no UNP) gets the SSID's own VLAN. Read-only."""
        if not self.data:
            return []
        nets = (self.data.ipam or {}).get("networks") or []
        parsed = []
        for n in nets:
            try:
                parsed.append((ipaddress.IPv4Network(n["cidr"]), n))
            except (KeyError, ValueError):
                continue
        zone_of = (self.data.firewall or {}).get("zone_of_network") or {}
        zname = {z["id"]: z["name"] for z in (self.data.firewall or {}).get("zones") or []}
        uclients = (self.data.unifi or {}).get("clients") or {}
        by: dict[str, dict] = {}
        for mac, c in (self.data.clients or {}).items():
            ssid = c.get("ssid")
            if not ssid:
                continue
            row = by.setdefault(ssid, {"ssid": ssid, "clients": 0, "vlans": {}, "unps": {}, "nets": {}})
            row["clients"] += 1
            v = _int(c.get("vlanId"))
            key = str(v) if v and v > 1 else "untagged"
            row["vlans"][key] = row["vlans"].get(key, 0) + 1
            unp = ((self.data.sessions or {}).get(mac) or {}).get("unp") or "(none)"
            row["unps"][unp] = row["unps"].get(unp, 0) + 1
            ip = c.get("clientIp") or (uclients.get(mac) or {}).get("ip")
            try:
                addr = ipaddress.IPv4Address(str(ip)) if ip else None
            except ValueError:
                addr = None
            hit = next((n for net, n in parsed if addr and addr in net), None)
            if hit:
                nid = hit["id"]
                if nid not in row["nets"]:
                    zid = zone_of.get(nid) if hit.get("source") == "UniFi" else None
                    row["nets"][nid] = {"network": hit["name"], "vlan": hit.get("vlan"), "cidr": hit["cidr"],
                                        "zone_id": zid, "zone": zname.get(zid), "clients": 0}
                row["nets"][nid]["clients"] += 1
        out = []
        for row in sorted(by.values(), key=lambda r: r["ssid"].lower()):
            out.append({**row, "nets": sorted(row["nets"].values(), key=lambda n: -n["clients"])})
        return out

    def _build_ipam(self, data: CirrusData) -> dict:
        """Subnets, DHCP pools, reservations and every address in use (see ipam.py)."""
        try:
            networks = merge_networks(
                parse_unifi_networks(data.unifi_networks), parse_cirrus_interfaces(data.ip_interfaces, data.vlans), data.vlans
            )
        except Exception:  # noqa: BLE001 - never let IPAM break polling
            _LOGGER.exception("Could not read the network list for the address view")
            return {}
        if not networks:
            return {}
        names: dict[str, str] = {}
        sightings: list[Sighting] = []
        for site_map in data.maps.values():
            for node in walk_nodes(site_map["root"]):
                mac = norm_mac(node.get("mac"))
                if mac and node.get("name"):
                    names.setdefault(mac, node["name"])
                if node.get("kind") == "manual" and node.get("ip"):
                    sightings.append(Sighting(node["ip"], mac, "Manual", node.get("status") != "offline", node.get("name")))
        for dev in data.devices.values():
            if dev.get("ipAddress"):
                online = data.node_status.get(norm_mac(dev.get("macAddress")) or "") != "offline"
                sightings.append(Sighting(dev["ipAddress"], dev.get("macAddress"), "Device", online, dev.get("name")))
        for c in data.clients.values():
            if c.get("clientIp"):
                sightings.append(Sighting(c["clientIp"], c.get("clientMac"), "Cirrus"))
        for mac, s in data.sessions.items():
            if s.get("ip"):
                sightings.append(Sighting(s["ip"], mac, "UPAM"))
        for tables in data.switch_tables.values():
            for mac, ip in tables.arp.items():
                sightings.append(Sighting(ip, mac, "ARP"))
        for c in (data.unifi.get("clients") or {}).values():
            if c.get("ip"):
                sightings.append(Sighting(c["ip"], c.get("mac"), "UniFi", True, c.get("name") or c.get("hostname")))
        reservations = [
            Reservation(u["fixed_ip"], u["mac"], u.get("name") or u.get("hostname"), u.get("network_id"))
            for u in data.unifi_known
            if u.get("use_fixedip") and u.get("fixed_ip") and u.get("mac")
        ]
        try:
            return build_ipam(networks, sightings, reservations, names)
        except Exception:  # noqa: BLE001 - never let IPAM break polling
            _LOGGER.exception("Failed to build the address view")
            return {}

    def _alert_events(self, data: CirrusData) -> None:
        """Fire ovcirrus_alert once for each new, unacknowledged Cirrus alert (none on the very first read)."""
        fresh = self.store.observe_alerts([a["id"] for a in data.alerts])
        for alert in data.alerts:
            if alert["id"] in fresh and not alert["acknowledged"]:
                self.hass.bus.async_fire(
                    EVENT_ALERT,
                    {"entry_id": self.config_entry.entry_id, **{k: v for k, v in alert.items() if k != "rank"}},
                )

    def _observe(self, data: CirrusData) -> None:
        """New-device detection over everything placed on the maps."""
        seen: dict[str, dict] = {}
        for site_map in data.maps.values():
            for node in walk_nodes(site_map["root"]):
                mac = node.get("mac")
                if mac and node.get("kind") in ("wireless", "wired", "manual"):
                    seen[mac] = {
                        "name": node["name"],
                        "hostname": node.get("hostname"),
                        "vendor": node.get("vendor"),
                        "ip": node.get("ip"),
                        "where": node.get("where"),
                        "type": node.get("type_label"),
                        "site": site_map.get("site_name"),
                    }
        for new in self.store.observe(seen):
            _LOGGER.info("New device on the network: %s", new)
            self.hass.bus.async_fire(EVENT_NEW_CLIENT, {"entry_id": self.config_entry.entry_id, **new})
        for site_map in data.maps.values():
            for node in walk_nodes(site_map["root"]):
                if node.get("mac") and self.store.is_new(node["mac"]):
                    node["is_new"] = True
            site_map["summary"]["new_devices"] = len(self.store.recent_new())

    async def async_ssid_inventory(self) -> dict:
        """Which SSIDs each AP broadcasts (from Cirrus's SSID config and assignments) with client counts. A read."""
        data = self.data or CirrusData()
        ssids = await self.client.get_ssids(self.org_id)
        names = [s.get("name") for s in ssids if s.get("name")]
        got = await asyncio.gather(*(self.client.get_ssid(self.org_id, n) for n in names), return_exceptions=True)
        details, errors = {}, []
        for n, d in zip(names, got):
            if isinstance(d, Exception):
                errors.append(f"{n}: {d}")
            elif isinstance(d, dict):
                details[n] = {**(d.get("ssid") or {}), "assignments": d.get("assignments") or []}
        try:
            groups = await self.client.get_groups(self.org_id)
        except Exception as err:  # noqa: BLE001 - assignments alone still answer most of it
            groups = []
            errors.append(f"groups: {err}")
        inv = ssid_inventory(ssids, details, groups, list(data.devices.values()), list((data.clients or {}).values()))
        ap = next((d for d in data.devices.values() if d.get("deviceFamily") == "AP"), {})
        inv["errors"] = errors
        inv["shape"] = {"ap_keys": sorted(ap), "group_keys": sorted(groups[0]) if groups else [],
                        "group_ssids_sample": (groups[0].get("ssids") if groups else None)}
        return inv

    # ---------------------------------------------------------------- UNP designer (preview only)
    async def _designer_ctx(self) -> dict:
        from homeassistant.components.network import async_get_source_ip

        data = self.data or CirrusData()
        targets: dict[str, dict] = {}
        for u in data.unps.values():
            for a in u.get("assignments") or []:
                if a.get("group_id"):
                    targets.setdefault("g:" + a["group_id"], {"id": "g:" + a["group_id"], "kind": "AP group", "name": a["target"],
                                                              "group_id": a["group_id"], "site_id": a.get("site_id")})
        now = time.monotonic()
        if self._groups is None or now - self._groups[0] > 300:
            try:
                self._groups = (now, await self.client.get_groups(self.org_id))
            except Exception as err:  # noqa: BLE001 - fall back to the groups the UNPs already name
                _LOGGER.debug("Could not read device groups: %s", err)
                self._groups = (now, (self._groups or (0, []))[1])
        for g in self._groups[1]:
            if not g.get("id"):
                continue
            kind = "AP group" if g.get("ssids") else "Device group"
            targets["g:" + g["id"]] = {"id": "g:" + g["id"], "kind": kind, "name": g.get("name") or g["id"],
                                       "group_id": g["id"], "site_id": (g.get("site") or {}).get("id"),
                                       "devices": g.get("numberOfDevices")}
        for serial, d in data.devices.items():
            if d.get("deviceFamily") == "AOS" and d.get("macAddress"):
                targets.setdefault("d:" + serial, {"id": "d:" + serial, "kind": "Switch", "name": d.get("name") or d.get("friendlyName") or serial,
                                                   "device_mac": d["macAddress"], "device_sn": serial,
                                                   "site_id": (d.get("site") or {}).get("id")})
        try:
            ha_ip = await async_get_source_ip(self.hass)
        except Exception:  # noqa: BLE001 - only used to offer "Home Assistant" as a destination
            ha_ip = None
        iana = await self.hass.async_add_executor_job(_iana_ports)
        ports = await self._service_ports()
        vlans = {int(v) for v in (data.vlans or {}) if str(v).isdigit()}
        return {
            "org_id": self.org_id,
            "networks": [{k: n.get(k) for k in ("id", "name", "cidr", "vlan", "gateway")} for n in (data.ipam or {}).get("networks") or []],
            "targets": sorted(targets.values(), key=lambda t: (t["kind"], t["name"].lower())),
            "unps": sorted(data.unps),
            "vlans": sorted(vlans | {n.get("vlan") for n in (data.ipam or {}).get("networks") or [] if n.get("source") == "Cirrus" and n.get("vlan")}),
            "ha_ip": ha_ip,
            "iana": iana,
            "service_ports": ports or designer.CIRRUS_DEFAULT_PORTS,
            "service_ports_live": ports is not None,
            "ip_groups": await self._ip_groups(),
            "policies": await self._all_policies(),
            **await self._svc_catalog(),
        }

    async def _svc_catalog(self) -> dict:
        """Cirrus's service groups and policy services, re-read every 5 minutes; None for each that can't be read
        (the designer then won't create a group, but can't name an existing one either)."""
        now = time.monotonic()
        if self._svcgroups is None or now - self._svcgroups[0] > 300:
            out: dict = {}
            for key, call in (("service_groups", self.client.get_service_groups), ("policy_services", self.client.get_policy_services)):
                try:
                    out[key] = await call(self.org_id)
                except Exception as err:  # noqa: BLE001
                    _LOGGER.debug("Could not read Cirrus %s: %s", key, err)
                    out[key] = None
            self._svcgroups = (now, out)
        return self._svcgroups[1]

    async def _ip_groups(self) -> list[dict] | None:
        """Cirrus IP groups, re-read every 5 minutes; None when they can't be read (the designer then writes one
        rule per local range, as before IP group support)."""
        now = time.monotonic()
        if self._ipgroups is None or now - self._ipgroups[0] > 300:
            try:
                self._ipgroups = (now, await self.client.get_ip_groups(self.org_id))
            except Exception as err:  # noqa: BLE001
                _LOGGER.debug("Could not read Cirrus IP groups: %s", err)
                self._ipgroups = (now, None)
        return self._ipgroups[1]

    async def _all_policies(self) -> list[dict] | None:
        """Every switch rule in Cirrus (flattened, with id and precedence), read fresh so a shared Com- rule made a
        moment ago is reused, not made twice; None when they can't be read (no shared rules then)."""
        try:
            rows = await self.client.get_unified_policies(self.org_id)
        except Exception as err:  # noqa: BLE001
            _LOGGER.debug("Could not read Cirrus switch rules: %s", err)
            return None
        out = []
        for r in rows or []:
            n, i = designer.row_name_id(r)
            pol = r.get("policy") if isinstance(r.get("policy"), dict) else r
            out.append({**pol, "name": n, **({"id": i} if i is not None else {})})
        return out

    async def _designer_send(self, q: dict, state: dict) -> None:
        """Send one designer request. When Cirrus refuses the documented body with HTTP 400, other shapes are tried:
        the policy list with its id, a rule naming its IP group by name only, IP group ranges as ip/mask. An IP
        group created earlier in the same run is read back so later rules can name it with its id.
        state: {"list_id": the list's id (for PUTs), "groups": {name: group as read back}}."""
        body = q["body"]
        l3 = ((body.get("policy") or {}).get("condition") or {}).get("l3Ips") or {}
        grp = l3.get("dstIpGroup")
        if isinstance(grp, dict) and "id" not in grp and grp.get("name") in state.get("groups", {}):
            l3["dstIpGroup"] = designer._group_ref(state["groups"][grp["name"]])
        # A policy service names its service port by id (as the one tested live did); a port made earlier in
        # this run has no id until Cirrus is read again.
        dsp = body.get("dstServicePort") if q["path"].endswith("/policy-services") else None
        if isinstance(dsp, dict) and not dsp.get("id"):
            if "ports" not in state:
                state["ports"] = await self.client.get_service_ports(self.org_id)
            want = (str(dsp.get("protocol") or "").upper(), int(dsp["startPort"]), int(dsp.get("endPort") or dsp["startPort"]))
            hit = next((p for p in state["ports"] if p.get("name") == dsp.get("name") and designer._sp_key(p) == want), None) \
                or next((p for p in state["ports"] if designer._sp_key(p) == want), None)
            if hit and hit.get("id") is not None:
                dsp["id"] = str(hit["id"])
        l4 = ((body.get("policy") or {}).get("condition") or {}).get("l4Services") or {}
        sgr = l4.get("serviceGroup")
        full_sg = None
        if isinstance(sgr, dict):
            if "sgroups" not in state or sgr.get("name") not in state["sgroups"]:
                state["sgroups"] = {g.get("name"): g for g in await self.client.get_service_groups(self.org_id) if isinstance(g, dict)}
            full_sg = state["sgroups"].get(sgr.get("name"))
            if full_sg and not sgr.get("id"):
                sgr["id"] = full_sg.get("id")
        bodies = [body]
        if full_sg:
            # Fallback: the group as a hand-built rule carries it (the whole group, again under "data").
            pol = body["policy"]
            bodies.append({"policy": {**pol, "condition": {**pol["condition"], "l4Services": {
                **l4, "serviceGroup": {**full_sg, "data": full_sg, "type": "USE_EXISTING"}}}}})
        if q["method"] == "PUT" and "policyList" in body and state.get("list_id") is not None:
            bodies.append({**body, "policyList": {**body["policyList"], "id": state["list_id"]}})
        if isinstance(l3.get("dstIpGroup"), dict):
            pol = body["policy"]
            bodies.append({"policy": {**pol, "condition": {**pol["condition"], "l3Ips": {**l3, "dstIpGroup": l3["dstIpGroup"].get("name")}}}})
        if q["path"].endswith("/ip-groups") and q["method"] == "POST":
            nets = [ipaddress.ip_network(c) for c in body.get("ips") or []]
            bodies.append({**body, "ips": [f"{n.network_address}/{n.netmask}" for n in nets]})
        err: Exception | None = None
        for b in bodies:
            try:
                await self.client.send(q["method"], q["path"], b)
                err = None
                break
            except Exception as e:  # noqa: BLE001 - the caller reports it
                err = e
                if "HTTP 400" not in str(e):
                    break
        if err is not None:
            raise err
        if q["path"].endswith("/ip-groups") and q["method"] == "POST":
            self._ipgroups = None
            for g in await self.client.get_ip_groups(self.org_id):
                if g.get("name") == body.get("name"):
                    state.setdefault("groups", {})[g["name"]] = g
        if q["method"] == "POST" and q["path"].endswith(("/service-ports", "/policy-services", "/service-groups")):
            self._svcgroups = None
            if q["path"].endswith("/service-ports"):
                self._svc_ports = None
                state.pop("ports", None)
            elif q["path"].endswith("/service-groups"):
                state.pop("sgroups", None)

    async def _service_ports(self) -> list | None:
        """Cirrus's service ports, re-read every 10 minutes; None when Cirrus won't serve them to this account."""
        now = time.monotonic()
        if self._svc_ports is None or now - self._svc_ports[0] > 600:
            try:
                rows = await self.client.get_service_ports(self.org_id)
                self._svc_ports = (now, rows if rows else None)
            except Exception as err:  # noqa: BLE001 - the designer falls back to Cirrus's built-in list
                _LOGGER.debug("Could not read Cirrus service ports, using the built-in list: %s", err)
                self._svc_ports = (now, None)
        return self._svc_ports[1]

    async def async_designer_options(self) -> dict:
        ctx = await self._designer_ctx()
        return {**{k: v for k, v in ctx.items() if k not in ("iana", "org_id", "service_ports", "policy_services", "service_groups", "ip_groups")},
                "services": [*designer.sg_catalogue(ctx.get("service_groups")), *designer.catalogue(ctx["service_ports"])],
                "service_groups_live": ctx.get("service_groups") is not None,
                "templates": designer.TEMPLATES, "dest_kinds": designer.DEST_KINDS,
                "created": [{"name": n, "created": r.get("created"), "rules": len(r.get("policies") or [])}
                            for n, r in self.store.designed_unps.items()]}

    async def async_designer_preview(self, design: dict) -> dict:
        return designer.build_preview(design, await self._designer_ctx())

    async def async_designer_apply(self, design: dict) -> dict:
        """Create the designed UNP in Cirrus: service ports, policies, the policy list, then the UNP. The requests
        are rebuilt here from the design (never taken from the browser). If Cirrus refuses one, everything this
        call already created is deleted again, newest first."""
        pv = designer.build_preview(design, await self._designer_ctx())
        if not pv["ok"]:
            return {"ok": False, "errors": pv["errors"], "steps": []}
        made = designer.created_names(pv)
        pols, lists = await asyncio.gather(self.client.get_unified_policies(self.org_id), self.client.get_policy_lists(self.org_id))
        taken = {designer.row_name_id(r)[0] for r in [*pols, *lists]}
        clash = [n for n in [made["list"], *made["policies"]] if n and n in taken]
        if clash:
            return {"ok": False, "steps": [], "errors": [f"Cirrus already has a policy or list called {', '.join(clash)}; pick another UNP name."]}
        steps: list[dict] = []
        done = {"arp": None, "list": None, "policies": [], "ports": [], "groups": [], "policy_services": [], "service_groups": []}
        state: dict = {}
        for q in pv["requests"]:
            try:
                await self._designer_send(q, state)
            except Exception as err:  # noqa: BLE001 - report it and undo what this call created
                _LOGGER.warning("Designer: Cirrus refused '%s': %s", q["purpose"], err)
                steps.append({"purpose": q["purpose"], "ok": False, "error": str(err)})
                undo = await self._designer_remove(done)
                if not all(s["ok"] for s in undo):
                    # Keep a record of what may be left so the Delete button can finish the clean-up later.
                    self.store.designed_unps[made["arp"]] = {**done, "partial": True, "design": design,
                                                             "created": datetime.now(timezone.utc).isoformat(timespec="seconds")}
                    await self.store.async_save()
                return {"ok": False, "steps": steps, "undo": undo,
                        "errors": [f"Cirrus refused step {len(steps)} ({q['purpose']}): {err}"]}
            steps.append({"purpose": q["purpose"], "ok": True})
            designer.track_done(done, q, made)
        # IP groups, policy services and service groups are kept under other keys: like service ports they may be
        # shared, so deleting the UNP leaves them (only an undo, which passes "groups" etc., deletes them).
        self.store.designed_unps[made["arp"]] = {**designer.keep_record(done), "created": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                                                 "design": design}
        await self.store.async_save()
        self._topology_at = 0.0  # UNPs are re-read with the topology; without this the designer sees the old list
        await self.async_request_refresh()
        return {"ok": True, "steps": steps, "errors": [], "name": made["arp"]}

    async def async_designer_load(self, name: str) -> dict:
        """A UNP this designer made: its stored design and the summary of its rules (a read)."""
        rec = self.store.designed_unps.get(name)
        if not rec or rec.get("partial") or not rec.get("design"):
            return {"ok": False, "errors": [f"{name} wasn't fully created by this designer, so it can't be edited here."]}
        ctx = {**await self._designer_ctx(), "unps": []}
        pv = designer.build_preview({**rec["design"], "name": name}, ctx)
        rules: list[dict] = []
        dr = None
        if rec.get("list"):
            live, members, _, _ = await self._designer_live_list(rec["list"])
            rules = [{"name": p.get("name"), "precedence": p.get("precedence"), "text": designer.describe_policy(p)}
                     for p in sorted(live, key=lambda p: -(p.get("precedence") or 0))]
            dr = await self._designer_drift(name, rec, live, members, ctx)
        return {"ok": True, "name": name, "list": rec.get("list"), "design": rec["design"], "summary": pv["summary"],
                "policies": rec.get("policies") or [], "rules": rules, "drift": dr,
                "drift_lines": designer.drift_lines(dr) if dr else []}

    async def _designer_drift(self, name: str, rec: dict, live: list[dict], members: list[str], ctx: dict) -> dict | None:
        """How the UNP in Cirrus differs from what its stored design makes, setting by setting: its list's rules
        (built the way the list was: with shared rules or without), the UNP itself and where it and its list are
        assigned, and the shared service and IP groups its rules use. None when the design can't be built."""
        common = any(designer.is_common(m) for m in members)
        pv = designer.build_preview({**rec["design"], "name": name, "common": common}, {**ctx, "unps": []})
        if not pv["ok"]:
            return None
        dr = designer.drift(name, pv.get("policies") or [], live, rec.get("removed") or [])
        dr["unp"] = await self._designer_unp_drift(name, rec, pv)
        dr["objects"] = await self._designer_objects_drift(rec, live, name)
        dr["in_sync"] = dr["in_sync"] and not dr["unp"] and not dr["objects"]
        return dr

    async def _designer_unp_drift(self, name: str, rec: dict, pv: dict) -> list[str]:
        """The UNP's own settings, its VLAN on each target, and where its policy list is assigned."""
        q = next((r for r in pv.get("requests") or [] if r["method"] == "POST" and r["path"].endswith("/arps")), None)
        if q is None:
            return []
        body = q["body"]
        exp_t: dict[str, str | None] = {}
        for k, key in (("devices", "deviceMac"), ("deviceGroups", "deviceGroupId")):
            for a in (body.get("assignment") or {}).get(k) or []:
                vl = (a.get("vlanTunnelMapping") or {}).get("vlans") or []
                exp_t[str(a.get(key))] = ",".join(str(v) for v in vl) or None
        try:
            rows = await self.client.get_access_role_profiles(self.org_id)
            row = next((r for r in rows if (r.get("arp") or r).get("arpName") == name), None)
            if row is None:
                return [f"The UNP {name} isn't in Cirrus any more."]
            detail = await self.client.get_access_role_profile(self.org_id, (row.get("arp") or row).get("id"))
            lists = await self.client.get_policy_lists(self.org_id)
        except CirrusError as err:
            _LOGGER.debug("Designer: couldn't read the UNP %s for drift: %s", name, err)
            return [f"Couldn't read the UNP {name} from Cirrus, so its own settings weren't compared."]
        live_arp = detail.get("arp") if isinstance(detail.get("arp"), dict) else (row.get("arp") or row)
        lrow = next((r for r in lists if designer.row_name_id(r)[0] == rec.get("list")), None)
        lt = None
        if lrow is not None:
            lt = {str(a.get("deviceMac") or a.get("groupId") or (a.get("group") or {}).get("id"))
                  for a in lrow.get("assignments") or [] if a.get("deviceMac") or a.get("groupId") or (a.get("group") or {}).get("id")}
        return designer.unp_drift(body.get("arp") or {}, live_arp or {}, exp_t, detail.get("assignments") or [],
                                  rec.get("list"), lt)

    async def _designer_objects_drift(self, rec: dict, live: list[dict], name: str | None = None) -> list[str]:
        """Edits inside the shared service groups and IP groups the rules use, against the snapshot taken when the
        designer last wrote or accepted them (taken now, and saved, when there's none yet)."""
        try:
            sgs, ipgs = await asyncio.gather(self.client.get_service_groups(self.org_id), self.client.get_ip_groups(self.org_id))
        except CirrusError as err:
            _LOGGER.debug("Designer: couldn't read service/IP groups for drift: %s", err)
            return []
        async def opt(call):
            try:
                return await call(self.org_id)
            except CirrusError as err:
                _LOGGER.debug("Designer: drift read %s failed: %s", getattr(call, "__name__", call), err)
                return None
        cats, locs, pers, arps = await asyncio.gather(opt(self.client.get_iot_categories), opt(self.client.get_location_policies),
                                                      opt(self.client.get_period_policies), opt(self.client.get_access_role_profiles))
        arp = next(((r.get("arp") or r) for r in arps or [] if (r.get("arp") or r).get("arpName") == name), None)
        now = designer.objects_snapshot(live, sgs, ipgs, cats, name, arp, locs, pers)
        base = rec.get("objects")
        if not isinstance(base, dict):
            rec["objects"] = now
            await self.store.async_save()
            return []
        new_kinds = [k for k in now if k not in base]  # a snapshot from before these were read: start them now
        if new_kinds:
            base.update({k: now[k] for k in new_kinds})
            await self.store.async_save()
        return designer.objects_drift(base, now)

    async def async_designer_adopt(self, name: str, apply: bool = False) -> dict:
        """Pull simple edits made in Cirrus back into a designed UNP's stored design, so a rebuild keeps them.
        Without apply it only previews. Nothing is sent to Cirrus either way; only the stored design changes."""
        rec = self.store.designed_unps.get(name)
        if not rec or rec.get("partial") or not rec.get("design") or not rec.get("list"):
            return {"ok": False, "errors": [f"{name} wasn't fully created by this designer (with a policy list), so there's no design to update."],
                    "adopted": [], "left": []}
        live, members, row, _ = await self._designer_live_list(rec["list"])
        if row is None:
            return {"ok": False, "errors": [f"The policy list {rec['list']} isn't in Cirrus any more."], "adopted": [], "left": []}
        ctx = {**await self._designer_ctx(), "unps": []}
        common = any(designer.is_common(m) for m in members)
        res = designer.adopt(
            rec["design"], live,
            lambda d: designer.build_preview({**d, "name": name, "common": common}, ctx),
            lambda pv: designer.drift(name, pv.get("policies") or [], live, rec.get("removed") or []),
            ctx)
        dr = res.pop("drift", None) or {}
        if res["ok"]:
            # The UNP's own settings can't go into a design; edits inside shared groups are accepted as the new
            # baseline (the rules keep naming the group, so nothing in the design changes).
            pv = designer.build_preview({**res["design"], "name": name, "common": common}, ctx)
            dr["unp"] = await self._designer_unp_drift(name, rec, pv) if pv.get("ok") else []
            dr["objects"] = await self._designer_objects_drift(rec, live, name)
            res["left"] += [f"{x} Change it back in Cirrus; the designer doesn't hold UNP settings." for x in dr["unp"]]
            res["adopted"] += [f"{x[:-1]}; kept as it is now." for x in dr["objects"]]
            res["in_sync"] = bool(res.get("in_sync")) and not dr["unp"]
        res["drift_lines"] = designer.drift_lines(dr)
        if apply and res["ok"] and res["adopted"]:
            self.store.designed_unps[name] = {**{k: v for k, v in rec.items() if not (k == "objects" and dr.get("objects"))},
                                              "design": {k: v for k, v in res["design"].items() if k not in ("name", "common")},
                                              "adopted": datetime.now(timezone.utc).isoformat(timespec="seconds")}
            await self.store.async_save()
            res["saved"] = True
        return res

    async def async_designer_remove_rules(self, name: str, names: list[str], apply: bool = False) -> dict:
        """Take switch rules out of a UNP this designer made: its policy list is updated without them, then they're
        deleted (unless another list uses one). Without apply it only previews. If the list update is refused,
        nothing has changed; a refused delete leaves the rule in Cirrus, unused."""
        rec = self.store.designed_unps.get(name)
        if not rec or rec.get("partial") or not rec.get("list"):
            return {"ok": False, "errors": [f"{name} wasn't fully created by this designer (with a policy list), so rules can't be removed here."],
                    "steps": [], "requests": []}
        live, members, row, _ = await self._designer_live_list(rec["list"])
        if row is None:
            return {"ok": False, "errors": [f"The policy list {rec['list']} isn't in Cirrus any more."], "steps": [], "requests": []}
        shared: set[str] = set()
        for r in await self.client.get_policy_lists(self.org_id):
            if designer.row_name_id(r)[0] == rec["list"]:
                continue
            obj = (r.get("policyList") if isinstance(r.get("policyList"), dict) else r) or {}
            for m in obj.get("policies") or obj.get("policiesData") or []:
                shared.add(m if isinstance(m, str) else (m or {}).get("name"))
        pv = designer.build_remove(live, members, names, rec["list"], self.org_id, shared)
        if pv["ok"]:
            await self._designer_add_resend(pv, name, rec["list"])
        if not apply or not pv["ok"]:
            return pv
        steps: list[dict] = []
        state = {"list_id": designer.row_name_id(row)[1]}
        for q in pv["requests"]:
            try:
                await self._designer_send(q, state)
                err = None
            except Exception as e:  # noqa: BLE001 - report it
                err = e
            if err is not None:
                _LOGGER.warning("Designer: Cirrus refused '%s': %s", q["purpose"], err)
                steps.append({"purpose": q["purpose"], "ok": False, "error": str(err)})
                if q.get("soft"):
                    steps[-1]["soft"] = True
                    pv["warnings"].append(f"Cirrus refused re-sending the UNP ({err}); the list is updated in Cirrus, "
                                          "but check the switch has the new rules.")
                    continue
                if q["method"] == "PUT":
                    return {**pv, "ok": False, "steps": steps, "errors": [f"Cirrus refused the list update, so nothing changed: {err}"]}
                pv["warnings"].append("The rules are out of the list (so they no longer apply) but Cirrus didn't delete them.")
                break
            steps.append({"purpose": q["purpose"], "ok": True})
        # A rule Cirrus wouldn't delete stays on the record, so deleting the UNP later still cleans it up.
        gone = set(names) if all(s["ok"] or s.get("soft") for s in steps) else set(names) - set(pv["removed"])
        rec["policies"] = [p for p in rec.get("policies") or [] if p not in gone]
        rec["removed"] = [*(rec.get("removed") or []), *names]
        await self.store.async_save()
        _, members_after, _, _ = await self._designer_live_list(rec["list"])
        self._topology_at = 0.0
        await self.async_request_refresh()
        return {**pv, "ok": True, "steps": steps, "errors": [], "name": name,
                "still_listed": [n for n in names if n in members_after], "list_count": len(members_after)}

    async def _designer_live_list(self, list_name: str) -> tuple[list[dict], list[str], dict | None, dict]:
        """The policy list as Cirrus has it now: (its policies, member names, the list row, all policies by name)."""
        pols, lists = await asyncio.gather(self.client.get_unified_policies(self.org_id), self.client.get_policy_lists(self.org_id))
        by_name = {}
        for r in pols:
            n, i = designer.row_name_id(r)
            pol = r.get("policy") if isinstance(r.get("policy"), dict) else r
            by_name[n] = {**pol, "id": i} if i is not None and pol.get("id") is None else pol
        row = next((r for r in lists if designer.row_name_id(r)[0] == list_name), None)
        obj = (row.get("policyList") if isinstance((row or {}).get("policyList"), dict) else row) or {}
        raw = obj.get("policies") or obj.get("policiesData") or []
        members = [m if isinstance(m, str) else (m or {}).get("name") for m in raw]
        members = [m for m in members if m]
        return [by_name[m] for m in members if m in by_name], members, row, by_name

    async def async_designer_append(self, name: str, rules: list[dict], apply: bool = False,
                                    service_groups: list[dict] | None = None) -> dict:
        """Add rules to a UNP this designer made: new policies, then the policy list updated to include them.
        Existing rules are left alone. Built here from the stored design (never from the browser). Without apply
        it only previews. If Cirrus refuses a step, the new policies already created are deleted again."""
        rec = self.store.designed_unps.get(name)
        if not rec or rec.get("partial") or not rec.get("design") or not rec.get("list"):
            return {"ok": False, "errors": [f"{name} wasn't fully created by this designer (with a policy list), so rules can't be added here."],
                    "steps": [], "requests": []}
        design = {**rec["design"], "name": name}
        if service_groups is not None:
            design["service_groups"] = service_groups
        live, members, row, by_name = await self._designer_live_list(rec["list"])
        if row is None:
            return {"ok": False, "errors": [f"The policy list {rec['list']} isn't in Cirrus any more."], "steps": [], "requests": []}
        pv = designer.build_append(design, rules, live, await self._designer_ctx(), rec["list"], members)
        if pv["ok"]:
            await self._designer_add_resend(pv, name, rec["list"])
        if not apply or not pv["ok"]:
            return pv
        clash = [n for n in pv["new_policies"] if n in by_name]
        if clash:
            return {**pv, "ok": False, "steps": [], "errors": [f"Cirrus already has a policy called {', '.join(clash)}."]}
        steps: list[dict] = []
        done: dict = {"arp": None, "list": None, "policies": [], "ports": [], "groups": [], "policy_services": [], "service_groups": []}
        state = {"list_id": designer.row_name_id(row)[1]}
        for q in pv["requests"]:
            try:
                await self._designer_send(q, state)
            except Exception as err:  # noqa: BLE001 - report it, undo below
                _LOGGER.warning("Designer: Cirrus refused '%s': %s", q["purpose"], err)
                steps.append({"purpose": q["purpose"], "ok": False, "error": str(err)})
                if q.get("soft"):
                    pv["warnings"].append(f"Cirrus refused re-sending the UNP ({err}); the list is updated in Cirrus, "
                                          "but check the switch has the new rules.")
                    continue
                undo = await self._designer_remove(done)
                return {**pv, "ok": False, "steps": steps, "undo": undo,
                        "errors": [f"Cirrus refused step {len(steps)} ({q['purpose']}): {err}"]}
            steps.append({"purpose": q["purpose"], "ok": True})
            designer.track_done(done, q)
        made = done["policies"]
        # Record what was added, with the rules in design order (above a final block-everything rule, if any).
        old = list(design.get("rules") or [])
        at = len(old) - 1 if old and designer._is_block_all(old[-1]) else len(old)
        new_rec = designer.keep_record({k: v for k, v in done.items() if k not in ("arp", "list")}, rec)
        new_rec["design"] = {**rec["design"], "rules": [*old[:at], *rules, *old[at:]]}
        if service_groups is not None:
            new_rec["design"]["service_groups"] = service_groups
        new_rec.pop("objects", None)  # re-snapshot the groups, new ones included, at the next check
        rec.clear()
        rec.update(new_rec)
        await self.store.async_save()
        # Read the new rules back, so a field Cirrus ignored (srcPortRange on the first inbound rule) shows up now.
        _, members_after, _, by_after = await self._designer_live_list(rec["list"])
        read_back = [{"name": n, "in_list": n in members_after, "precedence": (by_after.get(n) or {}).get("precedence"),
                      "l4": ((by_after.get(n) or {}).get("condition") or {}).get("l4Services"),
                      "l3": ((by_after.get(n) or {}).get("condition") or {}).get("l3Ips")} for n in made]
        self._topology_at = 0.0
        await self.async_request_refresh()
        return {**pv, "ok": True, "steps": steps, "errors": [], "name": name, "read_back": read_back}

    async def async_designer_rebuild(self, name: str, rules: list[dict] | None = None, default_deny: bool | None = None,
                                     apply: bool = False, service_groups: list[dict] | None = None) -> dict:
        """Rebuild the policy list of a UNP this designer made from its design (or from edited rules): new switch
        rules first, then the list pointed at them in one update, then the old rules deleted. The UNP, its VLAN and
        its assignments stay. Without apply it only previews. A refused step before the list update undoes what
        this run created, so the list keeps working on its old rules."""
        rec = self.store.designed_unps.get(name)
        if not rec or rec.get("partial") or not rec.get("design") or not rec.get("list"):
            return {"ok": False, "errors": [f"{name} wasn't fully created by this designer (with a policy list), so it can't be rebuilt here."],
                    "steps": [], "requests": []}
        design = {**rec["design"], "name": name}
        if rules is not None:
            design["rules"] = rules
        if default_deny is not None:
            design["default_deny"] = default_deny
        if service_groups is not None:
            design["service_groups"] = service_groups
        live, members, row, by_name = await self._designer_live_list(rec["list"])
        if row is None:
            return {"ok": False, "errors": [f"The policy list {rec['list']} isn't in Cirrus any more."], "steps": [], "requests": []}
        shared: set[str] = set()
        for r in await self.client.get_policy_lists(self.org_id):
            if designer.row_name_id(r)[0] == rec["list"]:
                continue
            obj = (r.get("policyList") if isinstance(r.get("policyList"), dict) else r) or {}
            for m in obj.get("policies") or obj.get("policiesData") or []:
                shared.add(m if isinstance(m, str) else (m or {}).get("name"))
        made_names = set(rec.get("policies") or []) | {n for n in members if n.startswith(name[: designer.POLICY_NAME_MAX - 4] + "-")}
        ctx = await self._designer_ctx()
        pv = designer.build_rebuild(design, live, members, sorted(made_names), ctx, rec["list"], shared, set(by_name))
        # Changes made in Cirrus since the last designer run are replaced by a rebuild: say which, before confirm.
        dr = await self._designer_drift(name, rec, live, members, ctx)
        pv["drift"] = dr
        if dr and not dr["in_sync"]:
            pv["warnings"] = [f"{name}'s rules were changed outside the designer; a rebuild replaces those changes:",
                              *designer.drift_lines(dr), *(pv.get("warnings") or [])]
        if pv["ok"]:
            await self._designer_add_resend(pv, name, rec["list"], pv.get("members") or pv["new_policies"])
        if not apply or not pv["ok"]:
            return pv
        clash = [n for n in pv["new_policies"] if n in by_name]
        if clash:
            return {**pv, "ok": False, "steps": [], "errors": [f"Cirrus already has a policy called {', '.join(clash)}."]}
        steps: list[dict] = []
        done: dict = {"arp": None, "list": None, "policies": [], "ports": [], "groups": [], "policy_services": [], "service_groups": []}
        state = {"list_id": designer.row_name_id(row)[1]}
        switched = False
        for q in pv["requests"]:
            try:
                await self._designer_send(q, state)
            except Exception as err:  # noqa: BLE001 - report it; undo if the list still uses the old rules
                _LOGGER.warning("Designer: Cirrus refused '%s': %s", q["purpose"], err)
                steps.append({"purpose": q["purpose"], "ok": False, "error": str(err)})
                if q.get("soft"):
                    pv["warnings"].append(f"Cirrus refused re-sending the UNP ({err}); the list is updated in Cirrus, "
                                          "but check the switch has the new rules.")
                    continue
                if not switched:
                    undo = await self._designer_remove(done)
                    return {**pv, "ok": False, "steps": steps, "undo": undo,
                            "errors": [f"Cirrus refused step {len(steps)} ({q['purpose']}): {err}. The list still uses its old rules."]}
                pv["warnings"].append("The list now uses the new rules, but Cirrus didn't delete the old ones; they no longer apply.")
                break
            steps.append({"purpose": q["purpose"], "ok": True})
            if q["method"] == "PUT":
                switched = True
            designer.track_done(done, q)
        made = done["policies"]
        # Old rules Cirrus wouldn't delete stay on the record, so deleting the UNP later still cleans them up.
        leftover = [] if all(s["ok"] for s in steps) else [n for n in pv["old_policies"] if n in made_names and n not in shared]
        new_rec = designer.keep_record({k: v for k, v in done.items() if k not in ("arp", "list", "policies")}, rec)
        new_rec["design"] = {k: v for k, v in design.items() if k != "name"}
        new_rec["policies"] = [*made, *leftover]
        new_rec.pop("removed", None)
        new_rec.pop("objects", None)  # the groups as they are now become the new baseline at the next check
        rec.clear()
        rec.update(new_rec)
        await self.store.async_save()
        live_after, members_after, _, _ = await self._designer_live_list(rec["list"])
        read_back = [{"name": p.get("name"), "precedence": p.get("precedence"), "text": designer.describe_policy(p)}
                     for p in sorted(live_after, key=lambda p: -(p.get("precedence") or 0))]
        self._topology_at = 0.0
        await self.async_request_refresh()
        return {**pv, "ok": True, "steps": steps, "errors": [], "name": name, "read_back": read_back,
                "list_count": len(members_after), "missing": [n for n in made if n not in members_after]}

    async def _designer_add_resend(self, pv: dict, unp: str, list_name: str, members: list[str] | None = None) -> None:
        """Put a re-send of the UNP straight after the policy list update in pv's requests (see
        designer.arp_resend). members: the list's members after the run (default: from that update).
        If the UNP can't be read, the run goes ahead without it, with a warning."""
        if members is None:
            put = next((r for r in pv["requests"] if r["method"] == "PUT" and "policyList" in (r.get("body") or {})), None)
            members = list(((put or {}).get("body") or {}).get("policyList", {}).get("policies") or [])
        try:
            rows = await self.client.get_access_role_profiles(self.org_id)
            row = next((r for r in rows if (r.get("arp") or r).get("arpName") == unp or r.get("name") == unp), None)
            arp_id = (row or {}).get("id") or ((row or {}).get("arp") or {}).get("id")
            detail = await self.client.get_access_role_profile(self.org_id, arp_id) if arp_id is not None else {}
        except CirrusError as err:
            detail, row = {}, None
            _LOGGER.debug("Designer: couldn't read the UNP %s: %s", unp, err)
        q = designer.arp_resend(detail, list_name, members, self.org_id) if detail else None
        if q is None:
            pv["warnings"].append(f"Couldn't read {unp}'s switch assignments, so it won't be re-sent; "
                                  "the switch may keep the old rules until it is re-applied in Cirrus.")
            return
        at = next((i for i, r in enumerate(pv["requests"]) if r["method"] == "PUT" and "policyList" in (r.get("body") or {})), None)
        pv["requests"].insert(len(pv["requests"]) if at is None else at + 1, q)

    async def async_designer_delete(self, name: str, design: dict | None = None) -> dict:
        """Delete a UNP the designer created, with its policy list and policies (only ones made here).
        With a design and no record (left over from a failed create before records were kept), only the policy
        list and rules named exactly as the designer names them for that design are deleted, never a UNP."""
        rec = self.store.designed_unps.get(name)
        if not rec and design and design.get("name") == name:
            pv = designer.build_preview(design, await self._designer_ctx())
            if pv["ok"]:
                made = designer.created_names(pv)
                rec = {"arp": None, "list": made["list"], "policies": made["policies"], "ports": []}
        if not rec:
            return {"ok": False, "steps": [], "errors": [f"{name} wasn't created by this designer, so it isn't deleted from here."]}
        undo = await self._designer_remove(rec)
        if all(s["ok"] for s in undo):
            self.store.designed_unps.pop(name, None)
            await self.store.async_save()
        self._topology_at = 0.0  # UNPs are re-read with the topology; without this the designer sees the old list
        await self.async_request_refresh()
        return {"ok": all(s["ok"] for s in undo), "steps": undo, "errors": [s["error"] for s in undo if not s["ok"]]}

    async def _designer_remove(self, made: dict) -> list[dict]:
        """Delete the UNP, then its list, then its policies (the order they depend on each other). Service ports
        are left: they are only names for port numbers, and other rules in Cirrus may use them."""
        base = f"/ov/v1/organizations/{self.org_id}/network-configuration"
        out: list[dict] = []

        async def step(purpose: str, method: str, path: str, body: dict, *alts: dict) -> None:
            # alts: other body shapes to try when Cirrus refuses the documented one (seen live: the policy-list
            # DELETE answers '"data" is required' to the spec's {"ids": [...]}).
            err: Exception | None = None
            for b in (body, *alts):
                try:
                    await self.client.send(method, path, b)
                    out.append({"purpose": purpose, "ok": True})
                    return
                except Exception as e:  # noqa: BLE001 - keep going: delete as much as possible
                    err = e
                    if "HTTP 400" not in str(e):
                        break
            _LOGGER.warning("Designer: could not %s: %s", purpose.lower(), err)
            out.append({"purpose": purpose, "ok": False, "error": str(err)})

        arps = await self.client.get_access_role_profiles(self.org_id) if made.get("arp") else []
        if made.get("arp") and not any(isinstance(a, dict) and (a.get("arpName") or a.get("name")) == made["arp"] for a in arps):
            out.append({"purpose": f"UNP {made['arp']} is already gone from Cirrus", "ok": True})
        elif made.get("arp"):
            await step(f"Delete the UNP {made['arp']}", "DELETE", f"{base}/arps", {"names": [made["arp"]]})
        if made.get("list"):
            rows = [r for r in await self.client.get_policy_lists(self.org_id) if designer.row_name_id(r)[0] == made["list"]]
            ids = [designer.row_name_id(r)[1] for r in rows if designer.row_name_id(r)[1] is not None]
            if ids:
                # Seen live: the spec's {"ids"} is refused with '"data" is required', and {"data": [ids]} with
                # '"data[0]" must be of type object', so try {id, name} objects, then the rows as Cirrus returns them.
                await step(f"Delete the policy list {made['list']}", "DELETE", f"{base}/unified-policy-lists",
                           {"ids": [str(i) for i in ids]},
                           {"data": [{"id": str(i), "name": made["list"]} for i in ids]},
                           {"data": [r.get("policyList") if isinstance(r.get("policyList"), dict) else r for r in rows]})
            else:
                out.append({"purpose": f"Policy list {made['list']} is already gone from Cirrus", "ok": True})
        if made.get("policies"):
            want = set(made["policies"])
            ids = [i for n, i in map(designer.row_name_id, await self.client.get_unified_policies(self.org_id)) if n in want and i is not None]
            if ids:
                await step(f"Delete {len(ids)} switch rule{'s' if len(ids) > 1 else ''}", "DELETE", f"{base}/unified-policies",
                           {"ids": [int(i) if str(i).isdigit() else i for i in ids]})
            if len(ids) < len(want):
                out.append({"purpose": f"{len(want) - len(ids)} of {len(want)} switch rules were already gone from Cirrus", "ok": True})
        # Only an undo passes these (made moments ago by the failed run): groups first, then the policy services
        # in them (Cirrus deletes by id; confirmed live for both). A UNP's record keeps them under *_made instead.
        for key, kind, getter in (("service_groups", "service-groups", "get_service_groups"),
                                  ("policy_services", "policy-services", "get_policy_services")):
            if made.get(key):
                want = set(made[key])
                ids = [x.get("id") for x in await getattr(self.client, getter)(self.org_id)
                       if isinstance(x, dict) and x.get("name") in want and x.get("id") is not None]
                if ids:
                    await step(f"Delete the {kind.replace('-', ' ')[:-1]}{'s' if len(ids) > 1 else ''} {', '.join(sorted(want))}",
                               "DELETE", f"{base}/{kind}", {"ids": ids})
                self._svcgroups = None
        if made.get("ports"):
            out.append({"purpose": f"Kept service port{'s' if len(made['ports']) > 1 else ''} {', '.join(made['ports'])} (harmless, may be shared)", "ok": True})
        if made.get("groups"):
            # Only an undo passes "groups" (an IP group made moments ago by the failed run); a UNP's record keeps
            # its groups as "ip_groups", which deleting the UNP leaves, like service ports.
            want = set(made["groups"])
            ids = [g.get("id") for g in await self.client.get_ip_groups(self.org_id) if g.get("name") in want and g.get("id") is not None]
            if ids:
                await step(f"Delete the IP group {', '.join(sorted(want))}", "DELETE", f"{base}/configuration-groups/ip-groups", {"ids": ids})
            self._ipgroups = None
        return out

    async def async_service_search(self, query: str) -> list[dict]:
        ports = await self._service_ports()
        return designer.service_search(await self.hass.async_add_executor_job(_iana_ports), query,
                                       services=designer.catalogue(ports or designer.CIRRUS_DEFAULT_PORTS))

    def registration_options(self) -> dict:
        """Networks with free addresses and the UNPs, for the registration form."""
        if not self.data:
            return {"networks": [], "unps": []}
        return registration.options(self.data.ipam, self.data.unps)

    def _ipam_net(self, network_id: str | None) -> dict | None:
        return next((n for n in (self.data.ipam or {}).get("networks") or [] if n["id"] == network_id), None) if self.data else None

    @staticmethod
    def _controls(net: dict) -> list[str]:
        """Addresses in a network known to be up right now (gateway + a few online devices): if none of them
        answer a ping either, silence from a free address proves nothing."""
        online = [a["ip"] for a in net.get("addresses") or [] if a.get("online")]
        return [x for x in [net.get("gateway"), *online[:6]] if x]

    async def async_ping_sweep(self, network_id: str) -> dict:
        """Ping every address the registration form offers as free in a network (read-only)."""
        net = self._ipam_net(network_id)
        if not net:
            raise ValueError("Unknown network")
        free = registration.free_addresses(net)
        res = await probe.probe([*free["pool"], *free["other"]], self._controls(net))
        res["network_id"] = network_id
        return res

    async def async_registration_preview(self, req: dict) -> dict:
        """What registering a device would change. Reads only (company properties are fetched fresh)."""
        if not self.data:
            return {"ok": False, "errors": ["No data from Cirrus yet."], "warnings": [], "notes": [], "changes": []}
        props, props_error = None, None
        try:
            props = await self.client.get_company_properties(self.org_id)
        except CirrusError as err:
            props_error = str(err)
        online = {
            mac: {"ip": c.get("ip"), "name": c.get("name") or c.get("hostname")}
            for mac, c in ((self.data.unifi or {}).get("clients") or {}).items()
        }
        ping = None
        net = self._ipam_net(req.get("network_id"))
        if net and req.get("ip") and net.get("source") == "UniFi":
            try:
                ping = await probe.probe([str(req["ip"]).strip()], self._controls(net))
            except (RuntimeError, ValueError) as err:
                ping = {"error": str(err)}
        return registration.build_preview(
            req,
            ping=ping,
            ipam=self.data.ipam,
            unps=self.data.unps,
            known=self.data.unifi_known,
            online=online,
            sessions=self.data.sessions,
            company_props=props,
            company_props_error=props_error,
            unifi_site=getattr(self.unifi, "site", None) if self.unifi else None,
        )

    # Fields of an existing ARP that are sent back unchanged when only an assignment is added (Cirrus's update
    # call needs the "arp" object; these are the plain settings its spec lists, never policies or captive portal).
    _ARP_KEEP = ("arpName", "mappingType", "authFlag", "mobileTag", "redirectStatus", "dhcpOption82Status", "childStatus",
                 "inactivityInterval", "clientSessionLogging", "walledGarden", "clientIsolationAllowedList",
                 "bandwidthControl", "captivePortal")

    async def async_unp_assign(self, name: str, target_id: str, vlan: int, apply: bool = False) -> dict:
        """Assign an existing UNP to one more switch (VLAN mapping), keeping its other assignments: Cirrus's
        update takes an ASSIGN entry, so existing AP group / switch assignments are not resent. With apply=False
        nothing is sent; the result shows the UNP as Cirrus has it and the exact request."""
        rows = await self.client.get_access_role_profiles(self.org_id)
        row = next((r for r in rows if r.get("arpName") == name or r.get("name") == name), None)
        if not row:
            return {"ok": False, "errors": [f"There is no UNP called {name} in Cirrus."]}
        detail = await self.client.get_access_role_profile(self.org_id, row.get("id"))
        src = detail.get("arp") if isinstance(detail.get("arp"), dict) else {**row, **detail}
        target = next((t for t in (await self._designer_ctx()).get("targets") or [] if t["id"] == target_id), None)
        errors: list[str] = []
        if not target or target.get("kind") != "Switch":
            errors.append("Pick a switch to assign it to.")
        if not 2 <= int(vlan) <= 4090:
            errors.append("The VLAN must be between 2 and 4090.")
        if (src.get("policyList") or {}).get("name") if isinstance(src.get("policyList"), dict) else src.get("policyList"):
            errors.append(f"{name} has a policy list; adding a switch to a UNP with rules isn't supported here yet.")
        assigned = detail.get("assignments") if isinstance(detail.get("assignments"), list) else row.get("assignments") or []
        mac = (target or {}).get("device_mac")
        if mac and any(norm_mac(a.get("deviceMac")) == norm_mac(mac) for a in assigned if isinstance(a, dict)):
            errors.append(f"{name} is already assigned to {target['name']}.")
        arp = {k: src[k] for k in self._ARP_KEEP if k in src}
        arp["arpName"] = name
        arp.setdefault("mappingType", "Vlan")
        body = {
            "arp": arp,
            "assignments": [{
                "deviceMac": mac,
                "vlanTunnelMapping": {"mappingType": "Vlan", "useExistingTunnel": False, "vlans": [str(int(vlan))]},
                "assignmentType": "ASSIGN",
                "mode": "DEVICE_MAC",
            }],
        }
        path = f"/ov/v1/organizations/{self.org_id}/network-configuration/arps"
        current = [{k: a.get(k) for k in ("mode", "groupId", "groupName", "deviceMac", "deviceName", "vlanTunnelMapping") if a.get(k) is not None}
                   for a in assigned if isinstance(a, dict)]
        out = {"ok": not errors, "errors": errors, "unp": name, "current_assignments": current,
               "arp_fields_read": sorted(src.keys()), "request": {"method": "PUT", "path": path, "body": body}}
        if errors or not apply:
            return out
        try:
            await self.client.send("PUT", path, body)
        except CirrusError as err:
            return {**out, "ok": False, "errors": [f"Cirrus refused the update: {err}"]}
        after = await self.client.get_access_role_profile(self.org_id, row.get("id"))
        now = after.get("assignments") if isinstance(after.get("assignments"), list) else []
        out["after_assignments"] = [{k: a.get(k) for k in ("mode", "groupId", "groupName", "deviceMac", "vlanTunnelMapping") if a.get(k) is not None}
                                    for a in now if isinstance(a, dict)]
        out["kept_all"] = len(now) >= len(assigned) + 1
        _LOGGER.info("UNP %s assigned to %s on VLAN %s", name, (target or {}).get("name"), vlan)
        await self.async_request_refresh()
        return out

    async def async_registration_apply(self, req: dict) -> dict:
        """Register a device: the preview is rebuilt here from fresh data (never taken from the browser), then
        sent in order: the UniFi reservation, the Cirrus company property, the CoA. If a Cirrus step is refused
        the UniFi client is put back as it was, so a failed registration leaves nothing half done."""
        if self.unifi:  # fresh known-clients list, so the update targets the right row and the undo is exact
            try:
                self.data.unifi_known = await self.unifi.known_clients()
            except UnifiError as err:
                return {"ok": False, "steps": [], "errors": [f"Could not read UniFi's clients: {err}"]}
        pv = await self.async_registration_preview(req)
        if not pv["ok"]:
            return {"ok": False, "steps": [], "errors": pv["errors"]}
        mac = pv["device"]["mac"]
        before = next((dict(k) for k in self.data.unifi_known if norm_mac(k.get("mac")) == mac), None)
        steps: list[dict] = []
        unifi_done: dict | None = None  # {"method", "path", "id"} of the UniFi change, for the undo
        for ch in pv["changes"]:
            q = ch["request"]
            try:
                if ch["system"] == "UniFi":
                    if not self.unifi:
                        raise UnifiError("No UniFi gateway is set up in this integration.")
                    path = q["path"].removeprefix("/proxy/network")
                    res = await self.unifi.send(q["method"], path, q["body"])
                    row = (res[0] if isinstance(res, list) and res else res) or {}
                    unifi_done = {"method": q["method"], "path": path, "id": row.get("_id") if isinstance(row, dict) else None}
                else:
                    path = q["path"].replace("/api/ov/v1/organizations/{org}", f"/ov/v1/organizations/{self.org_id}")
                    await self.client.send(q["method"], path, q["body"])
            except Exception as err:  # noqa: BLE001 - report it and undo the UniFi change
                _LOGGER.warning("Registration: %s refused '%s': %s", ch["system"], ch["title"], err)
                steps.append({"title": ch["title"], "system": ch["system"], "ok": False, "error": str(err)})
                undo = await self._registration_undo_unifi(unifi_done, before, mac) if unifi_done else None
                return {"ok": False, "steps": steps, "undo": undo,
                        "errors": [f"{ch['system']} refused “{ch['title']}”: {err}"]}
            steps.append({"title": ch["title"], "system": ch["system"], "ok": True})
        _LOGGER.info("Registration: %s (%s) registered: %s", pv["device"]["name"], mac, [s["title"] for s in steps])
        await self.async_request_refresh()
        return {"ok": True, "steps": steps, "errors": [], "device": pv["device"], "notes": pv["notes"]}

    async def _registration_undo_unifi(self, done: dict, before: dict | None, mac: str) -> dict:
        """Put the UniFi client back: restore its earlier name / fixed-IP fields, or delete the row we created."""
        try:
            if done["method"] == "PUT" and before is not None:
                keys = ("name", "use_fixedip", "fixed_ip", "network_id")
                body = {k: before.get(k) for k in keys if k in before}
                body.setdefault("use_fixedip", False)
                await self.unifi.send("PUT", done["path"], body)
            elif done["method"] == "POST":
                await self.unifi.send("POST", f"/api/s/{self.unifi.site}/cmd/stamgr", {"cmd": "forget-sta", "macs": [mac.lower()]})
            return {"ok": True}
        except Exception as err:  # noqa: BLE001
            _LOGGER.warning("Registration: could not undo the UniFi change: %s", err)
            return {"ok": False, "error": f"Could not undo the UniFi change ({err}); check the client in UniFi."}

    async def async_alert_details(self, alert_id: str) -> dict:
        """More about one alert for the card's details panel, fetched when it is opened. Read-only GETs:
        every field Cirrus sent for it, its category from the alert definitions, and the client's other alerts
        over the last 30 days."""
        raw = (self.data.alerts_raw if self.data else {}).get(str(alert_id))
        if raw is None:
            raise ValueError("That alert is no longer in the list from Cirrus.")
        out: dict = {"id": str(alert_id), "fields": {}, "category": None, "definition": None,
                     "client_history": None, "client_total": None, "errors": {}}
        for k, v in raw.items():
            if v in (None, "", [], {}) or isinstance(v, (dict, list)):
                continue
            out["fields"][k] = v
        now = time.monotonic()
        if self._alert_defs is None or now - self._alert_defs[0] > 3600:
            try:
                self._alert_defs = (now, await self.client.get_alert_definitions(self.org_id))
            except CirrusError as err:
                out["errors"]["definitions"] = str(err)
        if self._alert_defs:
            tid, name = raw.get("alertTypeId"), raw.get("alertType")
            d = next((d for d in self._alert_defs[1] if tid and tid in (d.get("alertTypeId"), d.get("id"))), None) or \
                next((d for d in self._alert_defs[1] if name and d.get("name") == name), None)
            if d:
                out["category"] = d.get("category")
                out["definition"] = {k: d.get(k) for k in ("name", "category", "severity", "isEnabled")}
        sta = raw.get("staMac")
        if sta:
            try:
                rows, out["client_total"] = await self.client.get_client_alerts(self.org_id, sta.upper())
                hist = parse_alerts(rows)
                out["client_history"] = [
                    {k: h.get(k) for k in ("id", "time", "severity", "type", "reason", "device", "ssid", "acknowledged")}
                    for h in hist
                ]
            except CirrusError as err:
                out["errors"]["client_history"] = str(err)
        return out

    async def async_client_history(self, mac: str, hours: int) -> dict:
        """A wireless client's signal, link speed and traffic history from Cirrus, for the card's details panel.
        Read-only; asked for when the panel's graph is shown."""
        sta = (norm_mac(mac) or mac or "").upper()
        if not sta:
            raise ValueError("No MAC address for that client.")
        return {"hours": hours, **await self.client.get_client_history(self.org_id, sta, hours)}

    async def async_acknowledge_alerts(
        self, ids: list[str] | None = None, alert_type: str | None = None, client_mac: str | None = None
    ) -> int:
        """Acknowledge unacknowledged alerts in Cirrus: the given ids, or every one matching the filters
        (all of them when nothing is given). Returns how many were acknowledged."""
        if not self.data:
            return 0
        wanted = set(ids or [])
        mine = {i for i in wanted if i.startswith("ins:")}
        if mine:
            # Link insights live here, not in Cirrus: dismissing one hides it for a day.
            if self.stats_db:
                await self.hass.async_add_executor_job(self.stats_db.dismiss, list(mine), time.time() + DISMISS_SECONDS)
            for a in self.insights:
                if a["id"] in mine:
                    a["acknowledged"] = True
            wanted -= mine
            if not wanted:
                self.async_set_updated_data(self.data)
                return len(mine)
        mac = norm_mac(client_mac) if client_mac else None
        targets = [
            a
            for a in self.data.alerts
            if not a["acknowledged"]
            and (not wanted or a["id"] in wanted)
            and (not alert_type or (a.get("type") or "").lower() == alert_type.lower())
            and (not mac or a.get("client_mac") == mac)
        ]
        if not targets:
            return 0
        await self.client.acknowledge_alerts(self.org_id, [a["id"] for a in targets])
        for a in targets:
            a["acknowledged"] = True
        self.async_set_updated_data(self.data)
        return len(targets)

    def rebuild(self) -> None:
        """Re-render maps from cached data (after an override, scan result or new asset)."""
        if not self.data:
            return
        self.data.maps = self._build_maps(self.data)
        self.data.ipam = self._build_ipam(self.data)
        self.data.firewall = self._build_firewall(self.data)
        self._observe(self.data)
        self.async_set_updated_data(self.data)

    def _apply_photos(self, site_map: dict) -> None:
        """Your uploaded pictures, by MAC (so they follow a client between Wi-Fi and cable) or map id."""
        photos = self.store.photos
        for node in walk_nodes(site_map["root"]):
            if node.get("kind") in ("internet", "ap", "switch", "gateway"):
                continue
            key = norm_mac(node.get("mac")) or node.get("id")
            node["photo_key"] = key
            p = photos.get(key or "") or photos.get(node.get("id") or "")
            if p:
                node["photo"] = f"{PHOTOS_URL}/{p['file']}?v={p.get('v', 0)}"

    # ---------------------------------------------------------------- discovery
    def _schedule_discovery(self, data: CirrusData) -> None:
        if not self.hass.data.setdefault(DOMAIN, {}).get("nmap_issue_cleared"):
            ir.async_delete_issue(self.hass, DOMAIN, "nmap_missing")  # left over from versions that used nmap
            self.hass.data[DOMAIN]["nmap_issue_cleared"] = True
        hours = float(self.config_entry.options.get(CONF_DISCOVERY_INTERVAL, DEFAULT_DISCOVERY_INTERVAL))
        for dev in self.manual_devices:
            ip = dev.get("ip")
            if not dev.get("discover") or not ip or ip in self._scanning:
                continue
            last = (self.store.services.get(ip) or {}).get("ts", 0)
            if time.time() - last > hours * 3600:
                mode = "full" if dev.get("scan") == "full" else "quick"
                self.hass.async_create_background_task(self.async_discover(ip, mode), f"ovcirrus discover {ip}")

    async def async_discover(self, ip: str, mode: str = "quick") -> dict:
        if ip in self._scanning:
            return self.services_view().get(ip) or {}
        self._scanning.add(ip)
        try:
            mine = {int(p) for p in self.store.port_labels.get("*", {}) if str(p).isdigit()}
            result = await (full_scan(ip, mine) if mode == "full" else discover(ip, mine))
            self.store.set_services(ip, result)
            self.rebuild()
            return self.services_view().get(ip, result)
        finally:
            self._scanning.discard(ip)

    def wired_count(self, data: CirrusData | None = None) -> int:
        data = data or self.data
        return sum(m["summary"]["wired_clients"] for m in data.maps.values())


def device_status(data: CirrusData, device: dict[str, Any]) -> str:
    mac = norm_mac(device.get("macAddress"))
    status = data.node_status.get(mac or "", "unknown")
    if status != "unknown":
        return status
    # Not in the topology's reachability (seen on an outdoor AP): fall back to when Cirrus last heard from it.
    seen = _int(device.get("lastSeenTime"))
    if not seen:
        return status
    age = time.time() - (seen / 1000 if seen > 10**11 else seen)
    if age < 15 * 60:
        return "online"
    return "offline" if age > 60 * 60 else "unknown"
