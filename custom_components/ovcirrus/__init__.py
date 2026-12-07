"""OmniVista Cirrus integration for Home Assistant."""

from __future__ import annotations

import ipaddress
import asyncio
import logging
import time
from pathlib import Path

import voluptuous as vol

from homeassistant.components import frontend, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant, ServiceCall, SupportsResponse, callback
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.typing import ConfigType

from .api import CirrusClient, CirrusError, CirrusForbiddenError
from .assets import AssetCache
from .backup import BackupError, async_build_backup, async_restore_backup
from homeassistant.components import panel_custom

from .const import (
    CONF_PANEL_ADMIN,
    CONF_PANEL_TITLE,
    CONF_SHOW_PANEL,
    DEFAULT_PANEL_TITLE,
    PANEL_ELEMENT,
    PANEL_URL_PATH,
    CACHE_DIR,
    CACHE_URL,
    CARD_URL,
    CONF_APP_ID,
    CONF_APP_SECRET,
    CONF_UNIFI_PASSWORD,
    CONF_HOST,
    DOMAIN,
    IMAGES_URL,
    PHOTOS_DIR,
    PHOTOS_URL,
    USER_IMAGES_DIR,
    VERSION,
)
from .coordinator import CirrusCoordinator
from .history import RANGES
from .identify import TYPES
from .mac_table import norm_mac
from .photos import KEY_RE, PhotoError
from . import photos as photo_files
from .store import EntryStore
from .topology import model_slug

_LOGGER = logging.getLogger(__name__)

PLATFORMS = [Platform.BINARY_SENSOR, Platform.DEVICE_TRACKER, Platform.SENSOR]
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

