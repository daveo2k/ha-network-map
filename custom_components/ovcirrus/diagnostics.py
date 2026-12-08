"""Diagnostics for OmniVista Cirrus."""

from __future__ import annotations

from homeassistant.components.diagnostics import async_redact_data
from homeassistant.core import HomeAssistant

from .const import (
    CONF_APP_ID, CONF_APP_SECRET, CONF_SNMP_AUTH_KEY, CONF_SNMP_PRIV_KEY, CONF_SNMP_USERNAME, CONF_UNIFI_PASSWORD,
    CONF_UNIFI_USERNAME,
)
from .topology import WIFI_STAT_KEYS

TO_REDACT = {
    CONF_APP_ID, CONF_APP_SECRET, CONF_UNIFI_PASSWORD, CONF_UNIFI_USERNAME, CONF_SNMP_AUTH_KEY, CONF_SNMP_PRIV_KEY,
    CONF_SNMP_USERNAME, "wan_ip", "auth8021xName", "portalUsername", "devicePrivateKey",
    "manageRapVpnServerPrivateKey", "bridgeApWebPassword", "bridgeSshPassword", "meshPassphrase",
}


async def async_get_config_entry_diagnostics(hass: HomeAssistant, entry) -> dict:
    coordinator = entry.runtime_data
    data = coordinator.data
    return async_redact_data(
        {
            "entry": {"data": dict(entry.data), "options": dict(entry.options)},
            "sites": data.sites,
            "devices": data.devices,
            "client_count": len(data.clients),
            # The link-quality and traffic fields of a few wireless sessions (no MACs or addresses), to see the
            # units Cirrus uses for its rate fields.
            "client_stats_sample": [{k: c.get(k) for k in WIFI_STAT_KEYS} for c in list(data.clients.values())[:8]],
            "topology": data.topology,
            "lldp": data.lldp,
            "mac_table_sizes": {s: len(t.macs) for s, t in data.switch_tables.items()},
            "ssh_errors": data.ssh_errors,
            "map_summaries": {sid: m.get("summary") for sid, m in data.maps.items()},
            "unifi_wan": data.unifi.get("wan"),
            "unifi_error": data.unifi_error,
            "known_devices": len(coordinator.store.known),
            "overrides": len(coordinator.store.overrides),
            "service_scans": list(coordinator.store.services),
        },
        TO_REDACT,
    )