CirrusConfigEntry = ConfigEntry  # runtime_data: CirrusCoordinator


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Register the map card and websocket API once."""
    frontend_dir = Path(__file__).parent / "frontend"
    cache_dir = Path(hass.config.path(CACHE_DIR))
    photos_dir = Path(hass.config.path(PHOTOS_DIR))
    await hass.async_add_executor_job(lambda: cache_dir.mkdir(parents=True, exist_ok=True))
    await hass.async_add_executor_job(lambda: photos_dir.mkdir(parents=True, exist_ok=True))
    await hass.http.async_register_static_paths(
        [
            StaticPathConfig(CARD_URL, str(frontend_dir / "ovcirrus-network-map.js"), cache_headers=False),
            StaticPathConfig(IMAGES_URL, str(frontend_dir / "images"), cache_headers=True),
            StaticPathConfig(CACHE_URL, str(cache_dir), cache_headers=True),
            StaticPathConfig(PHOTOS_URL, str(photos_dir), cache_headers=True),  # URLs carry ?v=
        ]
    )
    assets = AssetCache(
        async_get_clientsession(hass),
        cache_dir,
        CACHE_URL,
        hass.async_add_executor_job,
        lambda coro, name: hass.async_create_background_task(coro, name),
    )
    await assets.async_load()
    pending = {"handle": None}

    @callback
    def _assets_changed() -> None:
        # A logo/image/vendor list arrived: re-render maps once, a moment later.
        if pending["handle"]:
            return

        @callback
        def _run() -> None:
            pending["handle"] = None
            for entry in hass.config_entries.async_entries(DOMAIN):
                if entry.state is ConfigEntryState.LOADED:
                    entry.runtime_data.rebuild()

        pending["handle"] = hass.loop.call_later(3, _run)

    assets.on_change = _assets_changed
    hass.data.setdefault(DOMAIN, {})["assets"] = assets
    hass.data.setdefault(DOMAIN, {})["images"] = await hass.async_add_executor_job(
        _scan_images, frontend_dir / "images", Path(hass.config.path(USER_IMAGES_DIR))
    )
    frontend.add_extra_js_url(hass, f"{CARD_URL}?v={VERSION}")
    websocket_api.async_register_command(hass, ws_topology)
    websocket_api.async_register_command(hass, ws_set_override)
    websocket_api.async_register_command(hass, ws_set_parent)
    websocket_api.async_register_command(hass, ws_discover)
    websocket_api.async_register_command(hass, ws_set_position)
    websocket_api.async_register_command(hass, ws_save_device)
    websocket_api.async_register_command(hass, ws_remove_device)
    websocket_api.async_register_command(hass, ws_label_port)
    websocket_api.async_register_command(hass, ws_save_view)
    websocket_api.async_register_command(hass, ws_reset_positions)
    websocket_api.async_register_command(hass, ws_backup)
    websocket_api.async_register_command(hass, ws_rates)
    websocket_api.async_register_command(hass, ws_set_photo)
    websocket_api.async_register_command(hass, ws_restore)
    websocket_api.async_register_command(hass, ws_ack_alerts)
    websocket_api.async_register_command(hass, ws_register_options)
    websocket_api.async_register_command(hass, ws_register_preview)
    websocket_api.async_register_command(hass, ws_register_apply)
    websocket_api.async_register_command(hass, ws_aaa_inspect)
    websocket_api.async_register_command(hass, ws_unp_assign)
    websocket_api.async_register_command(hass, ws_register_ping)
    websocket_api.async_register_command(hass, ws_alert_details)
    websocket_api.async_register_command(hass, ws_client_history)
    websocket_api.async_register_command(hass, ws_link_history)
    websocket_api.async_register_command(hass, ws_link_usage)
    websocket_api.async_register_command(hass, ws_unp_design_options)
    websocket_api.async_register_command(hass, ws_unp_design_preview)
    websocket_api.async_register_command(hass, ws_service_search)
    websocket_api.async_register_command(hass, ws_unp_design_apply)
    websocket_api.async_register_command(hass, ws_unp_design_delete)
    websocket_api.async_register_command(hass, ws_unp_design_load)
    websocket_api.async_register_command(hass, ws_unp_design_append)
    websocket_api.async_register_command(hass, ws_unp_design_remove)
    websocket_api.async_register_command(hass, ws_unp_design_rebuild)
    websocket_api.async_register_command(hass, ws_unp_design_adopt)
    websocket_api.async_register_command(hass, ws_unp_policy_inspect)
    websocket_api.async_register_command(hass, ws_policy_audit)
    websocket_api.async_register_command(hass, ws_cirrus_get)
    websocket_api.async_register_command(hass, ws_ssid_inventory)
    websocket_api.async_register_command(hass, ws_service_probe)
    _register_services(hass)
    return True


ACK_SCHEMA = vol.Schema(
    {
        vol.Optional("config_entry_id"): str,
        vol.Optional("ids"): vol.All(cv.ensure_list, [cv.string]),
        vol.Optional("alert_type"): cv.string,
        vol.Optional("client_mac"): cv.string,
    }
)


def _register_services(hass: HomeAssistant) -> None:
    async def _ack(call: ServiceCall) -> dict:
        entries = [
            e
            for e in hass.config_entries.async_entries(DOMAIN)
            if e.state is ConfigEntryState.LOADED
            and (not call.data.get("config_entry_id") or e.entry_id == call.data["config_entry_id"])
        ]
        if not entries:
            raise ServiceValidationError("No loaded OmniVista Cirrus entry matches")
        total = 0
        for entry in entries:
            try:
                total += await entry.runtime_data.async_acknowledge_alerts(
                    call.data.get("ids"), call.data.get("alert_type"), call.data.get("client_mac")
                )
            except CirrusForbiddenError as err:
                raise HomeAssistantError(
                    f"The Cirrus application's user may not acknowledge alerts: {err}"
                ) from err
            except CirrusError as err:
                raise HomeAssistantError(f"Cirrus did not acknowledge the alerts: {err}") from err
        return {"acknowledged": total}

    hass.services.async_register(
        DOMAIN, "acknowledge_alerts", _ack, schema=ACK_SCHEMA, supports_response=SupportsResponse.OPTIONAL
    )


def _scan_images(builtin: Path, user: Path) -> dict[str, str]:
    """Map model slug -> image URL. Files in /config/www/ovcirrus override the bundled ones."""
    images: dict[str, str] = {}
    for folder, base in ((builtin, IMAGES_URL), (user, "/local/ovcirrus")):
        if not folder.is_dir():
            continue
        for file in folder.iterdir():
            if file.suffix.lower() in (".png", ".webp", ".jpg", ".jpeg", ".svg"):
                images[model_slug(file.stem)] = f"{base}/{file.name}"
    return images


async def async_migrate_entry(hass: HomeAssistant, entry: CirrusConfigEntry) -> bool:
    """1.1 -> 1.2: move the UniFi password from the options (visible to tools) into the entry data."""
    if entry.version > 1:
        return False
    if entry.minor_version < 2:
        data, options = dict(entry.data), dict(entry.options)
        if CONF_UNIFI_PASSWORD in options:
            data[CONF_UNIFI_PASSWORD] = options.pop(CONF_UNIFI_PASSWORD)
        hass.config_entries.async_update_entry(entry, data=data, options=options, minor_version=2)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: CirrusConfigEntry) -> bool:
    client = CirrusClient(
        async_get_clientsession(hass),
        entry.data[CONF_HOST],
        entry.data[CONF_APP_ID],
        entry.data[CONF_APP_SECRET],
    )
    store = EntryStore(hass, entry.entry_id)
    await store.async_load()
    coordinator = CirrusCoordinator(hass, entry, client, hass.data[DOMAIN]["assets"], store)
    await coordinator.async_config_entry_first_refresh()
    entry.runtime_data = coordinator
    await coordinator.start_rate_history()
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_on_unload(entry.add_update_listener(_async_reload))
    await _async_update_panel(hass, loading=entry.entry_id)
    return True


async def _async_update_panel(
    hass: HomeAssistant, unloading: str | None = None, loading: str | None = None
) -> None:
    """Show the full-screen map in the sidebar if any loaded entry asks for it.

    `loading` is the entry being set up right now: it is still SETUP_IN_PROGRESS at this point,
    so it must be counted explicitly (checking LOADED alone meant the panel was never added).
    """
    wanted = [
        e
        for e in hass.config_entries.async_entries(DOMAIN)
        if e.entry_id != unloading
        and (e.entry_id == loading or e.state is ConfigEntryState.LOADED)
        and e.options.get(CONF_SHOW_PANEL, True)
    ]
    data = hass.data.setdefault(DOMAIN, {})
    current = data.get("panel")
    desired = None
    if wanted:
        first = wanted[0]
        desired = (
            first.options.get(CONF_PANEL_TITLE) or DEFAULT_PANEL_TITLE,
            bool(first.options.get(CONF_PANEL_ADMIN, False)),
        )
    if current == desired:
        return
    if current is not None:
        frontend.async_remove_panel(hass, PANEL_URL_PATH)
        data["panel"] = None
    if desired is None:
        return
    title, admin_only = desired
    await panel_custom.async_register_panel(
        hass,
        frontend_url_path=PANEL_URL_PATH,
        webcomponent_name=PANEL_ELEMENT,
        module_url=f"{CARD_URL}?v={VERSION}",
        sidebar_title=title,
        sidebar_icon="mdi:lan",
        require_admin=admin_only,
        config={"title": title},
        embed_iframe=False,
    )
    data["panel"] = desired


async def async_unload_entry(hass: HomeAssistant, entry: CirrusConfigEntry) -> bool:
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        await entry.runtime_data.async_shutdown()
        await _async_update_panel(hass, unloading=entry.entry_id)
    return unloaded


async def _async_reload(hass: HomeAssistant, entry: CirrusConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/topology", vol.Optional("entry_id"): str}
)
@callback
def ws_topology(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Return the network map(s) for the Lovelace card."""
    result = []
    for entry in hass.config_entries.async_entries(DOMAIN):
        if entry.state is not ConfigEntryState.LOADED:
            continue
        if msg.get("entry_id") and entry.entry_id != msg["entry_id"]:
            continue
        coordinator: CirrusCoordinator = entry.runtime_data
        if not coordinator.data:
            continue
        result.append(
            {
                "entry_id": entry.entry_id,
                "title": entry.title,
                "updated": coordinator.last_update_success,
                "sites": list(coordinator.data.maps.values()),
                "port_names": dict(coordinator.store.port_labels.get("*", {})),
                "ipam": coordinator.data.ipam,
                # Every unacknowledged alert (so counts are right) plus the newest acknowledged ones.
                "alerts": coordinator.insights
                + [a for a in coordinator.data.alerts if not a["acknowledged"]]
                + [a for a in coordinator.data.alerts if a["acknowledged"]][:200],
                "alerts_error": coordinator.data.alerts_error,
                "firewall": coordinator.data.firewall,
                "unp_details": coordinator.unp_details(),
                "ssids": coordinator.ssid_details(),
            }
        )
    connection.send_result(
        msg["id"],
        {
            "entries": result,
            "is_admin": bool(connection.user and connection.user.is_admin),
            "version": VERSION,
            "view": next((dict(e.runtime_data.store.view) for e in hass.config_entries.async_entries(DOMAIN)
                          if e.state is ConfigEntryState.LOADED and e.runtime_data.store.view), {}),
            "types": {k: v[0] for k, v in TYPES.items()},
        },
    )


def _coordinator(hass: HomeAssistant, entry_id: str) -> CirrusCoordinator | None:
    entry = hass.config_entries.async_get_entry(entry_id)
    if not entry or entry.domain != DOMAIN or entry.state is not ConfigEntryState.LOADED:
        return None
    return entry.runtime_data


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/set_parent",
        vol.Required("entry_id"): str,
        vol.Required("mac"): str,
        vol.Optional("parent"): vol.Any(None, str),
    }
)
@callback
def ws_set_parent(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Move a device on the map: draw it as connected to another device (None = where the map works it out)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    mac = norm_mac(msg["mac"])
    if not coordinator or not mac:
        connection.send_error(msg["id"], "not_found", "Unknown entry or MAC")
        return
    coordinator.store.set_parent(mac, (msg.get("parent") or "").strip() or None)
    coordinator.rebuild()
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/set_override",
        vol.Required("entry_id"): str,
        vol.Required("mac"): str,
        vol.Optional("name"): vol.Any(None, str),
        vol.Optional("dev_type"): vol.Any(None, vol.In(list(TYPES))),
    }
)
@callback
def ws_set_override(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Rename a device or change its type from the map; stored against its MAC."""
    coordinator = _coordinator(hass, msg["entry_id"])
    mac = norm_mac(msg["mac"])
    if not coordinator or not mac:
        connection.send_error(msg["id"], "not_found", "Unknown entry or MAC")
        return
    coordinator.store.set_override(mac, (msg.get("name") or "").strip() or None, msg.get("dev_type"))
    coordinator.rebuild()
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/set_photo",
        vol.Required("entry_id"): str,
        vol.Required("key"): str,  # MAC address, or the map id of a device without one
        vol.Optional("data"): vol.Any(None, str),  # base64 PNG / JPEG / WebP; none removes the picture
    }
)
@websocket_api.async_response
async def ws_set_photo(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Your own picture of one client or device, shown on the map and in its details."""
    coordinator = _coordinator(hass, msg["entry_id"])
    key = norm_mac(msg["key"]) or msg["key"].strip()
    if not coordinator or not KEY_RE.match(key):
        connection.send_error(msg["id"], "not_found", "Unknown entry or device")
        return
    folder = Path(hass.config.path(PHOTOS_DIR))
    old = (coordinator.store.photos.get(key) or {}).get("file")
    if msg.get("data"):
        try:
            raw, ext = photo_files.decode(msg["data"])
        except PhotoError as err:
            connection.send_error(msg["id"], "invalid_photo", str(err))
            return
        name = await hass.async_add_executor_job(photo_files.write, folder, key, raw, ext)
        coordinator.store.set_photo(key, name, int(time.time()))
    else:
        await hass.async_add_executor_job(photo_files.remove, folder, old)
        coordinator.store.set_photo(key, None)
    coordinator.rebuild()
    connection.send_result(msg["id"], {"ok": True})


def _apply_positions(coordinator: CirrusCoordinator, site_id: str) -> None:
    if coordinator.data and site_id in coordinator.data.maps:
        coordinator.data.maps[site_id]["positions"] = dict(coordinator.store.positions.get(site_id, {}))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/set_position",
        vol.Required("entry_id"): str,
        vol.Required("site_id"): str,
        vol.Required("node_id"): str,
        vol.Required("dx"): vol.Coerce(float),
        vol.Required("dy"): vol.Coerce(float),
    }
)
@callback
def ws_set_position(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Save where a device was dragged to on the map (shared by every dashboard)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    clamp = lambda v: max(-20000.0, min(20000.0, v))
    coordinator.store.set_position(msg["site_id"], msg["node_id"], [clamp(msg["dx"]), clamp(msg["dy"])])
    _apply_positions(coordinator, msg["site_id"])
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/reset_positions", vol.Required("entry_id"): str, vol.Required("site_id"): str}
)
@callback
def ws_reset_positions(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    coordinator.store.reset_positions(msg["site_id"])
    _apply_positions(coordinator, msg["site_id"])
    connection.send_result(msg["id"], {"ok": True})


def _local_ip(value: str | None) -> str | None:
    """Only private / link-local addresses may be scanned or added for scanning."""
    if not value:
        return None
    try:
        addr = ipaddress.ip_address(value.strip())
    except ValueError:
        raise vol.Invalid("Not an IP address") from None
    if not (addr.is_private or addr.is_link_local) or addr.is_loopback:
        raise vol.Invalid("Only devices on your local network can be added or scanned")
    return str(addr)


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/save_device",
        vol.Required("entry_id"): str,
        vol.Optional("id"): str,
        vol.Required("name"): vol.All(str, vol.Length(min=1, max=80)),
        vol.Optional("ip"): vol.Any(None, str),
        vol.Optional("mac"): vol.Any(None, str),
        vol.Optional("dev_type", default="server"): vol.In(list(TYPES)),
        vol.Optional("switch"): vol.Any(None, str),
        vol.Optional("port"): vol.Any(None, str),
        vol.Optional("scan", default="quick"): vol.In(["none", "quick", "full"]),
        vol.Optional("notes"): vol.Any(None, str),
    }
)
@websocket_api.async_response
async def ws_save_device(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Add (or update) a device on the map, optionally scanning it straight away."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    try:
        ip = _local_ip(msg.get("ip"))
    except vol.Invalid as err:
        connection.send_error(msg["id"], "invalid_ip", str(err))
        return
    mac = norm_mac(msg.get("mac")) if msg.get("mac") else None
    if msg.get("mac") and not mac:
        connection.send_error(msg["id"], "invalid_mac", "Not a valid MAC address")
        return
    if not ip and not mac:
        connection.send_error(msg["id"], "ip_or_mac", "Enter an IP address, a MAC address, or both")
        return
    import uuid

    device = {
        "id": msg.get("id") or uuid.uuid4().hex[:8],
        "name": msg["name"].strip(),
        "ip": ip,
        "mac": mac,
        "type": msg["dev_type"],
        "switch": msg.get("switch") or None,
        "port": (msg.get("port") or "").strip() or None,
        "discover": msg["scan"] != "none" and bool(ip),
        "scan": msg["scan"] if msg["scan"] != "none" else "quick",
        "notes": (msg.get("notes") or "").strip() or None,
    }
    coordinator.store.add_manual(device)
    coordinator.rebuild()
    if device["discover"]:
        hass.async_create_background_task(coordinator.async_discover(ip, device["scan"]), f"ovcirrus scan {ip}")
    connection.send_result(msg["id"], {"device": device})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/remove_device", vol.Required("entry_id"): str, vol.Required("id"): str}
)
@callback
def ws_remove_device(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    coordinator.store.remove_manual(msg["id"])
    coordinator.rebuild()
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/save_view",
        vol.Required("entry_id"): str,
        vol.Optional("text"): vol.Any(None, vol.All(vol.Coerce(int), vol.Range(min=6, max=40))),
        vol.Optional("clients"): vol.Any(None, vol.All(vol.Coerce(float), vol.Range(min=0.1, max=3))),
        vol.Optional("devices"): vol.Any(None, vol.All(vol.Coerce(float), vol.Range(min=0.1, max=3))),
        vol.Optional("font"): vol.Any(None, vol.All(vol.Coerce(float), vol.Range(min=0.5, max=3))),
        vol.Optional("client"): vol.Any(None, vol.All(vol.Coerce(float), vol.Range(min=0.5, max=3))),
        vol.Optional("device"): vol.Any(None, vol.All(vol.Coerce(float), vol.Range(min=0.5, max=4))),
    }
)
@callback
def ws_save_view(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Save text (pt) / client / device sizes as the default for every browser (None clears)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    coordinator.store.view = {k: msg[k] for k in ("text", "clients", "devices") if msg.get(k) is not None}
    coordinator.store.schedule_save()
    connection.send_result(msg["id"], {"view": coordinator.store.view})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/label_port",
        vol.Required("entry_id"): str,
        vol.Optional("ip"): vol.Any(None, str),
        vol.Required("port"): vol.All(vol.Coerce(int), vol.Range(min=1, max=65535)),
        vol.Optional("label"): vol.Any(None, vol.All(str, vol.Length(max=60))),
        vol.Optional("all_devices", default=False): bool,
    }
)
@callback
def ws_label_port(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Name a port for one device, or (no ip / all_devices) for every device: your own port list."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    label = (msg.get("label") or "").strip() or None
    ip = msg.get("ip")
    scope_ip = None if msg["all_devices"] or not ip else ip
    coordinator.store.set_port_label(scope_ip, msg["port"], label)
    if label is None and ip:  # clearing from a device: remove it from both scopes so the scan result shows again
        coordinator.store.set_port_label(None if scope_ip else ip, msg["port"], None)
    coordinator.rebuild()
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/discover",
        vol.Required("entry_id"): str,
        vol.Required("ip"): str,
        vol.Optional("mode", default="quick"): vol.In(["quick", "full"]),
    }
)
@websocket_api.async_response
async def ws_discover(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Scan one LAN host for common services (only private / link-local addresses)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    try:
        addr = ipaddress.ip_address(msg["ip"])
    except ValueError:
        connection.send_error(msg["id"], "invalid_ip", "Not an IP address")
        return
    if not (addr.is_private or addr.is_link_local) or addr.is_loopback:
        connection.send_error(msg["id"], "not_local", "Only devices on your local network can be scanned")
        return
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    try:
        result = await coordinator.async_discover(str(addr), msg["mode"])
    except Exception as err:  # noqa: BLE001 - tell the card why instead of "Unknown error"
        _LOGGER.exception("Scan of %s failed", addr)
        connection.send_error(msg["id"], "scan_failed", f"{type(err).__name__}: {err}" if str(err) else type(err).__name__)
        return
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ovcirrus/backup", vol.Required("entry_id"): str})
@websocket_api.async_response
async def ws_backup(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Everything this entry keeps (options, map/device store, your device images), without credentials."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    entry = hass.config_entries.async_get_entry(msg["entry_id"])
    connection.send_result(msg["id"], await async_build_backup(hass, entry, coordinator.store))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/restore", vol.Required("entry_id"): str, vol.Required("backup"): dict}
)
@websocket_api.async_response
async def ws_restore(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Replace this entry's options, map/device store and images with a backup; the entry then reloads."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    entry = hass.config_entries.async_get_entry(msg["entry_id"])
    try:
        result = await async_restore_backup(hass, entry, coordinator.store, msg["backup"])
    except BackupError as err:
        connection.send_error(msg["id"], "invalid_backup", str(err))
        return
    _LOGGER.info("ovcirrus: restored backup into %s: %s", entry.title, result["summary"])
    connection.send_result(msg["id"], result)


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/ack_alerts",
        vol.Required("entry_id"): str,
        vol.Required("ids"): [str],
    }
)
@websocket_api.async_response
async def ws_ack_alerts(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Acknowledge alerts in Cirrus from the card."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    if not msg["ids"]:
        connection.send_result(msg["id"], {"acknowledged": 0})
        return
    try:
        n = await coordinator.async_acknowledge_alerts(msg["ids"])
    except CirrusForbiddenError as err:
        connection.send_error(msg["id"], "forbidden", f"The Cirrus application's user may not acknowledge alerts ({err})")
        return
    except CirrusError as err:
        connection.send_error(msg["id"], "cirrus_error", str(err))
        return
    connection.send_result(msg["id"], {"acknowledged": n})


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ovcirrus/register_options", vol.Required("entry_id"): str})
@callback
def ws_register_options(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Networks (with free addresses) and UNPs for the device registration form."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    connection.send_result(msg["id"], coordinator.registration_options())


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/register_ping", vol.Required("entry_id"): str, vol.Required("network_id"): str}
)
@websocket_api.async_response
async def ws_register_ping(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Ping sweep of the addresses the registration form offers as free in one network (sends pings only)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    try:
        connection.send_result(msg["id"], await coordinator.async_ping_sweep(msg["network_id"]))
    except (RuntimeError, ValueError) as err:
        connection.send_error(msg["id"], "ping_failed", str(err))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/register_preview",
        vol.Required("entry_id"): str,
        vol.Optional("name", default=""): str,
        vol.Optional("mac", default=""): str,
        vol.Optional("network_id"): vol.Any(None, str),
        vol.Optional("ip"): vol.Any(None, str),
        vol.Optional("unp"): vol.Any(None, str),
    }
)
@websocket_api.async_response
async def ws_register_preview(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Preview of registering a device (UniFi reservation + Cirrus UNP). Changes nothing."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    req = {k: msg.get(k) for k in ("name", "mac", "network_id", "ip", "unp")}
    connection.send_result(msg["id"], await coordinator.async_registration_preview(req))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/register_apply",
        vol.Required("entry_id"): str,
        vol.Required("name"): str,
        vol.Required("mac"): str,
        vol.Required("network_id"): str,
        vol.Optional("ip", default=""): vol.Any(None, str),
        vol.Optional("unp"): vol.Any(None, str),
        vol.Required("confirm"): str,
    }
)
@websocket_api.async_response
async def ws_register_apply(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Register a device (a write to UniFi and Cirrus). `confirm` must repeat the device's MAC."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    if norm_mac(msg["confirm"]) is None or norm_mac(msg["confirm"]) != norm_mac(msg["mac"]):
        connection.send_error(msg["id"], "not_confirmed", "The confirmation doesn't match the device's MAC")
        return
    req = {k: msg.get(k) for k in ("name", "mac", "network_id", "ip", "unp")}
    connection.send_result(msg["id"], await coordinator.async_registration_apply(req))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/unp_assign",
        vol.Required("entry_id"): str,
        vol.Required("name"): str,
        vol.Required("target"): str,
        vol.Required("vlan"): int,
        vol.Optional("apply", default=False): bool,
        vol.Optional("confirm", default=""): str,
    }
)
@websocket_api.async_response
async def ws_unp_assign(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Assign an existing UNP to a switch. Preview unless apply=True, which needs `confirm` to repeat the UNP name."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    if msg["apply"] and msg["confirm"] != msg["name"]:
        connection.send_error(msg["id"], "not_confirmed", "The confirmation doesn't match the UNP name")
        return
    try:
        connection.send_result(msg["id"], await coordinator.async_unp_assign(msg["name"], msg["target"], msg["vlan"], msg["apply"]))
    except CirrusError as err:
        connection.send_error(msg["id"], "cirrus_error", str(err))


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ovcirrus/aaa_inspect", vol.Required("entry_id"): str})
@websocket_api.async_response
async def ws_aaa_inspect(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """AAA profiles (and the switches they're assigned to) and AAA servers, as Cirrus stores them (a read)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    connection.send_result(msg["id"], await coordinator.client.get_aaa(coordinator.org_id))


@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/rates",
        vol.Required("entry_id"): str,
        vol.Optional("range", default="2h"): vol.In(list(RANGES)),
    }
)
@callback
def ws_rates(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Traffic history of the UniFi gateway ports (bytes/s) for the bandwidth graphs."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    connection.send_result(msg["id"], {
            **coordinator.rates.series(msg["range"]),
            "step": coordinator.rate_interval,
            "fine": coordinator.rates.fine_seconds,
            "long": coordinator.rates.long_seconds,
            "ranges": coordinator.rates.ranges(),
            "enabled": bool(coordinator.unifi),
        })


@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/alert_details", vol.Required("entry_id"): str, vol.Required("alert_id"): str}
)
@websocket_api.async_response
async def ws_alert_details(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """More about one Cirrus alert, for the card's details panel (read-only)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    try:
        connection.send_result(msg["id"], await coordinator.async_alert_details(msg["alert_id"]))
    except ValueError as err:
        connection.send_error(msg["id"], "not_found", str(err))


@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/client_history",
        vol.Required("entry_id"): str,
        vol.Required("mac"): str,
        vol.Required("hours"): vol.All(int, vol.Range(min=1, max=168)),
    }
)
@websocket_api.async_response
async def ws_client_history(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """A wireless client's signal, link speed and traffic history (read-only)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    try:
        connection.send_result(msg["id"], await coordinator.async_client_history(msg["mac"], msg["hours"]))
    except ValueError as err:
        connection.send_error(msg["id"], "not_found", str(err))


@websocket_api.websocket_command(
    {
        vol.Required("type"): "ovcirrus/link_history",
        vol.Required("entry_id"): str,
        vol.Required("key"): str,
        vol.Required("range"): vol.In(["1h", "24h", "7d", "30d"]),
    }
)
@websocket_api.async_response
async def ws_link_history(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """One link's recorded traffic (and Wi-Fi signal / link speed) for the card's graphs (read-only)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    connection.send_result(msg["id"], await coordinator.async_link_history(msg["key"], msg["range"]))


@websocket_api.websocket_command({vol.Required("type"): "ovcirrus/link_usage", vol.Required("entry_id"): str})
@websocket_api.async_response
async def ws_link_usage(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Bytes moved per link over 24h / 7d / 30d, for the Connections tab (read-only)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    connection.send_result(msg["id"], await coordinator.async_link_usage())


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ovcirrus/unp_design_options", vol.Required("entry_id"): str})
@websocket_api.async_response
async def ws_unp_design_options(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Services, templates, networks and targets for the UNP designer (preview only)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    connection.send_result(msg["id"], await coordinator.async_designer_options())


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/unp_design_preview", vol.Required("entry_id"): str, vol.Required("design"): dict}
)
@websocket_api.async_response
async def ws_unp_design_preview(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """What creating this UNP would send to Cirrus. Sends nothing."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    connection.send_result(msg["id"], await coordinator.async_designer_preview(msg["design"]))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/service_search", vol.Required("entry_id"): str, vol.Required("query"): str}
)
@websocket_api.async_response
async def ws_service_search(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Services by name or port: the built-in list, then the IANA registry."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    connection.send_result(msg["id"], await coordinator.async_service_search(msg["query"]))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/unp_design_apply", vol.Required("entry_id"): str, vol.Required("design"): dict,
     vol.Required("confirm"): str}
)
@websocket_api.async_response
async def ws_unp_design_apply(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Create the designed UNP in Cirrus (a write). `confirm` must repeat the UNP's name."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    if msg["confirm"] != str(msg["design"].get("name") or ""):
        connection.send_error(msg["id"], "not_confirmed", "The confirmation doesn't match the UNP name")
        return
    connection.send_result(msg["id"], await coordinator.async_designer_apply(msg["design"]))


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ovcirrus/unp_design_load", vol.Required("entry_id"): str, vol.Required("name"): str})
@websocket_api.async_response
async def ws_unp_design_load(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """A UNP the designer made, with its stored design, for adding rules to it (a read)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    connection.send_result(msg["id"], await coordinator.async_designer_load(msg["name"]))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/unp_design_append", vol.Required("entry_id"): str, vol.Required("name"): str,
     vol.Required("rules"): [dict], vol.Optional("service_groups"): [dict], vol.Optional("confirm"): str}
)
@websocket_api.async_response
async def ws_unp_design_append(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Preview adding rules to a UNP the designer made; with `confirm` repeating its name, add them (a write)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    if "confirm" in msg and msg["confirm"] != msg["name"]:
        connection.send_error(msg["id"], "not_confirmed", "The confirmation doesn't match the UNP name")
        return
    try:
        connection.send_result(msg["id"], await coordinator.async_designer_append(
            msg["name"], msg["rules"], apply="confirm" in msg, service_groups=msg.get("service_groups")))
    except Exception as err:  # noqa: BLE001 - report the Cirrus error to the caller
        connection.send_error(msg["id"], "cirrus_error", str(err))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/unp_design_rebuild", vol.Required("entry_id"): str, vol.Required("name"): str,
     vol.Optional("rules"): [dict], vol.Optional("default_deny"): bool, vol.Optional("service_groups"): [dict],
     vol.Optional("confirm"): str}
)
@websocket_api.async_response
async def ws_unp_design_rebuild(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Preview rebuilding a designed UNP's policy list (from its design or edited rules); with `confirm`
    repeating its name, do it (a write). The UNP itself is not changed."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    if "confirm" in msg and msg["confirm"] != msg["name"]:
        connection.send_error(msg["id"], "not_confirmed", "The confirmation doesn't match the UNP name")
        return
    try:
        connection.send_result(msg["id"], await coordinator.async_designer_rebuild(
            msg["name"], msg.get("rules"), msg.get("default_deny"), apply="confirm" in msg,
            service_groups=msg.get("service_groups")))
    except Exception as err:  # noqa: BLE001 - report the Cirrus error to the caller
        connection.send_error(msg["id"], "cirrus_error", str(err))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/unp_design_adopt", vol.Required("entry_id"): str, vol.Required("name"): str,
     vol.Optional("confirm"): str}
)
@websocket_api.async_response
async def ws_unp_design_adopt(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Preview pulling simple Cirrus edits back into a designed UNP's stored design; with `confirm` repeating its
    name, save the updated design. Sends nothing to Cirrus."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    if "confirm" in msg and msg["confirm"] != msg["name"]:
        connection.send_error(msg["id"], "not_confirmed", "The confirmation doesn't match the UNP name")
        return
    try:
        connection.send_result(msg["id"], await coordinator.async_designer_adopt(msg["name"], apply="confirm" in msg))
    except Exception as err:  # noqa: BLE001 - report the Cirrus error to the caller
        connection.send_error(msg["id"], "cirrus_error", str(err))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/unp_design_remove",vol.Required("entry_id"): str, vol.Required("name"): str,
     vol.Required("policies"): [str], vol.Optional("confirm"): str}
)
@websocket_api.async_response
async def ws_unp_design_remove(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Preview taking switch rules out of a UNP the designer made; with `confirm` repeating its name, do it (a write)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    if "confirm" in msg and msg["confirm"] != msg["name"]:
        connection.send_error(msg["id"], "not_confirmed", "The confirmation doesn't match the UNP name")
        return
    try:
        connection.send_result(msg["id"], await coordinator.async_designer_remove_rules(msg["name"], msg["policies"], apply="confirm" in msg))
    except Exception as err:  # noqa: BLE001 - report the Cirrus error to the caller
        connection.send_error(msg["id"], "cirrus_error", str(err))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/unp_policy_inspect",vol.Required("entry_id"): str, vol.Required("names"): [str], vol.Optional("catalog"): bool}
)
@websocket_api.async_response
async def ws_unp_policy_inspect(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Switch rules exactly as Cirrus stores them, by name, plus the service ports they name (a read)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    want = set(msg["names"])
    rows = await coordinator.client.get_unified_policies(coordinator.org_id)
    found = [r for r in rows if ((r.get("policy") or r).get("name")) in want]
    port_names = {((r.get("policy") or r).get("condition") or {}).get("l4Services", {}).get("dstPortName") for r in found}
    try:
        ports = [p for p in await coordinator.client.get_service_ports(coordinator.org_id) if p.get("name") in port_names]
    except Exception as err:  # noqa: BLE001 - the rules are the point; ports are extra
        ports = [{"error": str(err)}]
    out = {"policies": found, "missing": sorted(want - {(r.get("policy") or r).get("name") for r in found}), "service_ports": ports}
    if msg.get("catalog"):
        # The service building blocks as Cirrus stores them: service groups, policy services, and the service ports
        # that aren't Cirrus built-ins, plus every switch rule that matches on a service group.
        for key, call in (("service_groups", coordinator.client.get_service_groups), ("policy_services", coordinator.client.get_policy_services)):
            try:
                out[key] = await call(coordinator.org_id)
            except Exception as err:  # noqa: BLE001 - report it in place
                out[key] = [{"error": str(err)}]
        try:
            out["custom_service_ports"] = [p for p in await coordinator.client.get_service_ports(coordinator.org_id)
                                           if not p.get("isDefault") and not p.get("default") and not p.get("predefined")]
        except Exception as err:  # noqa: BLE001
            out["custom_service_ports"] = [{"error": str(err)}]
        out["group_rules"] = [r for r in rows if (((r.get("policy") or r).get("condition") or {}).get("l4Services") or {}).get("serviceGroup")
                              or (((r.get("policy") or r).get("condition") or {}).get("l4Services") or {}).get("service")]
    connection.send_result(msg["id"], out)


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/service_probe", vol.Required("entry_id"): str,
     vol.Required("method"): vol.In(["POST", "PUT", "DELETE"]), vol.Required("kind"): vol.In(["service-groups", "policy-services"]),
     vol.Required("body"): dict}
)
@websocket_api.async_response
async def ws_service_probe(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """One change to Cirrus service groups or policy services, sent as given, then both read back. Used to learn
    the write shapes before the designer builds them; scoped to these two endpoints only."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    org = coordinator.org_id
    out: dict = {"sent": {"method": msg["method"], "kind": msg["kind"], "body": msg["body"]}}
    try:
        out["result"] = await coordinator.client.send(
            msg["method"], f"/ov/v1/organizations/{org}/network-configuration/{msg['kind']}", msg["body"])
        out["ok"] = True
    except Exception as err:  # noqa: BLE001 - the error text is the finding
        out["ok"], out["error"] = False, str(err)
    for key, call in (("service_groups", coordinator.client.get_service_groups),
                      ("policy_services", coordinator.client.get_policy_services)):
        try:
            out[key] = await call(org)
        except Exception as err:  # noqa: BLE001 - report it in place
            out[key] = [{"error": str(err)}]
    connection.send_result(msg["id"], out)


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/cirrus_get", vol.Required("entry_id"): str, vol.Required("path"): str,
     vol.Optional("params"): dict}
)
@websocket_api.async_response
async def ws_cirrus_get(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Any Cirrus API read, GET only, as the integration's account sees it. `{org}` in the path becomes the
    organisation id. For diagnosing things the integration doesn't read yet; it can't change anything."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    path = msg["path"].replace("{org}", coordinator.org_id).replace("{orgId}", coordinator.org_id)
    if not path.startswith(("/ov/v1/", "/organizations/")) or ".." in path:
        connection.send_error(msg["id"], "invalid_path", "Path must start with /ov/v1/ or /organizations/ (the web app routes)")
        return
    try:
        result = await coordinator.client._get(path, msg.get("params"))  # noqa: SLF001 - the client's own GET
        connection.send_result(msg["id"], {"ok": True, "path": path, "result": result})
    except Exception as err:  # noqa: BLE001 - the error text is the answer
        connection.send_result(msg["id"], {"ok": False, "path": path, "error": str(err)})


@websocket_api.require_admin
@websocket_api.websocket_command({vol.Required("type"): "ovcirrus/policy_audit", vol.Required("entry_id"): str})
@websocket_api.async_response
async def ws_policy_audit(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Every Cirrus switch rule, rule list and policy building block, and which ones nothing uses (a read)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    from . import designer  # noqa: PLC0415

    c, org = coordinator.client, coordinator.org_id

    async def opt(call):
        try:
            return await call(org)
        except Exception as err:  # noqa: BLE001 - one missing piece shouldn't sink the audit
            _LOGGER.debug("Policy audit: %s failed: %s", getattr(call, "__name__", call), err)
            return None

    try:
        pols, lists, arps = await asyncio.gather(c.get_unified_policies(org), c.get_policy_lists(org), c.get_access_role_profiles(org))
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "cirrus_error", str(err))
        return
    ipg, sgs, pss, ports, cats = await asyncio.gather(opt(c.get_ip_groups), opt(c.get_service_groups),
                                                      opt(c.get_policy_services), opt(c.get_service_ports),
                                                      opt(c.get_iot_categories))
    connection.send_result(msg["id"], designer.policy_audit(pols, lists, arps, ipg, sgs, pss, ports, cats))


@websocket_api.websocket_command({vol.Required("type"): "ovcirrus/ssid_inventory", vol.Required("entry_id"): str})
@websocket_api.async_response
async def ws_ssid_inventory(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Which SSIDs each AP broadcasts, from Cirrus's SSID config and assignments, with client counts (a read)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    try:
        connection.send_result(msg["id"], await coordinator.async_ssid_inventory())
    except Exception as err:  # noqa: BLE001 - report the Cirrus error to the caller
        connection.send_error(msg["id"], "cirrus_error", str(err))


@websocket_api.require_admin
@websocket_api.websocket_command(
    {vol.Required("type"): "ovcirrus/unp_design_delete", vol.Required("entry_id"): str, vol.Required("name"): str,
     vol.Optional("design"): dict}
)
@websocket_api.async_response
async def ws_unp_design_delete(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Delete a UNP this designer created (with its policy list and policies) from Cirrus (a write)."""
    coordinator = _coordinator(hass, msg["entry_id"])
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Unknown entry")
        return
    connection.send_result(msg["id"], await coordinator.async_designer_delete(msg["name"], msg.get("design")))
