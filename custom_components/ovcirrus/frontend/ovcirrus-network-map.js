/*
 * OmniVista Cirrus network map card for Home Assistant.
 * type: custom:ovcirrus-network-map
 * Options: entry_id, site (id or name), refresh (s, default 30), expand_clients (bool),
 *          max_columns (default 3), height (px, default 640), title,
 *          text_size (pt size of device names on the map, default 12pt; other map labels scale with it;
 *                     viewers can change it in the View menu; the old font_scale multiplier still works),
 *          layout_editing ("admin" default, true, or false: who may drag devices and save the layout),
 *          snap_to_grid (default true), grid_size (px, default 20),
 *          height: "fill" makes the map fill its container (used by the sidebar panel),
 *          device_size (size of gateways/switches/APs/wired devices, default 1),
 *          client_size (size of wireless and wired clients, default 1); viewers can change both.
 *          layout ("tree" default, or "columns": left to right with one coloured line per VLAN on each link;
 *                  viewers can switch in the View menu).
 *          1x is 3.75 times the original ring size; the old device_scale / client_scale still work.
 */
const CARD_VERSION = "0.3.90"; // kept in step with manifest.json by scripts/release.sh
const CHIP_W = 210; // minimum device box width
const MAX_CHIP_W = 380; // boxes grow to fit their text up to this (times the text size), then ellipsis
const BASE = { CHIP_H: 54, LABEL_H: 24, LABEL_ROW: 19 };
let CHIP_H = BASE.CHIP_H;
const GAP_X = 22;
const ROW_GAP = 12;
const PAD = 14;
let LABEL_H = BASE.LABEL_H; // title row inside the box: PAD above the title, then title + gap before the contents
const V_GAP = 64;
const TRUNK = 28;
let LABEL_ROW = BASE.LABEL_ROW; // height of one link label row inside a group box
let FS = 1; // text size multiplier for the map (text size in px / NAME_PX)
// The map text size is set as the pt size of device names; every other map label keeps its proportion.
const NAME_PX = 13; // .name font-size in the CSS below, i.e. the size at FS = 1
const PT_PX = 4 / 3; // 1pt = 1.333px
const TEXT_DEFAULT = 11, TEXT_MIN = 8, TEXT_MAX = 30, TEXT_KEY = "ovcirrus-text-pt";
const textFs = (pt) => ((pt || TEXT_DEFAULT) * PT_PX) / NAME_PX;
const FS_KEY = "ovcirrus-font-scale"; // legacy multiplier, read once and converted
const clampText = (v) => Math.round(Math.min(TEXT_MAX, Math.max(TEXT_MIN, Number(v) || TEXT_DEFAULT)));
// Old saved multipliers were relative to the default size, so 1.0 maps onto the new default.
const legacyText = (m) => (Number(m) ? clampText(Number(m) * TEXT_DEFAULT) : null);
const configText = (cfg) => (Number(cfg?.text_size) ? clampText(cfg.text_size) : legacyText(cfg?.font_scale) || TEXT_DEFAULT);
const viewText = (view) => (Number(view?.text) ? clampText(view.text) : legacyText(view?.font));
function applyFontScale(fs) {
  FS = fs;
  const up = Math.max(1, fs);
  CHIP_H = Math.round(BASE.CHIP_H * (0.55 + 0.45 * up));
  LABEL_H = Math.round(BASE.LABEL_H * up);
  LABEL_ROW = Math.round(BASE.LABEL_ROW * Math.max(0.85, fs));
}
const ZOOM_KEY = "ovcirrus-zoom";
const TAB_KEY = "ovcirrus-tab";
const IP_COLS = `<colgroup><col style="width:130px"><col style="width:110px"><col style="width:22%"><col style="width:160px"><col style="width:13%"><col></colgroup>`;
const BUNDLE_STEP = 16; // spacing between parallel link lines
const BAND_GAP = 2 * 22 + 1; // space between frequency-band sections in a client box (gap, dotted line, gap)
const bandLabel = (b) => (b ? String(b).replace(/\s*ghz$/i, " GHz").replace(/^(\d)ghz/i, "$1 GHz") : "Other");
const bandOrder = (b) => {
  const n = parseFloat(b);
  return isNaN(n) ? 99 : n;
};

// Devices and clients are drawn at SIZE_BASE times the 42px ring, times the viewer's size (1x default);
// the Internet node stays at 42px. Older settings were raw multipliers of 42px, so they are divided by SIZE_BASE.
const SIZE_BASE = 3.75;
// Fit never shrinks the map below this: wide rows of devices wrap instead, so text stays readable.
const MIN_FIT = 0.85;

const rowWidth = (items, w) => items.reduce((a, x) => a + w(x), 0) + GAP_X * Math.max(0, items.length - 1);

// Greedy: as many per row as fit in max (always at least one).
function packRows(items, w, max) {
  const rows = [];
  for (const it of items) {
    const last = rows[rows.length - 1];
    if (last && rowWidth([...last, it], w) <= max) last.push(it);
    else rows.push([it]);
  }
  return rows.length ? rows : [[]];
}

// The fewest rows that fit in max, with the devices spread evenly over them (4 -> 2+2, not 3+1).
function balancedRows(items, w, max) {
  if (!items.length || !max || rowWidth(items, w) <= max) return [items];
  for (let k = 2; k <= items.length; k++) {
    const per = Math.ceil(items.length / k);
    const rows = [];
    for (let i = 0; i < items.length; i += per) rows.push(items.slice(i, i + per));
    if (rows.every((r) => rowWidth(r, w) <= max)) return rows;
  }
  return items.map((x) => [x]);
}

const placedSince = (out, start) => [...out.nodes.slice(start[0]), ...out.groups.slice(start[1])];

// Lowest point of everything placed since start ([nodes, groups] counts), so a next row clears it.
function bottomOf(out, start) {
  let b = -Infinity;
  for (let i = start[0]; i < out.nodes.length; i++) b = Math.max(b, out.nodes[i]._y + (out.nodes[i]._ch || CHIP_H));
  for (let i = start[1]; i < out.groups.length; i++) {
    const g = out.groups[i];
    if (g._y != null && g._h != null) b = Math.max(b, g._y + g._h);
  }
  return b === -Infinity ? 0 : b;
}
const BIG_KINDS = new Set(["gateway", "switch", "ap", "bridge", "endpoint", "manual"]);
let DEVICE_SCALE = SIZE_BASE;
const DS_MIN = 0.25, DS_MAX = 2, DS_STEP = 0.125, DS_KEY = "ovcirrus-device-size", DS_OLD_KEY = "ovcirrus-device-scale";
const CLIENT_KINDS = new Set(["wireless", "wired"]);
const UNP_KINDS = new Set(["wireless", "wired", "manual", "endpoint"]); // nodes UPAM can put in a UNP
let CLIENT_SCALE = SIZE_BASE;
const CS_MIN = 0.25, CS_MAX = 2, CS_STEP = 0.125, CS_KEY = "ovcirrus-client-size", CS_OLD_KEY = "ovcirrus-client-scale";
const clampSize = (v, lo, hi) => (Number(v) ? Math.min(hi, Math.max(lo, Math.round(Number(v) * 8) / 8)) : null);
// size in the new units from a new value, else from an old raw multiplier
// Sizes are stored as multipliers of the original size; the View menu shows them relative to these defaults
// (so the default reads 1x and steps are a quarter of it).
const DS_DEFAULT = 0.5, CS_DEFAULT = 0.5;
const relSize = (v, def) => `${+((v || def) / def).toFixed(2)}×`;
const sizeFrom = (v, old, lo, hi) => clampSize(v, lo, hi) || (Number(old) ? clampSize(Number(old) / SIZE_BASE, lo, hi) : null);
const ringSize = (n) =>
  BIG_KINDS.has(n.kind) ? Math.round(42 * DEVICE_SCALE) : CLIENT_KINDS.has(n.kind) ? Math.round(42 * CLIENT_SCALE) : 42;
const chipH = (n) =>
  BIG_KINDS.has(n.kind) ? Math.max(CHIP_H, ringSize(n) + 14) : CLIENT_KINDS.has(n.kind) ? Math.max(CHIP_H, ringSize(n) + 12) : CHIP_H;

// Devices that can be dragged: infrastructure, wired and manual devices. Wireless clients follow their AP.
const SNAP_KEY = "ovcirrus-snap-to-grid";
const DRAGGABLE = new Set(["gateway", "switch", "ap", "bridge", "endpoint", "manual", "wired"]);

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);


// ---------- device graphics (drawn from model number + live port state) ----------
const portState = (g, n) => {
  const p = g.ports?.[String(n)];
  if (!p) return { cls: g.known ? "down" : "unknown", p: null };
  if (!p.admin) return { cls: "off", p };
  return { cls: p.up ? "up" : "down", p };
};

function switchSvg(g) {
  // Drawn at about 1 unit = 1px in the wide switch panel, so the port numbers read at their CSS size (10px).
  // Odd ports sit on the top row with their number above, even ports below with the number underneath.
  const PW = 19, PH = 14, GX = 3, BLOCK = 6, LEFT = 10, BG = 10;
  const cols = Math.ceil(g.copper / 2);
  const blockGap = (c) => Math.floor(c / BLOCK) * BG;
  const copperW = cols ? cols * (PW + GX) - GX + blockGap(cols - 1) : 0;
  const sfpCols = Math.ceil(g.sfp / 2);
  const stackCols = Math.ceil(g.stack / 2);
  const SW = 21, QW = 26;
  const sfpX = LEFT + copperW + (copperW ? 14 : 0);
  const stackX = sfpX + (sfpCols ? sfpCols * (SW + 3) - 3 + 12 : 0);
  const W = Math.max(stackX + (stackCols ? stackCols * (QW + 3) - 3 : 0) + LEFT, 180);
  const rowY = [48, 70];
  const H = 106;
  const parts = [];
  const port = (n, x, row, w, kind) => {
    const { cls, p } = portState(g, n);
    const y = rowY[row];
    const ledY = row === 0 ? y - 6 : y + PH + 3;
    const numY = row === 0 ? y - 10 : y + PH + 17;
    const vl = p ? [p.u?.length ? `untagged ${p.u.join(", ")}` : "", p.t?.length ? `tagged ${p.t.join(", ")}` : ""].filter(Boolean).join(" · ") : "";
    const tip = `1/1/${n} · ${p ? (p.admin ? (p.up ? "up" : "down") : "disabled") : "no data"}${p?.label ? " · " + p.label : ""}${vl ? " · VLAN " + vl : ""}`;
    const inVlan = p && VLAN_SELECTED !== null && carries({ untagged: p.u, tagged: p.t }, VLAN_SELECTED);
    const stat = g.stats?.[String(n)];
    parts.push(`<g class="port ${p?.label ? "linked" : ""} ${inVlan ? "invlan" : ""} ${stat ? "hasstats" : ""} ${String(g._sel) === String(n) ? "psel" : ""}" ${stat ? `data-swport="${n}"` : ""} ${inVlan ? `style="--c:${vlanColor(VLAN_SELECTED)}"` : ""}><title>${esc(tip)}</title>
      <text class="sw-pn ${cls}" x="${x + w / 2}" y="${numY}">${n}</text>
      <rect class="jack ${kind}" x="${x}" y="${y}" width="${w}" height="${PH}" rx="1.5"/>
      <rect class="led ${cls}" x="${x + w / 2 - 4}" y="${ledY}" width="8" height="3" rx="1.2"/></g>`);
  };
  for (let n = 1; n <= g.copper; n++) {
    const c = Math.floor((n - 1) / 2);
    port(n, LEFT + c * (PW + GX) + blockGap(c), (n - 1) % 2, PW, "rj45");
  }
  for (let k = 0; k < g.sfp; k++) port(g.copper + 1 + k, sfpX + Math.floor(k / 2) * (SW + 3), k % 2, SW, "sfp");
  for (let k = 0; k < g.stack; k++) port(g.copper + g.sfp + 1 + k, stackX + Math.floor(k / 2) * (QW + 3), k % 2, QW, "qsfp");
  const model = esc((g.model || "").replace(/^OS/, "OS "));
  return `<svg class="dev switch" viewBox="0 0 ${W} ${H}" style="max-width:${W}px" role="img" aria-label="${esc(g.model || "Switch")} front panel">
    <rect class="sw-body" x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="5"/>
    <circle class="led-dot" cx="${LEFT + 4}" cy="14" r="3"/>
    <text class="sw-title" x="${LEFT + 13}" y="18">${model}${g.poe ? `<tspan class="sw-poe2" dx="8">PoE+</tspan>` : ""}</text>
    ${parts.join("")}</svg>`;
}

function switchMini(g) {
  // 2 x 12 LED grid; each dot summarises a run of ports.
  const per = Math.max(1, Math.ceil(Math.max(g.copper, 2) / 24));
  const dots = [];
  for (let c = 0; c < 12; c++) {
    for (let r = 0; r < 2; r++) {
      let up = false;
      for (let i = 0; i < per; i++) {
        const n = (c * 2 + r) * per + i + 1;
        if (n <= g.copper && g.ports?.[String(n)]?.up) up = true;
      }
      dots.push(`<rect class="led ${up ? "up" : g.known ? "down" : "unknown"}" x="${4 + c * 2.6}" y="${7 + r * 3.4}" width="1.8" height="2.2" rx=".5"/>`);
    }
  }
  return `<svg class="mini" viewBox="0 0 40 20"><rect class="sw-body" x=".5" y="3.5" width="39" height="13" rx="2"/>${dots.join("")}</svg>`;
}

function apSvg(g, status, mini) {
  const led = `led-status ${esc(status)}`;
  let body;
  if (g.form === "outdoor") {
    body = `<rect class="ap-ant" x="34" y="4" width="6" height="22" rx="3"/><rect class="ap-ant" x="60" y="4" width="6" height="22" rx="3"/>
      <rect class="ap-shell" x="24" y="20" width="52" height="70" rx="8"/>
      ${mini ? "" : [36, 44, 52, 60, 68].map((y) => `<line class="ap-fin" x1="32" x2="68" y1="${y}" y2="${y}"/>`).join("")}
      <circle class="${led}" cx="50" cy="80" r="${mini ? 6 : 3.5}"/>`;
  } else if (g.form === "wallplate") {
    body = `<rect class="ap-shell" x="22" y="10" width="56" height="80" rx="7"/>
      <circle class="${led}" cx="50" cy="26" r="${mini ? 6 : 3.5}"/>
      ${mini ? "" : [34, 46, 58].map((x) => `<rect class="jack rj45" x="${x}" y="72" width="9" height="8" rx="1"/>`).join("")}`;
  } else {
    body = `<circle class="ap-shell" cx="50" cy="50" r="44"/>
      <circle class="ap-ring" cx="50" cy="50" r="${mini ? 26 : 31}"/>
      <circle class="${led}" cx="50" cy="${mini ? 50 : 28}" r="${mini ? 8 : 3.5}"/>`;
  }
  const label = mini ? "" : `<text class="ap-model" x="50" y="${g.form === "ceiling" ? 58 : 98}">${esc(g.model || "")}</text>`;
  return `<svg class="${mini ? "mini" : "dev ap"}" viewBox="0 0 100 ${mini ? 100 : 104}" role="img" aria-label="${esc(g.model || "Access point")}">${body}${label}</svg>`;
}

// ---------- live traffic (UniFi gateway ports): bytes/s in, bits/s out ----------
let RATE_UNIT = "bits"; // "bits" (b/s, kb/s, Mb/s) or "bytes" (B/s, kB/s, MB/s), set in the View menu
const RATE_UNIT_KEY = "ovcirrus-rate-unit";
function fmtRate(bytes) {
  const b = num(bytes);
  if (b === null) return "";
  if (RATE_UNIT === "bytes") {
    if (b < 1000) return `${Math.round(b)} B/s`;
    if (b < 1e6) return `${Math.round(b / 1000)} kB/s`;
    if (b < 1e9) return `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB/s`;
    return `${(b / 1e9).toFixed(2)} GB/s`;
  }
  const bits = b * 8;
  if (bits < 1000) return `${Math.round(bits)} b/s`;
  if (bits < 1e6) return `${Math.round(bits / 1000)} kb/s`;
  if (bits < 1e9) return `${(bits / 1e6).toFixed(bits < 1e7 ? 1 : 0)} Mb/s`;
  return `${(bits / 1e9).toFixed(2)} Gb/s`;
}
// ---------- wireless link stats (a client's Cirrus session, passed as node.stats) ----------
// Cirrus's own RSSI bands (its client RSSI chart): too strong above -25 dBm, excellent to -67, weak to -81.
function wifiQuality(rssi) {
  const r = num(rssi);
  if (r === null) return null;
  if (r > -25) return { label: "Too strong", cls: "warn" };
  if (r >= -67) return { label: "Excellent", cls: "good" };
  if (r >= -81) return { label: "Weak", cls: "warn" };
  return { label: "Very weak", cls: "bad" };
}
// PHY rates come as whole numbers in kb/s (Cirrus shows 720.6 Mb/s for 720600); small values are taken as Mb/s.
const phyMbps = (v) => {
  const x = num(v);
  return x === null ? null : x >= 10000 ? x / 1000 : x;
};
const fmtMbps = (m) => (m === null ? "–" : m >= 1000 ? `${Number((m / 1000).toFixed(2))} Gb/s` : `${m >= 100 ? Math.round(m) : m.toFixed(1)} Mb/s`);
function fmtBytes(b) {
  const x = num(b);
  if (x === null) return "–";
  if (x < 1e3) return `${x} B`;
  if (x < 1e6) return `${(x / 1e3).toFixed(0)} kB`;
  if (x < 1e9) return `${(x / 1e6).toFixed(x < 1e7 ? 1 : 0)} MB`;
  return `${(x / 1e9).toFixed(2)} GB`;
}
function fmtDuration(s) {
  const x = num(s);
  if (x === null) return "–";
  const d = Math.floor(x / 86400), h = Math.floor((x % 86400) / 3600), m = Math.floor((x % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} m` : `${m} m`;
}
// Everything the hover card, the details panel and the Connections tab show for one wireless client.
// Directions are the client's: down = to the client (Cirrus txBytes / txRate), up = from it (rxBytes / rxRate).
// Current traffic is rate_down/rate_up (bytes/s), worked out by the integration from the session byte counters.
function wifiInfo(n) {
  const s = n?.stats;
  if (!s) return null;
  const q = wifiQuality(s.rssi);
  const rx = phyMbps(s.rxRate), tx = phyMbps(s.txRate), max = phyMbps(s.rxWifiRate);
  const bps = (v) => (num(v) === null ? "–" : fmtRate(num(v)));
  const gen = { be: "Wi-Fi 7", ax: "Wi-Fi 6", ac: "Wi-Fi 5", n: "Wi-Fi 4" }[(String(s.wifiMode || "").match(/802\.11(be|ax|ac|n)\b/) || [])[1]];
  const mode = gen || String(s.wifiMode || "").trim();
  const sub = [s.ap, mode, s.band && `${s.band}${s.channel ? ` ch ${s.channel}` : ""}`, s.ssid, num(s.vlanId) && `VLAN ${s.vlanId}`]
    .filter(Boolean)
    .join(" · ");
  const rows = [
    ["Signal", `${num(s.rssi) ?? "–"} dBm${num(s.signal) !== null ? ` · SNR ${s.signal} dB` : ""}`],
    ["Link speed", `↓ ${fmtMbps(tx)}  ↑ ${fmtMbps(rx)}${max ? ` (max ${fmtMbps(max)})` : ""}`],
    ["Traffic now", `↓ ${bps(s.rate_down)}  ↑ ${bps(s.rate_up)}`],
    ["This session", `↓ ${fmtBytes(s.txBytes)}  ↑ ${fmtBytes(s.rxBytes)}`],
    ["Connected", `${fmtDuration(s.sessionDuration)}${num(s.rxError) ? ` · ${s.rxError} errors` : ""}`],
  ];
  const per = (v) => num(v);
  return {
    kind: "wireless", q, sub, rows, s, via: s.ap || "AP", viaSub: [s.band, s.ssid].filter(Boolean).join(" · "),
    rssi: num(s.rssi), snr: num(s.signal), down: tx, up: rx, nowDown: per(s.rate_down), nowUp: per(s.rate_up),
    totDown: num(s.txBytes), totUp: num(s.rxBytes), total: (num(s.txBytes) || 0) + (num(s.rxBytes) || 0),
    secs: num(s.sessionDuration), errors: num(s.rxError),
  };
}
// The same for a cable: the switch's counters for the port it is plugged into (node.port_stats for a wired
// client, link.links[].stats for a device). Directions are the device's: down = out of the switch port (tx).
function wiredInfo(n) {
  const st = n?.port_stats || (n?.link?.links || []).map((m) => m.stats).find(Boolean);
  if (!st) return null;
  const sp = num(st.ifSpeed);
  const mbps = sp === null || sp === 0 ? null : sp >= 1e5 ? sp / 1e6 : sp; // bits/s or Mb/s
  const down = String(st.ifOperStatus || "").toLowerCase() === "down";
  const errs = num(st.new_errors);
  const q = down ? { label: "Down", cls: "bad" } : errs ? { label: "Errors", cls: "warn" } : { label: "Good", cls: "good" };
  const totalErr = ["ifInErrors", "ifOutErrors"].reduce((a, k) => a + (num(st[k]) || 0), 0);
  const totalDisc = ["ifInDiscards", "ifOutDiscards"].reduce((a, k) => a + (num(st[k]) || 0), 0);
  const rate = (v) => (num(v) === null ? "–" : fmtRate(num(v)));
  const via = [st.switch, st.port].filter(Boolean).join(" ");
  const sub = [via && `port ${via}`, mbps && fmtMbps(mbps), num(st.ifMtu) && `MTU ${st.ifMtu}`].filter(Boolean).join(" · ");
  const rows = [
    ["Link speed", mbps ? fmtMbps(mbps) : "–"],
    ["Traffic now", `↓ ${rate(st.tx)}  ↑ ${rate(st.rx)}`],
    ["Counters updated", num(st.age) === null ? "–" : `${fmtDuration(st.age)} ago`],
    ["Errors", `${totalErr} errors · ${totalDisc} discards${errs ? ` (${errs} new)` : ""}`],
  ];
  return {
    kind: "wired", q, sub, rows, s: st, via: st.switch || "Switch", viaSub: st.port ? `port ${st.port}` : "",
    rssi: null, snr: null, down: mbps, up: mbps, nowDown: num(st.tx), nowUp: num(st.rx),
    // The switch's octet counters are 32-bit and wrap at 4.3 GB, so they give no meaningful total.
    totDown: null, totUp: null, total: -1,
    secs: null, errors: totalErr, discards: totalDisc, newErrors: errs,
  };
}
const linkInfo = (n) => wifiInfo(n) || wiredInfo(n);
// A small line chart of one client's Cirrus history (5-minute points). metric: signal | phy | traffic.
function histChart(h, metric) {
  const t = (p) => Date.parse(p.time);
  const defs = {
    signal: { src: h.signal, lines: [["RSSI", (p) => num(p.rssi), "dn"], ["Noise floor", (p) => num(p.noisefloor), "nf"]], fmt: (v) => `${Math.round(v)} dBm` },
    phy: { src: h.phy, lines: [["↓ Download", (p) => phyMbps(p.tx_rate), "dn"], ["↑ Upload", (p) => phyMbps(p.rx_rate), "up"]], fmt: fmtMbps },
    traffic: { src: h.traffic, lines: [["↓ Download", (p) => num(p.tx), "dn"], ["↑ Upload", (p) => num(p.rx), "up"]], fmt: fmtBytes },
    rate: { src: h.rate, lines: [["↓ Download", (p) => num(p.d), "dn"], ["↑ Upload", (p) => num(p.u), "up"]], fmt: fmtRate },
  }[metric];
  const pts = (defs.src || []).filter((p) => !isNaN(t(p))).sort((a, b) => t(a) - t(b));
  if (pts.length < 2) return `<div class="muted hempty">${esc(h.empty || `No ${metric === "phy" ? "link speed" : metric === "rate" ? "traffic" : metric} history for this link in that range yet.`)}</div>`;
  const W = 320, H = 120, L = 46, R = 6, T = 8, B = 18;
  const t0 = t(pts[0]), t1 = t(pts[pts.length - 1]);
  const vals = defs.lines.flatMap(([, f]) => pts.map(f)).filter((v) => v !== null);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (metric !== "signal") lo = 0;
  if (hi - lo < 1e-9) hi = lo + 1;
  const pad = metric === "signal" ? 3 : 0;
  lo -= pad; hi += pad;
  const X = (x) => L + ((x - t0) / (t1 - t0 || 1)) * (W - L - R);
  const Y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const paths = defs.lines
    .map(([, f, cls]) => {
      let d = "", pen = "M";
      for (const p of pts) {
        const v = f(p);
        if (v === null) { pen = "M"; continue; }
        d += `${pen}${X(t(p)).toFixed(1)},${Y(v).toFixed(1)} `;
        pen = "L";
      }
      return `<path class="hl-${cls}" d="${d}"/>`;
    })
    .join("");
  const span = t1 - t0;
  const tl = (x) => { const d = new Date(x); return span > 36 * 3600e3 ? d.toLocaleDateString([], { weekday: "short" }) : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); };
  const axis = `<text x="${L - 4}" y="${T + 8}" text-anchor="end">${esc(defs.fmt(hi - pad))}</text><text x="${L - 4}" y="${H - B}" text-anchor="end">${esc(defs.fmt(lo + pad))}</text>
    <text x="${L}" y="${H - 4}">${esc(tl(t0))}</text><text x="${W - R}" y="${H - 4}" text-anchor="end">${esc(tl(t1))}</text>
    <line x1="${L}" y1="${H - B}" x2="${W - R}" y2="${H - B}" class="hax"/>`;
  const key = defs.lines.map(([label, , cls]) => `<span><i class="key hl-${cls}"></i>${esc(label)}</span>`).join("");
  return `<svg class="hchart" viewBox="0 0 ${W} ${H}" role="img">${axis}${paths}</svg><div class="hkey">${key}</div>`;
}
// Recorded link history (ovcirrus/link_history points: [ts, down, up, rssi, snr, phy_down, phy_up]) in histChart's shape.
function recToHist(r) {
  const out = { signal: [], phy: [], rate: [] };
  for (const [ts, d, u, rssi, snr, pd, pu] of r?.points || []) {
    const time = new Date(ts * 1000).toISOString();
    out.rate.push({ time, d, u });
    if (rssi !== null) out.signal.push({ time, rssi, noisefloor: snr !== null ? rssi - snr : null });
    if (pd !== null || pu !== null) out.phy.push({ time, tx_rate: pd, rx_rate: pu });
  }
  return out;
}
// Cirrus's own client history (5-minute points) in the same shape; traffic is bytes per point, made a rate.
function cirrusToHist(h) {
  return { signal: h.signal || [], phy: h.phy || [], rate: (h.traffic || []).map((p) => ({ time: p.time, d: num(p.tx) === null ? null : p.tx / 300, u: num(p.rx) === null ? null : p.rx / 300 })) };
}
const HIST_RANGES = [["1h", "1h", 1], ["24h", "24h", 24], ["7d", "7d", 168], ["30d", "30d", null]];
const qBadge = (q) => (q ? `<span class="qbadge ${q.cls}">${esc(q.label)}</span>` : "");

// how busy a link is: share of the link speed (Mbps) used in the busier direction
function linkLoad(rx, tx, speed) {
  const sp = num(speed);
  if (!sp) return "";
  const u = (Math.max(num(rx) || 0, num(tx) || 0) * 8) / (sp * 1e6);
  return u >= 0.8 ? "high" : u >= 0.5 ? "warn" : "";
}
// Text after a link label for the gateway's end of a cable: its port name and live traffic, seen from the
// device further from the Internet: ↓ = gateway sending to it, ↑ = gateway receiving from it.
function ipInCidr(ip, cidr) {
  const toInt = (a) => a.split(".").reduce((x, o) => x * 256 + Number(o), 0);
  const [base, bits] = String(cidr || "").split("/");
  if (!ip || !base || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  const size = 2 ** (32 - Number(bits));
  return Math.floor(toInt(ip) / size) === Math.floor(toInt(base) / size);
}
function peerText(peer) {
  if (!peer) return "";
  const rate = peer.up ? `↓${fmtRate(peer.tx)} ↑${fmtRate(peer.rx)}` : "down";
  return `${peer.name || peer.ifname} ${rate}`;
}
function peerHtml(peer) {
  if (!peer) return "";
  const load = peer.up ? linkLoad(peer.rx, peer.tx, peer.speed) : "down";
  const tip = `Gateway port ${peer.ifname}${peer.name ? " (" + peer.name + ")" : ""}: ${peer.up ? `${peer.speed ? peer.speed + " Mbps, " : ""}sending ${fmtRate(peer.tx)}, receiving ${fmtRate(peer.rx)}` : "down"}`;
  return ` <span class="peer" title="${esc(tip)}">${esc(peer.name || peer.ifname)}</span> <span class="rate ${load}" title="${esc(tip)}">${peer.up ? `↓${esc(fmtRate(peer.tx))} ↑${esc(fmtRate(peer.rx))}` : "down"}</span>${
    LINK_GRAPHS ? `<span class="lspark" data-port="${esc(peer.ifname)}">${sparkSvg(ratePoints("30m", peer.ifname))}</span>` : ""
  }`;
}
// The Internet -> gateway line: the WAN port's download / upload and latency.
function wanText(link) {
  const r = link?.rate;
  if (!r) return "";
  return `↓${fmtRate(r.rx)} ↑${fmtRate(r.tx)}${num(link.latency) !== null ? ` · ${Math.round(link.latency)} ms` : ""}`;
}

// ---------- bandwidth history (gateway ports) ----------
let RATES = {}; // range -> ovcirrus/rates result
let LINK_GRAPHS = false; // small traffic trend on the map's link labels
const LINK_GRAPHS_KEY = "ovcirrus-link-graphs";
// Map layout: "tree" (top-down, the original) or "columns" (left to right: Internet, gateway, switches, APs,
// clients, each column stacked top to bottom). Remembered per browser; the card's `layout` option is the default.
const MAP_SORT_KEY = "ovcirrus-map-sort";
const INFRA_NODE_KINDS = new Set(["gateway", "switch", "ap"]);
// Network gear for sorting: switches/APs/gateways Cirrus knows, plus anything you typed as a switch or network device.
const isInfraNode = (c) => INFRA_NODE_KINDS.has(c.kind) || c.dev_type === "switch" || c.dev_type === "network";
// The switch port a device hangs off ("1/1/31", "via 1/1/9", "port 1/1/25"), as a number for sorting; no port sorts last.
const portKey = (c) => {
  const m = String(c.link?.label || c.port_stats?.port || c.stats?.port || "").match(/(\d+)\/(\d+)\/(\d+)/);
  return m ? +m[1] * 1e6 + +m[2] * 1e3 + +m[3] : Infinity;
};
const LAYOUT_KEY = "ovcirrus-layout";
const COL_MIN_KEY = "ovcirrus-col-min"; // columns layout: the depths shown as icons only
const COL_TOP = 30; // columns layout: room above the map for the column collapse buttons
const COL_GAP_MIN = 70; // space after a column shrunk to icons
const PHONE_W = 600; // a screen narrower than this gets the phone layout: drill-down columns, details as a bottom sheet
const FIT_DEPTH = 2; // columns layout: fit the zoom to columns 0-2 (Internet, gateway, switches); deeper ones scroll
const COL_GAP = 150; // space between columns: room for the curves and their VLAN lines
const VLAN_LINE_GAP = 6; // spacing between the parallel per-VLAN lines of one link (closer reads as a shimmer)
const SPARK_W = 44, SPARK_H = 12;
// Chart ranges: key, button label, seconds, x-axis tick step. Which buttons show is set in the View menu;
// ranges longer than the history the integration keeps are left out.
const RANGE_DEFS = [
  ["15m", "15 min", 900, 300],
  ["30m", "30 min", 1800, 300],
  ["1h", "1 h", 3600, 900],
  ["2h", "2 h", 7200, 1800],
  ["6h", "6 h", 21600, 3600],
  ["12h", "12 h", 43200, 7200],
  ["24h", "24 h", 86400, 10800],
  ["3d", "3 days", 259200, 43200],
  ["7d", "7 days", 604800, 86400],
];
const RANGE_INFO = Object.fromEntries(RANGE_DEFS.map(([k, l, s, x]) => [k, { label: l, span: s, xstep: x }]));
const RANGES_DEFAULT = ["30m", "2h", "24h"];
const RANGES_KEY = "ovcirrus-rate-ranges";
const RANGE_KEY = "ovcirrus-rate-range";
// The history kept by the integration (from the last ovcirrus/rates answer): which ranges it can fill.
const rangesAvailable = () => {
  const r = Object.values(RATES).find((d) => d?.ranges);
  return r ? r.ranges : RANGE_DEFS.map((d) => d[0]);
};
const rateStep = () => Object.values(RATES).find((d) => d?.step)?.step || 15;
// [[t, down, up]] in bytes/s; ↓ is towards the device further from the Internet (WAN: into the gateway)
function ratePoints(range, port) {
  const d = RATES[range];
  const pts = d?.series?.[port] || [];
  const wan = d?.ports?.[port]?.role === "wan";
  return pts.map(([t, rx, tx]) => (wan ? [t, rx, tx] : [t, tx, rx]));
}
function sparkSvg(pts, w = SPARK_W, h = SPARK_H) {
  if (pts.length < 2) return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><line class="spark-base" x1="0" x2="${w}" y1="${h - 0.5}" y2="${h - 0.5}"/></svg>`;
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0] || t0 + 1;
  const max = Math.max(1, ...pts.map((p) => p[1]));
  const xy = pts.map((p) => [((p[0] - t0) / (t1 - t0 || 1)) * w, h - 1 - (p[1] / max) * (h - 2)]);
  const line = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path class="spark-area" d="${line}L${w},${h}L0,${h}Z"/><path class="spark-line" d="${line}"/></svg>`;
}
function niceMax(v) {
  if (v <= 0) return 1;
  const e = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * e) return m * e;
  return 10 * e;
}
const hhmm = (t) => {
  const d = new Date(t * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const dayTime = (t) => `${DAYS[new Date(t * 1000).getDay()]} ${hhmm(t)}`;
// Local midnight / noon ticks for the multi-day ranges, round hours or minutes otherwise.
function timeTicks(t0, t1, step) {
  const out = [];
  if (step >= 43200) {
    const d = new Date(t0 * 1000);
    d.setHours(step >= 86400 ? 0 : d.getHours() < 12 ? 0 : 12, 0, 0, 0);
    for (let t = d.getTime() / 1000; t <= t1; ) {
      if (t >= t0) out.push(t);
      const n = new Date(t * 1000);
      n.setHours(n.getHours() + step / 3600);
      t = n.getTime() / 1000;
    }
    return out;
  }
  const off = new Date(t0 * 1000).getTimezoneOffset() * 60; // keep hour ticks on local hours
  for (let t = Math.ceil((t0 - off) / step) * step + off; t <= t1; t += step) if (t >= t0) out.push(t);
  return out;
}
// Area (↓) + line (↑) chart of one port, Mbit/s (kbit/s when small) against time, with the peak marked.
function bandwidthChart(pts, range, dnLabel, upLabel) {
  const W = 420, H = 206, L = 40, R = 12, T = 24, B = 24;
  if (pts.length < 2)
    return `<div class="uchart-empty">Collecting traffic… the graph fills in as readings arrive (every ${rateStep()} s).</div>`;
  const info = RANGE_INFO[range] || RANGE_INFO["2h"];
  const span = info.span;
  const t1 = pts[pts.length - 1][0], t0 = t1 - span;
  const peakB = Math.max(...pts.map((p) => Math.max(p[1], p[2])));
  // unit name and bytes/s per unit
  const unit =
    RATE_UNIT === "bytes"
      ? peakB >= 1e6 ? ["MB/s", 1e6] : ["kB/s", 1e3]
      : peakB * 8 >= 1e6 ? ["Mbit/s", 1e6 / 8] : ["kbit/s", 1e3 / 8];
  const val = (b) => b / unit[1];
  const tlabel = info.xstep >= 86400 ? (t) => `${DAYS[new Date(t * 1000).getDay()]} ${new Date(t * 1000).getDate()}` : info.xstep >= 43200 ? dayTime : hhmm;
  const top = Math.max(...pts.map((p) => Math.max(val(p[1]), val(p[2])))) * 1.05 || 1;
  const step = niceMax(top / 4);
  const ymax = Math.ceil(top / step) * step;
  const X = (t) => L + ((t - t0) / span) * (W - L - R);
  const Y = (v) => T + (1 - v / ymax) * (H - T - B);
  const fmt = (v) => (v >= 100 ? Math.round(v) : v >= 10 ? +v.toFixed(1) : +v.toFixed(v >= 1 ? 1 : 2));
  const yt = [];
  for (let v = 0; v <= ymax + step / 2; v += step) yt.push(v);
  const xt = timeTicks(t0, t1, info.xstep);
  const path = (k) => pts.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(val(p[k])).toFixed(1)}`).join("");
  const dn = path(1), up = path(2);
  const baseY = Y(0).toFixed(1);
  const peak = pts.reduce((a, p) => (p[1] > a[1] ? p : a), pts[0]);
  const px = X(peak[0]), py = Y(val(peak[1]));
  const peakLabel = `Max ${fmt(val(peak[1]))} ${unit[0]}`;
  const lx = Math.min(Math.max(px + 6, L + 2), W - R - peakLabel.length * 5.6);
  return `<svg class="uchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(dnLabel)} and ${esc(upLabel)} over ${esc(info.label)}" data-long="${info.xstep >= 43200 ? 1 : 0}" data-t0="${t0}" data-span="${span}" data-l="${L}" data-r="${R}" data-w="${W}" data-t="${T}" data-b="${B}" data-h="${H}" data-ymax="${ymax}" data-unit="${unit[1]}" data-uname="${unit[0]}">
    ${yt.map((v) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}"/><text class="ytick" x="${L - 5}" y="${(Y(v) + 3).toFixed(1)}">${fmt(v)}</text>`).join("")}
    ${xt.map((t) => `<line class="grid v" x1="${X(t).toFixed(1)}" x2="${X(t).toFixed(1)}" y1="${T}" y2="${H - B}"/><text class="xtick" x="${X(t).toFixed(1)}" y="${H - 8}">${tlabel(t)}</text>`).join("")}
    <text class="yunit" x="4" y="10">${unit[0]}</text>
    <path class="area dn" d="${dn}L${X(pts[pts.length - 1][0]).toFixed(1)},${baseY}L${X(pts[0][0]).toFixed(1)},${baseY}Z"/>
    <path class="line dn" d="${dn}"/><path class="line up" d="${up}"/>
    <circle class="peak" cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4"/>
    <text class="peaklabel" x="${lx.toFixed(1)}" y="${Math.max(T + 8, py - 6).toFixed(1)}">${esc(peakLabel)}</text>
    <g class="hover" visibility="hidden"><line class="cross" y1="${T}" y2="${H - B}"/><circle class="hdot dn" r="4"/><circle class="hdot up" r="4"/></g>
    <rect class="hit" x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}"/>
  </svg>`;
}

function gatewaySvg(status, mini, g) {
  const ports = g?.ports?.length ? g.ports : null;
  if (mini || !ports) {
    const n = ports ? ports.length : 4;
    const w = Math.min(11, 48 / n);
    return `<svg class="${mini ? "mini" : "dev gw"}" viewBox="0 0 100 60" role="img" aria-label="Gateway">
    <rect class="sw-body" x="4" y="14" width="92" height="32" rx="6"/>
    ${Array.from({ length: n }, (_, i) => {
      const p = ports?.[i];
      return `<rect class="jack rj45${p?.role === "wan" ? " wan" : ""}" x="${44 + i * w}" y="25" width="${w - 2.5}" height="9" rx="1"/>${
        p ? `<rect class="led ${p.up ? "up" : "down"}" x="${44 + i * w + (w - 2.5) / 2 - 1.5}" y="36" width="3" height="2" rx=".8"/>` : ""
      }`;
    }).join("")}
    <circle class="led-status ${esc(status)}" cx="18" cy="30" r="${mini ? 6 : 3.5}"/></svg>`;
  }
  // Front panel: one tile per port with its LED, name and speed; the WAN port is marked. The viewBox is
  // about the panel's own width so the text draws at roughly its CSS size (13px / 12px).
  const GAP = 6, PAD = 8, CH = 7.3; // CH: width of a 12px monospace character
  const TW = Math.max(58, (430 - 2 * PAD - (ports.length - 1) * GAP) / ports.length);
  const W = 2 * PAD + ports.length * TW + (ports.length - 1) * GAP;
  const per = Math.max(4, Math.floor((TW - 4) / CH));
  const wrap = (name) => {
    const lines = [];
    let cur = "";
    for (const word of String(name || "").split(/\s+/).filter(Boolean)) {
      const next = cur ? `${cur} ${word}` : word;
      if (next.length <= per || !cur) cur = next;
      else { lines.push(cur); cur = word; }
    }
    if (cur) lines.push(cur);
    const out = lines.slice(0, 2).map((l) => (l.length > per ? l.slice(0, per - 1) + "…" : l));
    if (lines.length > 2) out[1] = out[1].slice(0, per - 1) + "…";
    return out;
  };
  const named = ports.map((p) => wrap(p.name));
  const rows = Math.max(1, ...named.map((l) => l.length));
  const TOP = 30, JH = 22, H = TOP + JH + 22 + rows * 15 + 18;
  const tiles = ports
    .map((p, i) => {
      const x = PAD + i * (TW + GAP), cx = x + TW / 2;
      const sp = p.up ? (p.speed >= 1000 ? `${p.speed / 1000}G` : `${p.speed}M`) : "down";
      const tip = `Port ${p.idx} · ${p.ifname} · ${p.name}${p.role === "wan" ? " · WAN" : ""} · ${p.up ? `up ${p.speed} Mbps${p.full_duplex === false ? " half duplex" : ""} · ↓${fmtRate(p.rx)} ↑${fmtRate(p.tx)}` : "down"}${p.media ? " · " + p.media : ""}`;
      const jw = Math.min(TW - 12, 48);
      const y0 = TOP + JH + 18;
      return `<g class="port"><title>${esc(tip)}</title>
        <rect class="led ${p.up ? "up" : "down"}" x="${cx - 6}" y="${TOP - 7}" width="12" height="4" rx="1.5"/>
        <rect class="jack rj45${p.role === "wan" ? " wan" : ""}" x="${cx - jw / 2}" y="${TOP}" width="${jw}" height="${JH}" rx="2"/>
        <text class="gw-pn" x="${cx}" y="${y0}">${p.idx}${p.role === "wan" ? " WAN" : ""}</text>
        ${named[i].map((l, k) => `<text class="gw-pl" x="${cx}" y="${y0 + 16 + k * 15}">${esc(l)}</text>`).join("")}
        <text class="gw-ps ${p.up ? "" : "off"}" x="${cx}" y="${y0 + 16 + rows * 15}">${esc(sp)}</text></g>`;
    })
    .join("");
  return `<svg class="dev gw ports" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(g.model || "Gateway")} ports">
    <rect class="sw-body" x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="6"/>
    <circle class="led-status ${esc(status)}" cx="${PAD + 5}" cy="13" r="4"/>
    <text class="gw-model" x="${PAD + 15}" y="17">${esc(g.model || "Gateway")}</text>
    ${tiles}</svg>`;
}

// Your picture of a client: drawn onto a canvas no larger than PHOTO_PX, sent as WebP (PNG where the
// browser can't make WebP) so uploads stay small and transparency is kept.
const PHOTO_PX = 480;
async function shrinkPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, fail) => {
      const im = new Image();
      im.onload = () => ok(im);
      im.onerror = fail;
      im.src = url;
    });
    const k = Math.min(1, PHOTO_PX / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth * k));
    c.height = Math.max(1, Math.round(img.naturalHeight * k));
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    let data = c.toDataURL("image/webp", 0.86);
    if (!data.startsWith("data:image/webp")) data = c.toDataURL("image/png");
    return data.split(",")[1];
  } finally {
    URL.revokeObjectURL(url);
  }
}

function deviceGraphic(n, mini, portSel = null) {
  const g = n.graphic;
  if (!g) return "";
  if (g.image) {
    const img = `<img class="${mini ? "photo-mini" : "photo"}" src="${esc(g.image)}" alt="${esc(g.model || n.name)}" loading="lazy">`;
    if (mini) return img;
    // Photo of the hardware; switches also keep the live port-LED panel underneath.
    if (g.type === "switch") return `${img}<div class="sublabel">Live port status</div>${switchSvg({ ...g, _sel: portSel })}`;
    if (g.type === "gateway" && g.ports?.length) return `${img}<div class="sublabel">Live port status</div>${gatewaySvg(n.status, false, g)}`;
    return img;
  }
  if (g.type === "switch") return mini ? switchMini(g) : switchSvg({ ...g, _sel: portSel });
  if (g.type === "ap") return apSvg(g, n.status, mini);
  if (g.type === "gateway") return gatewaySvg(n.status, mini, g);
  return "";
}

// ---------- VLANs ----------
const VLAN_PALETTE = ["#2f80ed", "#e5484d", "#30a46c", "#f76b15", "#8e4ec6", "#12a594", "#d6409f", "#a18072", "#8d9b2a", "#1e3a8a", "#c99700", "#64748b"];
let VLAN_COLORS = {};
let VLAN_NAMES = {};
let VLAN_SELECTED = null;
let VLAN_EXPANDED = new Set();
const vlanColor = (id) => VLAN_COLORS[String(id)] || "var(--secondary-text-color)";
const carries = (link, id) => id !== null && [...(link.untagged || []), ...(link.tagged || [])].map(String).includes(String(id));
function vlanChips(link, max = 4, key = null) {
  const u = (link.untagged || []).map((v) => [v, "u"]);
  const t = (link.tagged || []).map((v) => [v, "t"]);
  const all = [...u, ...t];
  const open = key !== null && VLAN_EXPANDED.has(key);
  const shown = open ? all : all.slice(0, max);
  const tip = [
    u.length ? "Untagged: " + u.map(([v]) => `${v} ${VLAN_NAMES[v] || ""}`).join(", ") : "",
    t.length ? "Tagged: " + t.map(([v]) => `${v} ${VLAN_NAMES[v] || ""}`).join(", ") : "",
  ].filter(Boolean).join("\n");
  return (
    shown.map(([v, k]) => `<span class="vc ${k}${String(VLAN_SELECTED) === String(v) ? " on" : ""}" style="--c:${vlanColor(v)}" title="${esc(tip)}">${v}</span>`).join("") +
    (all.length > max
      ? key !== null
        ? `<button class="vc more" data-vmore="${esc(key)}" title="${open ? "Show fewer" : esc(tip)}">${open ? "less" : `+${all.length - max}`}</button>`
        : `<span class="vc more" title="${esc(tip)}">+${all.length - max}</span>`
      : "")
  );
}

const ago = (ts) => {
  if (!ts) return "";
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const num = (v) => (v === null || v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v));

// Speed test: HA Speedtest.net sensors (auto-detected or configured) and/or the UniFi gateway result.
function speedInfo(hass, cfg, wan) {
  const tests = [];
  const states = hass?.states || {};
  const find = (suffix) =>
    cfg.speedtest?.[suffix] ||
    Object.keys(states).find((id) => id.startsWith("sensor.") && id.includes("speedtest") && id.endsWith("_" + suffix));
  const dl = find("download"), ul = find("upload"), ping = find("ping");
  if (dl && states[dl] && num(states[dl].state) !== null) {
    tests.push({
      source: "Home Assistant Speedtest",
      down: num(states[dl].state), up: ul ? num(states[ul]?.state) : null, ping: ping ? num(states[ping]?.state) : null,
      ts: Date.parse(states[dl].last_updated) / 1000,
    });
  }
  if (wan && num(wan.download_mbps) !== null) {
    tests.push({ source: "UniFi gateway", down: num(wan.download_mbps), up: num(wan.upload_mbps), ping: num(wan.latency_ms), ts: num(wan.speedtest_lastrun) });
  }
  tests.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return tests;
}
const speedText = (t) =>
  t ? `↓ ${Math.round(t.down)}${t.up !== null ? ` / ↑ ${Math.round(t.up)}` : ""} Mbps${t.ping !== null ? ` · ${Math.round(t.ping)} ms` : ""}` : "";

class OvCirrusNetworkMap extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._collapsed = new Map(); // id -> bool (user overrides)
    this._zoom = null; // null = fit
    try {
      const z = Number(localStorage.getItem(ZOOM_KEY)); // remembered per browser; missing or "fit" = fit
      if (z) this._zoom = Math.min(2, Math.max(0.2, z));
    } catch (e) {
      // storage blocked: start at fit
    }
    this._selected = null;
    this._siteIdx = 0;
    this._tab = "map"; // map | ip | access | alerts
    try {
      const t = localStorage.getItem(TAB_KEY);
      if (["map", "ip", "access", "conn", "alerts"].includes(t)) this._tab = t;
    } catch (e) {
      // storage blocked: start on the map
    }
    this._unp = null; // highlighted UNP (Access Role Profile)
    this._netClosed = new Set(); // collapsed networks in the address view
    this._showFree = false;
    this._alertSev = "all";
    this._showAcked = false;
  }

  setConfig(config) {
    this._config = {
      refresh: 30, max_columns: 3, height: 640, expand_clients: false,
      layout_editing: "admin", snap_to_grid: true, grid_size: 20, ...config,
    };
    let snap = null;
    try {
      snap = localStorage.getItem(SNAP_KEY);
    } catch (e) {
      snap = null;
    }
    this._snap = snap === null ? this._config.snap_to_grid !== false : snap === "1";
    this._grid = Math.max(5, Math.min(100, Number(this._config.grid_size) || 20));
    let storedDs = null;
    try {
      storedDs = sizeFrom(localStorage.getItem(DS_KEY), localStorage.getItem(DS_OLD_KEY), DS_MIN, DS_MAX);
    } catch (e) {
      storedDs = null;
    }
    this._ds = storedDs || this._cfgDevice();
    let storedCs = null;
    try {
      storedCs = sizeFrom(localStorage.getItem(CS_KEY), localStorage.getItem(CS_OLD_KEY), CS_MIN, CS_MAX);
    } catch (e) {
      storedCs = null;
    }
    this._cs = storedCs || this._cfgClient();
    this._local = { device: !!storedDs, client: !!storedCs };
    this._applyFill();
    let stored = null;
    try {
      stored = Number(localStorage.getItem(TEXT_KEY)) ? clampText(localStorage.getItem(TEXT_KEY)) : legacyText(localStorage.getItem(FS_KEY));
    } catch (e) {
      stored = null; // storage blocked: fall back to the card setting
    }
    this._tp = stored || configText(this._config);
    let lg = null;
    try {
      lg = localStorage.getItem(LINK_GRAPHS_KEY);
    } catch (e) {
      lg = null;
    }
    this._linkGraphs = lg === null ? !!this._config.link_graphs : lg === "1";
    let lm = null;
    try {
      lm = localStorage.getItem(LAYOUT_KEY);
    } catch (e) {
      lm = null;
    }
    this._layout = lm === "columns" || lm === "tree" ? lm : this._config.layout === "columns" ? "columns" : "tree";
    try {
      this._mapSort = localStorage.getItem(MAP_SORT_KEY) === "port" ? "port" : "name";
    } catch (e) {
      this._mapSort = "name";
    }
    let ru = null, rr = null, r1 = null;
    try {
      ru = localStorage.getItem(RATE_UNIT_KEY);
      rr = JSON.parse(localStorage.getItem(RANGES_KEY) || "null");
      r1 = localStorage.getItem(RANGE_KEY);
    } catch (e) {
      ru = rr = r1 = null;
    }
    const cfgRanges = Array.isArray(this._config.rate_ranges) ? this._config.rate_ranges.map(String) : null;
    const pick = (list) => (Array.isArray(list) ? list.filter((k) => RANGE_INFO[k]) : []);
    this._rateRanges = pick(rr).length ? pick(rr) : pick(cfgRanges).length ? pick(cfgRanges) : [...RANGES_DEFAULT];
    this._rateUnit = ru === "bytes" || ru === "bits" ? ru : this._config.rate_unit === "bytes" ? "bytes" : "bits";
    RATE_UNIT = this._rateUnit;
    if (RANGE_INFO[r1]) this._rRange = r1;
    else if (RANGE_INFO[this._config.rate_range]) this._rRange = this._config.rate_range;
    this._local = { ...(this._local || {}), font: !!stored };
  }

  _cfgDevice() {
    // device_size in the card config is relative to the default (1 = default)
    const rel = Number(this._config?.device_size);
    if (rel) return clampSize(rel * DS_DEFAULT, DS_MIN, DS_MAX);
    return sizeFrom(null, this._config?.device_scale, DS_MIN, DS_MAX) || DS_DEFAULT;
  }

  _cfgClient() {
    const rel = Number(this._config?.client_size);
    if (rel) return clampSize(rel * CS_DEFAULT, CS_MIN, CS_MAX);
    return sizeFrom(null, this._config?.client_scale, CS_MIN, CS_MAX) || CS_DEFAULT;
  }

  static getStubConfig() {
    return {};
  }

  // Fill mode is set by the sidebar panel so the map takes the whole main pane.
  _applyFill() {
    if (this._config?.height === "fill") this.setAttribute("fill", "");
    else this.removeAttribute("fill");
  }

  getCardSize() {
    return Math.ceil((this._config?.height || 640) / 50);
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._timer) {
      this._fetch();
      this._timer = setInterval(() => this._fetch(), Math.max(10, this._config.refresh) * 1000);
    }
    if (!this._rTimer) this._rTimer = setInterval(() => this._fetchRates(), 5000);
    const dark = !!hass?.themes?.darkMode;
    if (dark !== this.hasAttribute("dark")) this.toggleAttribute("dark", dark);
  }

  // Which history ranges are on screen: the open gateway panel's graph, and the trends on the map's links.
  _ratesWanted() {
    const site = this._sites?.[this._siteIdx];
    if (!site) return [];
    const want = new Set();
    const sel = this._selected && this._index?.get(this._selected);
    if (sel?.unifi) want.add(this._chartRange());
    if (LINK_GRAPHS && [...(this._index?.values() || [])].some((n) => n.unifi)) want.add("30m");
    return [...want];
  }

  // The range the chart shows: the one picked, if its button is shown and the history covers it.
  _chartRange() {
    const shown = this._shownRanges();
    return shown.includes(this._rRange) ? this._rRange : shown.includes("2h") ? "2h" : shown[0] || "2h";
  }

  _hasUnifi() {
    return [...(this._index?.values() || [])].some((n) => n.unifi);
  }

  _shownRanges() {
    const avail = rangesAvailable();
    const list = RANGE_DEFS.map((d) => d[0]).filter((k) => this._rateRanges.includes(k) && avail.includes(k));
    return list.length ? list : avail.slice(0, 1);
  }

  async _fetchRates(force) {
    const stale = (r) => !RATES[r] || Date.now() - (RATES[r]._at || 0) >= rateStep() * 1000 - 500;
    const want = this._ratesWanted().filter((r) => force || stale(r));
    const entryId = this._sites?.[this._siteIdx]?.entry_id;
    if (!want.length || !entryId || !this._hass || this._rLoading) return;
    this._rLoading = true;
    const before = rangesAvailable().join();
    try {
      for (const range of want) {
        RATES[range] = await this._hass.callWS({ type: "ovcirrus/rates", entry_id: entryId, range });
        RATES[range]._at = Date.now();
      }
    } catch (err) {
      console.debug("ovcirrus: rates", err);
    }
    this._rLoading = false;
    if (rangesAvailable().join() !== before) this._render(); // the range buttons depend on the history kept
    else this._updateRates();
  }

  // Refresh the graphs in place (no full redraw, so hovering and scrolling are undisturbed).
  _updateRates() {
    const root = this.shadowRoot;
    root.querySelectorAll(".lspark[data-port]").forEach((el) => (el.innerHTML = sparkSvg(ratePoints("30m", el.dataset.port))));
    const pop = root.querySelector(".sparkpop");
    if (pop && !pop.hidden && this._sparkPort) pop.innerHTML = this._sparkPopHtml(this._sparkPort);
    const range = this._chartRange();
    root.querySelectorAll(".tspark[data-port]").forEach((el) => {
      if (el.innerHTML) el.innerHTML = sparkSvg(ratePoints(range, el.dataset.port), 48, 16);
    });
    const wrap = root.querySelector(".uchartwrap");
    if (wrap) {
      const pts = ratePoints(wrap.dataset.range, wrap.dataset.port);
      wrap.innerHTML = `${bandwidthChart(pts, wrap.dataset.range, wrap.dataset.dn, wrap.dataset.up)}<div class="utip" hidden></div>`;
      const last = pts[pts.length - 1];
      const nowDn = root.querySelector('[data-now="dn"]'), nowUp = root.querySelector('[data-now="up"]');
      if (last && nowDn) nowDn.textContent = fmtRate(last[1]);
      if (last && nowUp) nowUp.textContent = fmtRate(last[2]);
      this._bindChart(wrap, pts);
    }
  }

  // ---------- link graph popover (hover a link's little graph; click it for the gateway's full chart) ----------
  _gatewayNode() {
    return [...(this._index?.values() || [])].find((n) => n.unifi);
  }

  _sparkPopHtml(port) {
    const p = (this._gatewayNode()?.unifi?.ports || []).find((x) => x.ifname === port) || {};
    const wan = p.role === "wan";
    const title = wan && /^Port \d+$/.test(p.name || "") ? "WAN" : p.name || port;
    const dn = wan ? "Download" : `To ${p.name || port}`, up = wan ? "Upload" : `From ${p.name || port}`;
    const pts = ratePoints("30m", port);
    const last = pts[pts.length - 1];
    const now = (k) => (last ? esc(fmtRate(last[k])) : "–");
    return `<div class="uchead"><b>${esc(title)}</b><span class="muted">${esc(port)} · last 30 min</span></div>
      <div class="ulegend"><span><i class="key dn"></i>↓ ${esc(dn)} <b>${now(1)}</b></span><span><i class="key up"></i>↑ ${esc(up)} <b>${now(2)}</b></span></div>
      ${bandwidthChart(pts, "30m", dn, up)}<div class="pophint">Click for the full graph and other time ranges</div>`;
  }

  _showSpark(el) {
    let pop = this.shadowRoot.querySelector(".sparkpop");
    if (!pop) {
      pop = document.createElement("div");
      pop.className = "sparkpop";
      this.shadowRoot.appendChild(pop);
    }
    this._sparkPort = el.dataset.port;
    pop.innerHTML = this._sparkPopHtml(this._sparkPort);
    pop.hidden = false;
    const r = el.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight;
    const left = Math.min(window.innerWidth - w - 8, Math.max(8, r.left + r.width / 2 - w / 2));
    const top = r.top - h - 8 >= 8 ? r.top - h - 8 : Math.min(window.innerHeight - h - 8, r.bottom + 8);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }

  _hideSpark() {
    this._sparkPort = null;
    const pop = this.shadowRoot.querySelector(".sparkpop");
    if (pop) pop.hidden = true;
  }

  _openPortChart(port) {
    const gw = this._gatewayNode();
    if (!gw) return;
    this._hideSpark();
    this._rPort = port;
    this._selected = gw.id;
    this._render();
    this._fetchRates(true);
    this.shadowRoot.querySelector(".uchartwrap")?.scrollIntoView({ block: "nearest" });
  }

  _bindChart(wrap, pts) {
    const svg = wrap.querySelector("svg.uchart");
    const hit = svg?.querySelector(".hit");
    const tip = wrap.querySelector(".utip");
    if (!svg || !hit || !tip || pts.length < 2) return;
    const d = svg.dataset;
    const [W, L, R, T, B, H] = ["w", "l", "r", "t", "b", "h"].map((k) => Number(d[k]));
    const t0 = Number(d.t0), span = Number(d.span), ymax = Number(d.ymax), unit = Number(d.unit);
    const X = (t) => L + ((t - t0) / span) * (W - L - R);
    const Y = (b) => T + (1 - b / unit / ymax) * (H - T - B);
    const tl = d.long === "1" ? dayTime : hhmm;
    const g = svg.querySelector(".hover");
    const show = (ev) => {
      const box = svg.getBoundingClientRect();
      const x = ((ev.clientX - box.left) * W) / box.width;
      const t = t0 + ((x - L) / (W - L - R)) * span;
      let best = pts[0];
      for (const p of pts) if (Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
      const cx = X(best[0]);
      g.setAttribute("visibility", "visible");
      const cross = g.querySelector(".cross");
      cross.setAttribute("x1", cx);
      cross.setAttribute("x2", cx);
      const [dDot, uDot] = g.querySelectorAll(".hdot");
      dDot.setAttribute("cx", cx);
      dDot.setAttribute("cy", Y(best[1]));
      uDot.setAttribute("cx", cx);
      uDot.setAttribute("cy", Y(best[2]));
      tip.hidden = false;
      tip.innerHTML = `<b>${tl(best[0])}</b><span><i class="key dn"></i>↓ ${esc(fmtRate(best[1]))}</span><span><i class="key up"></i>↑ ${esc(fmtRate(best[2]))}</span>`;
      const px = (cx / W) * box.width;
      tip.style.left = `${Math.min(box.width - tip.offsetWidth - 4, Math.max(4, px + 10))}px`;
    };
    hit.addEventListener("pointermove", show);
    hit.addEventListener("pointerdown", show);
    hit.addEventListener("pointerleave", () => {
      g.setAttribute("visibility", "hidden");
      tip.hidden = true;
    });
  }

  connectedCallback() {
    if (!this._ro && window.ResizeObserver) {
      this._ro = new ResizeObserver(() => {
        const w = Math.round(this.getBoundingClientRect().width);
        // Ignore changes about the size of a scrollbar: fitting the map can make the page grow a scrollbar, which
        // narrows the card, which refits the map smaller, which removes the scrollbar... a redraw loop that
        // flickers the map and swallows clicks. A real resize still gets through once it passes this.
        if (w && (this._lastW == null || Math.abs(w - this._lastW) > 24)) {
          this._lastW = w;
          if (this._sites && (this._zoom == null || this._needsMeasure || window.innerWidth < PHONE_W !== !!this._phone)) {
            this._needsMeasure = false;
            this._render();
          }
        }
      });
      this._ro.observe(this);
    }
    if (this._hass && !this._timer) {
      this._fetch();
      this._timer = setInterval(() => this._fetch(), Math.max(10, this._config.refresh) * 1000);
    }
    if (this._hass && !this._rTimer) this._rTimer = setInterval(() => this._fetchRates(), 5000);
  }

  disconnectedCallback() {
    if (this._scrollWatch) {
      window.removeEventListener("scroll", this._scrollWatch, { capture: true });
      window.removeEventListener("resize", this._scrollWatch);
      this.shadowRoot?.removeEventListener("scroll", this._scrollWatch, { capture: true });
      this._scrollWatch = null;
    }
    clearInterval(this._timer);
    this._timer = null;
    clearInterval(this._rTimer);
    this._rTimer = null;
  }

  async _fetch() {
    if (!this._hass) return;
    try {
      const msg = { type: "ovcirrus/topology" };
      if (this._config.entry_id) msg.entry_id = this._config.entry_id;
      const res = await this._hass.callWS(msg);
      this._sites = (res.entries || []).flatMap((e) => e.sites.map((s) => ({
        ...s, entry: e.title, entry_id: s.entry_id || e.entry_id, port_names: e.port_names || {},
        ipam: e.ipam || {}, alerts_error: e.alerts_error || null, firewall: e.firewall || {}, unp_details: e.unp_details || [], ssids: e.ssids || [],
        alerts: (e.alerts || []).filter((a) => !a.site_id || !s.site_id || a.site_id === s.site_id),
      })));
      this._isAdmin = !!res.is_admin;
      this._integrationVersion = res.version || null;
      this._applyServerView(res.view || {});
      const cur = this._sites[this._siteIdx];
      if (cur && this._localOffsets) {
        // Drop local edits the server has confirmed.
        for (const [id, o] of Object.entries(this._localOffsets)) {
          const saved = cur.positions?.[id];
          if (saved && Math.abs(saved[0] - o[0]) < 1 && Math.abs(saved[1] - o[1]) < 1) delete this._localOffsets[id];
        }
      }
      this._types = res.types || {};
      this._error = this._sites.length ? null : "No OmniVista Cirrus data yet.";
      if (this._config.site && this._sites.length) {
        const i = this._sites.findIndex((s) => s.site_id === this._config.site || s.site_name === this._config.site);
        if (i >= 0) this._siteIdx = i;
      }
    } catch (err) {
      this._error = `Cannot load map: ${err.message || err}`;
    }
    if (this._editing || this._drag) return;
    // Don't redraw under someone using a dropdown or typing: that would close the list or drop the caret.
    // The new data is drawn as soon as they leave the field.
    if (this._userBusy()) {
      this._dirty = true;
      return;
    }
    this._render();
  }

  _userBusy() {
    const a = this.shadowRoot?.activeElement;
    return !!a && (a.tagName === "SELECT" || a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && !["checkbox", "radio", "button"].includes(a.type)));
  }

  // ---------- layout ----------
  _isCollapsed(node) {
    if (this._collapsed.has(node.id)) return this._collapsed.get(node.id);
    const allLeaf = node.groups.length && node.groups.every((g) => g.leaf);
    return allLeaf && !this._config.expand_clients;
  }

  _textWidth(text, font) {
    if (!this._ctx) this._ctx = document.createElement("canvas").getContext("2d");
    if (!this._family) this._family = getComputedStyle(this).fontFamily || "sans-serif";
    // font is "[weight] <size>px"; scale the size by the current text size setting
    const scaled = font.replace(/([\d.]+)px/, (_, n) => `${(Number(n) * FS).toFixed(2)}px`);
    this._ctx.font = `${scaled} ${this._family}`;
    return this._ctx.measureText(text || "").width;
  }

  _chipsWidth(link, max, key) {
    const all = [...(link.untagged || []), ...(link.tagged || [])];
    const open = VLAN_EXPANDED.has(key);
    const shown = open ? all : all.slice(0, max);
    let w = shown.reduce((a, v) => a + this._textWidth(String(v), "9.5px") + 10 + 3, 0);
    if (all.length > max) w += this._textWidth(open ? "less" : `+${all.length - max}`, "9.5px") + 10 + 3;
    return w;
  }

  // Space a child's link labels need to the right of its centre line, and how many rows they use.
  _labelExtent(c) {
    const link = c.link || {};
    const members = link.links || [];
    if (members.length > 1) {
      const offset = ((members.length - 1) / 2) * BUNDLE_STEP + 12;
      const widest = Math.max(
        ...members.map(
          (m, i) =>
            8 + 2 + 11 + this._textWidth(m.label, "600 10.5px") + this._textWidth(m.speed ? ` ${m.speed} ` : " ", "10.5px") +
            this._chipsWidth(m, 4, `${c.id}:${i}`) + (m.peer ? this._textWidth(` ${peerText(m.peer)} `, "10.5px") + 12 + (LINK_GRAPHS ? SPARK_W + 6 : 0) : 0)
        )
      );
      return { right: offset + widest, rows: members.length };
    }
    if (!link.label && !members.length) return { right: 0, rows: 0 };
    const extra = (link.rate ? this._textWidth(` ${wanText(link)} `, "10.5px") + 8 : members[0]?.peer ? this._textWidth(` ${peerText(members[0].peer)} `, "10.5px") + 12 : 0) +
      (LINK_GRAPHS && (link.rate || members[0]?.peer) ? SPARK_W + 6 : 0);
    const w = 8 + 2 + this._textWidth(`${link.label || ""} `, "10.5px") + (members[0] ? this._chipsWidth(members[0], 3, `${c.id}:0`) : 0) + extra;
    return { right: 8 + w, rows: 1 };
  }

  _chipWidth(n) {
    const ring = n.graphic?.type === "switch" ? Math.round(ringSize(n) * 1.1) : ringSize(n);
    const toggle = n.groups.some((g) => g.children.length) ? 30 : 0;
    const text = Math.max(this._textWidth(n.name, "600 13px"), this._textWidth(n.subtitle, "11px"));
    // padding 6+6, gap ring->text 10, a little slack for sub-pixel rounding
    // ring outer width = content + border (2px, or 3px for big devices); gap ring->text 10 (14 when big)
    const big = BIG_KINDS.has(n.kind);
    const outer = ring + (big ? 6 : 4);
    const gap = big ? 14 : 10;
    const max = MAX_CHIP_W * Math.max(1, FS) + Math.max(0, outer - 46); // allow for bigger rings
    return Math.round(Math.min(max, Math.max(CHIP_W, 12 + outer + gap + text + toggle + 10)));
  }

  _measure(node) {
    node._groups = node.groups.filter((g) => g.children.length);
    node._collapsed = node._groups.length > 0 && this._isCollapsed(node);
    if (!node._groups.length || node._collapsed) {
      node._gw = 0;
      node._w = node._cw;
      return;
    }
    let total = 0;
    node._stack = node._groups.every((g) => g.leaf);
    if (node._stack) {
      // Client boxes stack vertically under an AP with a trunk line on the left.
      node._groups.forEach((g) => this._measureGroup(g));
      node._gw = Math.max(...node._groups.map((g) => g._w)) + 2 * TRUNK;
      node._w = Math.max(node._cw, node._gw);
      return;
    }
    for (const g of node._groups) {
      this._measureGroup(g);
      total += g._w;
    }
    total += GAP_X * (node._groups.length - 1);
    // Groups sit side by side; if that is wider than the screen allows, put them under each other.
    node._groupRows = packRows(node._groups, (g) => g._w, this._wrapW);
    node._gw = Math.max(...node._groupRows.map((r) => rowWidth(r, (g) => g._w)));
    node._w = Math.max(node._cw, node._gw);
  }

  _measureGroup(g) {
    const n = g.children.length;
    if (g.leaf) {
      // Columns share the width of the widest client in the box so the grid stays aligned.
      g._colW = Math.max(...g.children.map((c) => c._cw));
      g._rowH = Math.max(...g.children.map((c) => c._ch || CHIP_H));
      const bandH = Math.round(18 * Math.max(0.85, FS));
      if (g.children.some((c) => c.kind === "wireless" && c.band)) {
        // Wireless clients: one section per frequency band, side by side, each labelled.
        const byBand = new Map();
        for (const c of g.children) {
          const key = bandLabel(c.band);
          if (!byBand.has(key)) byBand.set(key, []);
          byBand.get(key).push(c);
        }
        g._sections = [...byBand.entries()]
          .sort((a, b) => bandOrder(a[0]) - bandOrder(b[0]))
          .map(([label, kids]) => {
            const cols = Math.min(this._config.max_columns, kids.length);
            return { label, kids, cols, rows: Math.ceil(kids.length / cols), w: cols * g._colW + (cols - 1) * GAP_X };
          });
        // Fit the screen: take a column away from the widest band until the box fits (or every band has one).
        const sectionsW = () => g._sections.reduce((a, x) => a + x.w, 0) + BAND_GAP * (g._sections.length - 1);
        const limit = this._wrapW - 2 * PAD - 2 * TRUNK;
        while (sectionsW() > limit) {
          const widest = g._sections.filter((x) => x.cols > 1).sort((a, b) => b.cols - a.cols || b.kids.length - a.kids.length)[0];
          if (!widest) break;
          widest.cols -= 1;
          widest.rows = Math.ceil(widest.kids.length / widest.cols);
          widest.w = widest.cols * g._colW + (widest.cols - 1) * GAP_X;
        }
        g._rows = Math.max(...g._sections.map((x) => x.rows));
        g._bandH = bandH;
        const inner = sectionsW();
        g._w = inner + 2 * PAD;
      } else {
        g._sections = null;
        g._bandH = 0;
        g._cols = Math.min(this._config.max_columns, n);
        const limit = this._wrapW - 2 * PAD - 2 * TRUNK;
        while (g._cols > 1 && g._cols * g._colW + (g._cols - 1) * GAP_X > limit) g._cols -= 1;
        g._rows = Math.ceil(n / g._cols);
        g._w = g._cols * g._colW + (g._cols - 1) * GAP_X + 2 * PAD;
      }
      g._above = LABEL_H + PAD + g._bandH;
      g._h = g._above + g._rows * g._rowH + (g._rows - 1) * ROW_GAP + PAD;
    } else {
      let underW = 0; // clients of APs in this box open under the box, not beside the AP
      g.children.forEach((c) => {
        this._measure(c);
        const ext = this._labelExtent(c);
        c._labelRight = ext.right;
        c._labelRows = ext.rows;
        const under = c._stack && !c._collapsed && c._groups?.length;
        c._own = under ? c._cw : c._w;
        if (under) underW = Math.max(underW, c._gw);
        // Slot = the subtree, widened on the right if the link labels reach further.
        c._slot = Math.max(c._own, c._own / 2 + ext.right + 4);
      });
      g._rowsH = Math.max(0, ...g.children.map((c) => c._labelRows)) * LABEL_ROW;
      if (g._rowsH) g._rowsH += 6;
      // Devices sit in one row unless that would be wider than the screen allows: then balanced rows.
      g._lines = balancedRows(g.children, (c) => c._slot, this._wrapW - 2 * PAD);
      const inner = Math.max(...g._lines.map((r) => rowWidth(r, (c) => c._slot)));
      g._w = Math.max(inner + 2 * PAD, underW + PAD);
      g._h = LABEL_H + PAD + g._rowsH + Math.max(...g.children.map((c) => c._ch)) + PAD;
    }
  }

  // Offsets saved from dragging: a node moves together with everything placed under it.
  _off(id) {
    const o = this._offsets?.[id];
    return o ? [Number(o[0]) || 0, Number(o[1]) || 0] : [0, 0];
  }

  // Wrap a group box around wherever its devices (and their link labels) ended up.
  _wrap(g, above) {
    const kids = g.children;
    const left = Math.min(...kids.map((c) => c._x)) - PAD;
    const right =
      Math.max(...kids.map((c) => Math.max(c._x + (c._rw || c._cw), c._x + c._cw / 2 + (c._labelRight || 0)))) + PAD;
    const top = Math.min(...kids.map((c) => c._y)) - above;
    const bottom = Math.max(...kids.map((c) => c._y + (c._ch || CHIP_H))) + PAD;
    g._bx = left;
    g._x = left;
    g._y = top;
    g._bw = right - left;
    g._h = bottom - top;
  }

  _place(node, cx, y, out, ox = 0, oy = 0, defer = null) {
    const [dx, dy] = this._off(node.id);
    ox += dx;
    oy += dy;
    node._x = cx - node._cw / 2 + ox;
    node._y = y + oy;
    out.nodes.push(node);
    if (!node._groups.length || node._collapsed) return;
    if (node._stack && defer) {
      defer.push(node); // its clients go under the box it sits in, placed once the box is done
      return;
    }
    if (node._stack) {
      const trunkX = cx - node._gw / 2 + TRUNK / 2;
      let gy = y + node._ch + 36;
      for (const g of node._groups) {
        g._x = trunkX + TRUNK / 2 + ox;
        g._y = gy + oy;
        this._placeLeaves(g, g._y + (g._above || LABEL_H + PAD), out);
        this._wrap(g, g._above || LABEL_H + PAD);
        g._owner = null;
        out.groups.push(g);
        out.trunks.push({ node, g });
        gy += g._h + 34;
      }
      return;
    }
    let gy = y + node._ch + V_GAP;
    const above = []; // everything placed in earlier rows: links to later rows run down its left side
    for (const groupRow of node._groupRows || [node._groups]) {
    for (const g of groupRow) g._lane = above.length ? [...above] : null;
    const rowAbove = [...above];
    let x = cx - rowWidth(groupRow, (g) => g._w) / 2;
    const rowStart = [out.nodes.length, out.groups.length];
    for (const g of groupRow) {
      const above = g.leaf ? g._above || LABEL_H + PAD : LABEL_H + PAD + (g._rowsH || 0);
      const chipY = gy + above;
      out.groups.push(g);
      if (g.leaf) {
        g._x = x + ox;
        this._placeLeaves(g, chipY + oy, out);
        this._wrap(g, above);
        out.edges.push({ from: node, toGroup: g, label: "", status: "up", group: true });
      } else {
        let lineY = chipY;
        let prevLine = null;
        const deferred = [];
        const laneItems = [...rowAbove];
        (g._lines || [g.children]).forEach((line) => {
        if (prevLine) lineY = bottomOf(out, prevLine) - oy + ROW_GAP * 2 + (g._rowsH || 0);
        const lineStart = [out.nodes.length, out.groups.length];
        const lane = laneItems.length ? [...laneItems] : null;
        let cxs = x + PAD + (g._w - 2 * PAD - rowWidth(line, (c) => c._slot)) / 2;
        for (const c of line) {
          const ccx = cxs + (c._own ?? c._w) / 2;
          c._lane = lane; // in a wrapped row or a lower box: its link goes round the left of what is above
          c._box = g; // the box this device sits in (links to its children start from its centre)
          const before = deferred.length;
          this._place(c, ccx, lineY, out, ox, oy, deferred);
          if (deferred.length > before) c._under = true;
          const link = c.link || {};
          out.edges.push({
            from: node,
            to: c,
            gid: g.id,
            cid: c.id,
            label: link.label || "",
            status: link.status || "up",
            dashed: !!link.inferred,
            links: link.links || [],
            rate: link.rate || null,
            latency: link.latency ?? null,
          });
          cxs += c._slot + GAP_X;
        }
        const lineBottom = bottomOf(out, lineStart);
        for (const c of line) if (c._under) c._viaDy = lineBottom + 7 - c._y; // run under the row to the box edge
        prevLine = lineStart; // the next line goes under this one (and anything hanging off it)
        laneItems.push(...placedSince(out, lineStart));
        });
        this._wrap(g, above);
        // Expanded APs: their client boxes go under this box, one below the other, labelled with the AP.
        let sy = g._y + g._h + 24;
        for (const n of deferred) {
          n._under = false;
          for (const cg of n._groups) {
            cg._x = g._bx + 7 + TRUNK / 2;
            cg._y = sy;
            cg._owner = n;
            this._placeLeaves(cg, cg._y + (cg._above || LABEL_H + PAD), out);
            this._wrap(cg, cg._above || LABEL_H + PAD);
            out.groups.push(cg);
            out.trunks.push({ node: n, g: cg, below: n._viaDy });
            sy += cg._h + 16;
          }
        }
      }
      x += g._w + GAP_X;
    }
    gy = bottomOf(out, rowStart) - oy + V_GAP;
    above.push(...placedSince(out, rowStart));
    }
  }

  _placeLeaves(g, chipY, out) {
    if (g._sections) {
      g._bandMarks = [];
      g._seps = [];
      let x = g._x + PAD;
      g._sections.forEach((sec, si) => {
        g._bandMarks.push({ label: sec.label, count: sec.kids.length, x, y: chipY });
        sec.kids.forEach((c, i) => {
          const col = i % sec.cols;
          const row = Math.floor(i / sec.cols);
          c._x = x + col * (g._colW + GAP_X);
          c._rw = g._colW;
          c._y = chipY + g._bandH + row * ((g._rowH || CHIP_H) + ROW_GAP);
          c._groups = [];
          out.nodes.push(c);
        });
        x += sec.w;
        if (si < g._sections.length - 1) {
          g._seps.push({ x: x + BAND_GAP / 2 });
          x += BAND_GAP;
        }
      });
      return;
    }
    g._bandMarks = null;
    g._seps = null;
    g.children.forEach((c, i) => {
      const col = i % g._cols;
      const row = Math.floor(i / g._cols);
      const [dx, dy] = this._off(c.id); // wired clients can be moved on their own
      c._x = g._x + PAD + col * (g._colW + GAP_X) + dx;
      c._rw = g._colW;
      c._y = chipY + row * ((g._rowH || CHIP_H) + ROW_GAP) + dy;
      c._groups = [];
      out.nodes.push(c);
    });
  }

  // ---------- columns layout (left to right) ----------
  // Children shown for a node: none while it is collapsed, else every child of every group, in group order.
  // The first two columns (Internet and the gateway) are always there, so they are never collapsed. While a
  // VLAN is picked in the key, only devices and clients in that VLAN (and the devices leading to them) show.
  _colKids(n) {
    if (this._drillOn && n._depth > 0) return []; // phone: two columns, the device in focus and its children
    if (!n.groups.some((g) => g.children.length) || (n._depth >= 2 && this._isCollapsed(n))) return [];
    const all = n.groups.flatMap((g) => g.children.map((c) => ({ c, g })));
    const kids = VLAN_SELECTED === null ? all : all.filter(({ c }) => this._inVlan(c, VLAN_SELECTED));
    // Switches and APs first, then everything else; each part by name or by the port it is on.
    const name = (c) => String(c.name || c.mac || "").toLowerCase();
    const cmp = this._mapSort === "port"
      ? (a, b) => portKey(a.c) - portKey(b.c) || name(a.c).localeCompare(name(b.c))
      : (a, b) => name(a.c).localeCompare(name(b.c)) || portKey(a.c) - portKey(b.c);
    const infra = kids.filter(({ c }) => isInfraNode(c)).sort(cmp);
    const rest = kids.filter(({ c }) => !isInfraNode(c)).sort(cmp);
    if (infra.length && rest.length) rest[0] = { ...rest[0], sectionBreak: true };
    return [...infra, ...rest];
  }

  // In the VLAN: a client whose VLAN it is; a device whose link carries it, or with anything below it that is
  // in it (looked through collapsed devices too, so the path to a member stays on the map).
  _inVlan(n, id) {
    const memo = (this._vlanMemo ||= new Map());
    const key = `${n.id}|${id}`;
    if (memo.has(key)) return memo.get(key);
    let r;
    if (CLIENT_KINDS.has(n.kind)) r = n.vlan != null && String(n.vlan) === String(id);
    else
      r = (n.link?.links || []).some((m) => carries(m, id)) ||
        n.groups.some((g) => g.children.some((c) => this._inVlan(c, id)));
    memo.set(key, r);
    return r;
  }

  // A copy of the tree holding only what is in the VLAN (the devices leading to it are kept). Internet and the
  // gateway always stay.
  _vlanPrune(n, id) {
    const groups = n.groups
      .map((g) => ({ ...g, children: g.children.filter((c) => this._inVlan(c, id)).map((c) => this._vlanPrune(c, id)) }))
      .filter((g) => g.children.length);
    return { ...n, groups };
  }

  // The VLAN key: drawn under Internet (nothing else sits in the first column below it). Picking a VLAN shows
  // only what is in it; picking it again, or "Show all", brings everything back.
  _vlanKey(site, root) {
    const vlans = Object.entries(site.vlans || {});
    if (!vlans.length) return null;
    const x = root._x, y = root._y + (root._ch || CHIP_H) + 36;
    const w = Math.max(root._rw || root._cw, 200);
    const rowH = Math.round(26 * Math.max(1, FS));
    const rows = vlans
      .map(([id, v]) => {
        const on = String(VLAN_SELECTED) === id;
        return `<button class="vchip vkrow${on ? " on" : ""}${v.up ? "" : " down"}" data-vlan="${esc(id)}" style="--c:${vlanColor(id)}" title="${
          on ? "Show every VLAN again" : `Show only VLAN ${esc(id)}`
        }${v.up ? "" : " (down)"}"><i></i><b>${esc(id)}</b><span>${esc(v.name)}</span></button>`;
      })
      .join("");
    const clear = VLAN_SELECTED !== null ? `<button class="vchip vkrow clear" data-vlan="">Show all</button>` : "";
    const legend = `<div class="vklegend"><span><i class="solid"></i>untagged</span><span><i class="dash"></i>tagged</span></div>`;
    const html = `<div class="vkey" style="width:${w}px"><div class="vkhead">VLANs</div>${rows}${clear}${legend}</div>`;
    const h = 34 + rowH * (vlans.length + (clear ? 1 : 0)) + 26 + 20;
    return { html, x, y, bottom: y + h };
  }

  // Rows of link labels drawn above a device in the columns layout (one per physical link of a bundle).
  // Columns the user has shrunk to icons only (kept per browser).
  _colMins() {
    if (!this._colMinSet) {
      let v = [];
      try {
        v = JSON.parse(localStorage.getItem(COL_MIN_KEY) || "[]");
      } catch (e) {
        v = [];
      }
      this._colMinSet = new Set(Array.isArray(v) ? v.map(Number) : []);
    }
    return this._colMinSet;
  }

  _toggleColMin(d) {
    const s = this._colMins();
    s.has(d) ? s.delete(d) : s.add(d);
    try {
      localStorage.setItem(COL_MIN_KEY, JSON.stringify([...s]));
    } catch (e) {
      /* private mode: kept for this page only */
    }
    this._render();
  }

  // An icon-only device box: the ring, plus its expand toggle.
  _compactWidth(n) {
    const ring = n.graphic?.type === "switch" ? Math.round(ringSize(n) * 1.1) : ringSize(n);
    const outer = ring + (BIG_KINDS.has(n.kind) ? 6 : 4);
    const toggle = n.groups.some((g) => g.children.length) ? 30 : 0;
    return Math.round(12 + outer + toggle + 8);
  }

  _colLabelRows(n) {
    const link = n.link || {};
    const members = link.links || [];
    if (members.length > 1) return members.length;
    return link.label || members.length ? 1 : 0;
  }

  // Each device sits in the column for its depth (Internet, gateway, switches, APs, clients...). A device's
  // children stack top to bottom starting level with it; the next device in its column starts below the last
  // of them, so expanding an AP pushes the devices under it down (like AP4 under AP3's clients).
  _placeCols(root, out) {
    const colW = [];
    const mins = this._drillOn ? new Set([0]) : this._colMins();
    const visit = (n, d) => {
      n._groups = n.groups.filter((g) => g.children.length);
      n._collapsed = n._groups.length > 0 && this._isCollapsed(n);
      n._depth = d;
      n._box = null;
      n._lane = null;
      n._compact = mins.has(d);
      if (n._compact) n._cw = this._compactWidth(n);
      colW[d] = Math.max(colW[d] || 0, n._cw);
      for (const { c } of this._colKids(n)) visit(c, d + 1);
    };
    visit(root, 0);
    const colX = [];
    // After a shrunk column the curves need less room (its links carry just the port name).
    colW.forEach((w, d) => (colX[d] = d ? colX[d - 1] + colW[d - 1] + (mins.has(d - 1) ? COL_GAP_MIN : COL_GAP) : 20));
    // top: where this device's link labels start (its box sits below them). floor: the highest point its first
    // child's labels may use, so a first child's box lines up level with its parent's box (the labels go above,
    // into space nothing else uses) without reaching up into what was placed before.
    const place = (n, top, floor) => {
      n._x = colX[n._depth];
      n._y = Math.round(top + this._colLabelRows(n) * LABEL_ROW); // whole pixels keep icons and text sharp
      if (CLIENT_KINDS.has(n.kind)) n._rw = colW[n._depth]; // clients in a column share one width
      out.nodes.push(n);
      let bottom = n._y + (n._ch || CHIP_H);
      const kids = this._colKids(n);
      let y = null;
      kids.forEach(({ c, g, sectionBreak }, i) => {
        const first = y === null;
        if (sectionBreak && !first) y += 3 * ROW_GAP; // a clear gap between switches/APs and the other devices
        // A first child sits level with its parent: centres on one line, its labels in the space above.
        if (first) y = Math.max(floor, n._y + ((n._ch || CHIP_H) - (c._ch || CHIP_H)) / 2 - this._colLabelRows(c) * LABEL_ROW);
        const b = place(c, y, first ? floor : y);
        const link = c.link || {};
        out.edges.push({
          slot: i,
          slots: kids.length,
          from: n,
          to: c,
          gid: g.id,
          cid: c.id,
          label: link.label || "",
          status: link.status || "up",
          dashed: !!link.inferred,
          links: link.links || [],
          rate: link.rate || null,
          latency: link.latency ?? null,
        });
        y = b + (g.leaf ? ROW_GAP : 2 * ROW_GAP);
        bottom = Math.max(bottom, b);
      });
      return bottom;
    };
    // The top row (root and each first child) shares one centre line, set low enough for its tallest label stack.
    let mid = 0;
    for (let n = root; n; n = this._colKids(n)[0]?.c) mid = Math.max(mid, this._colLabelRows(n) * LABEL_ROW + (n._ch || CHIP_H) / 2);
    place(root, COL_TOP + 20 + mid - (root._ch || CHIP_H) / 2, COL_TOP + 20);
    // Fit scales to the columns that are always shown (Internet, gateway, switches: nothing has to be opened to
    // see them). Opening any device, a switch as much as an AP, adds columns that scroll into view instead of
    // shrinking the whole map. The width runs to the end of the last such column, plus room for its toggle.
    let dev = 0;
    for (const n of out.nodes) if (!CLIENT_KINDS.has(n.kind)) dev = Math.max(dev, n._depth);
    dev = Math.min(dev, FIT_DEPTH);
    this._colFitW = colX[dev] + colW[dev] + 60;
  }

  // The VLANs a columns-layout link carries, each drawn as its own line: untagged first (solid), then tagged
  // (dashed). A client's link has no port data, so it carries the client's own VLAN.
  _colVlans(e) {
    const seen = new Map();
    for (const m of e.links || []) {
      for (const v of m.untagged || []) if (!seen.has(String(v))) seen.set(String(v), { id: v, tagged: false, m });
      for (const v of m.tagged || []) if (!seen.has(String(v))) seen.set(String(v), { id: v, tagged: true, m });
    }
    if (!seen.size && e.to.vlan != null && e.to.vlan !== "") seen.set(String(e.to.vlan), { id: e.to.vlan, tagged: false, m: null });
    return [...seen.values()];
  }

  // A columns-layout link: a left-to-right S-curve from the parent's right side to the child's left side, split
  // into one coloured line per VLAN. The lines stay parallel through the bend: each is shifted across the
  // ribbon at both ends and along it in the middle, on the side matching the direction of travel.
  _colEdge(e, labels, sv, lineCls) {
    const f = e.from, t = e.to;
    // Links to devices leave from evenly spaced points down the parent's right side (in child order), so their
    // VLAN ribbons start apart. Links to clients are single lines, so they all fan out from one point level with
    // the parent's centre, marked with a dot.
    const fh = f._ch || CHIP_H;
    const fan = CLIENT_KINDS.has(t.kind);
    const x1 = f._x + (f._rw || f._cw), y1 = f._y + (!fan && e.slots > 1 ? (fh * (e.slot + 1)) / (e.slots + 1) : fh / 2);
    const x2 = t._x, y2 = t._y + (t._ch || CHIP_H) / 2;
    const mx = (x1 + x2) / 2;
    const dir = Math.sign(y2 - y1) || 0;
    const r = (v) => Math.round(v * 10) / 10;
    const members = e.links?.length ? e.links : [];
    // Labels sit above the child, one row per physical link, as in the tree layout.
    const rows = members.length > 1 ? members : [members[0] || null];
    if (e.label || members.length) {
      rows.forEach((m, i) => {
        const key = `${e.cid}:${i}`;
        const y = t._y - LABEL_ROW * (rows.length - i) - 2;
        const html = t._compact
          ? `<span title="${esc(m?.label || e.label)}">${esc(m?.label || e.label)}</span>`
          : members.length > 1
          ? `<b>${esc(m.label)}</b>${m.speed ? ` ${esc(m.speed)}` : ""} ${vlanChips(m, 4, key)}${peerHtml(m.peer)}`
          : `${esc(e.label)} ${m ? vlanChips(m, 3, key) : ""}${m?.peer ? peerHtml(m.peer) : ""}${
              e.rate
                ? ` <span class="rate ${linkLoad(e.rate.rx, e.rate.tx, e.rate.speed)}" title="WAN port ${esc(e.label)}: download ${esc(fmtRate(e.rate.rx))}, upload ${esc(fmtRate(e.rate.tx))}${e.latency !== null ? `, latency ${Math.round(e.latency)} ms` : ""}">${esc(wanText(e))}</span>${
                    LINK_GRAPHS && e.rate.port ? `<span class="lspark" data-port="${esc(e.rate.port)}">${sparkSvg(ratePoints("30m", e.rate.port))}</span>` : ""
                  }`
                : ""
            }`;
        labels.push({ gid: e.gid, x: t._x + 4, y, html, open: VLAN_EXPANDED.has(key), dim: sv !== null && !(m && carries(m, sv)) });
      });
    }
    const vlans = this._colVlans(e);
    const curve = (k) =>
      `M${r(x1)},${r(y1 + k)} C${r(mx - dir * k)},${r(y1 + k)} ${r(mx - dir * k)},${r(y2 + k)} ${r(x2)},${r(y2 + k)}`;
    // The fan's dot is drawn once per parent (with its first client line), on top of the lines.
    const dots = (this._fanDots ||= new Set());
    const dot = fan && !dots.has(f.id) ? (dots.add(f.id), `<circle class="fandot" cx="${r(x1)}" cy="${r(y1)}" r="3.5"/>`) : "";
    // A client with link stats gets a wide invisible line over its own, which shows the hover card.
    const hit = linkInfo(t) ? `<path class="hit" data-hc="${esc(t.id)}" d="${curve(0)}"/>` : "";
    if (!vlans.length) return `<path class="${lineCls(e.status, members[0])}" d="${curve(0)}"/>${dot}${hit}`;
    const n = vlans.length;
    return vlans
      .map((v, i) => {
        const k = (i - (n - 1) / 2) * VLAN_LINE_GAP;
        const on = sv !== null && String(v.id) === String(sv);
        const cls = ["edge", "member", e.status === "down" || v.m?.status === "down" ? "down" : "", v.tagged || e.dashed ? "dashed" : "", on ? "hl" : "", sv !== null && !on ? "dim" : ""].join(" ");
        const name = VLAN_NAMES[v.id] ? ` ${VLAN_NAMES[v.id]}` : "";
        // Each line starts its dashes at a different point, so the dashes of a bundle never line up in stripes.
        return `<path class="${cls}" style="--c:${vlanColor(v.id)};stroke-dashoffset:${(i * 3) % 10}" d="${curve(k)}"><title>VLAN ${esc(v.id)}${esc(name)} (${v.tagged ? "tagged" : "untagged"})</title></path>`;
      })
      .join("") + dot + hit;
  }

  // A button over each column of the columns layout that shrinks it to icons only (or back).
  // Phone: the device in focus (and the path to it from Internet). Defaults to where the network first branches
  // (past Internet, the router and a lone switch), and falls back there when the focus has gone or has nothing below.
  _drillNode(root) {
    const hasKids = (n) => n.groups.some((g) => g.children.length);
    let path = null;
    const find = (n, trail) => {
      if (n.id === this._drill) return (path = [...trail, n]), true;
      return n.groups.some((g) => g.children.some((c) => find(c, [...trail, n])));
    };
    if (this._drill == null || !find(root, []) || !hasKids(path[path.length - 1])) {
      path = [root];
      for (;;) {
        const kids = path[path.length - 1].groups.flatMap((g) => g.children);
        if (kids.length !== 1 || !hasKids(kids[0])) break;
        path.push(kids[0]);
      }
      this._drill = path[path.length - 1].id;
    }
    this._drillPath = path;
    return path[path.length - 1];
  }

  _crumbs() {
    const p = this._drillPath || [];
    return `<div class="crumbs">${p
      .map((n, i) =>
        i === p.length - 1
          ? `<button class="crumb cur${this._selected === n.id ? " on" : ""}" data-crumbsel="${esc(n.id)}" title="Details">${esc(n.name)}<ha-icon icon="mdi:information-outline"></ha-icon></button>`
          : `<button class="crumb" data-crumb="${esc(n.id)}">${esc(n.name)}</button><span class="crsep">›</span>`
      )
      .join("")}</div>`;
  }

  _goDrill(id) {
    this._drill = id;
    this._phoneZoom = null; // fit the new pair of columns
    this._selected = null;
    this._drillMoved = true; // start the new view at its top left
    this._render();
  }

  _colButtons(out) {
    if (this._drillOn) return "";
    const xs = new Map();
    for (const n of out.nodes) {
      const prev = xs.get(n._depth);
      if (!prev || n._x < prev.x) xs.set(n._depth, { x: n._x, w: n._rw || n._cw });
    }
    const mins = this._colMins();
    const top = 6; // above the first row of link labels (the layout starts COL_TOP lower)
    return [...xs.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([d, c]) => {
        const on = mins.has(d);
        return `<button class="colmin${on ? " on" : ""}" data-colmin="${d}" style="left:${c.x}px;top:${top}px"
          title="${on ? "Show this column in full" : "Shrink this column to icons, to make room on the right"}">${on ? "▸" : "◂"}</button>`;
      })
      .join("");
  }

  // After placement: shift everything into view and resolve edge end points.
  _finalize(out) {
    const xs = [...out.nodes.map((n) => n._x), ...out.groups.map((g) => g._bx)];
    const ys = [...out.nodes.map((n) => n._y), ...out.groups.map((g) => g._y)];
    // Shift in whole grid steps so devices snapped to the grid stay on it.
    const g = this._grid || 20;
    const sx = Math.max(0, Math.ceil((20 - Math.min(...xs)) / g) * g);
    const sy = Math.max(0, Math.ceil((20 - Math.min(...ys)) / g) * g);
    if (sx || sy) {
      out.nodes.forEach((n) => ((n._x += sx), (n._y += sy)));
      out.groups.forEach((g) => {
        g._bx += sx;
        g._x += sx;
        g._y += sy;
        (g._bandMarks || []).forEach((m) => ((m.x += sx), (m.y += sy)));
        (g._seps || []).forEach((m) => (m.x += sx));
      });
    }
    for (const e of out.edges) {
      if (e.toGroup) {
        e.toX = e.toGroup._bx + PAD + 40;
        e.toY = e.toGroup._y;
      } else {
        e.toX = e.to._x + e.to._cw / 2;
        e.toY = e.to._y;
      }
    }
    out.trunks = out.trunks.map(({ node, g, below }) => {
      if (below == null) return { x1: node._x + 6, y1: node._y + node._ch / 2, tx: g._bx - TRUNK / 2, ty: g._y + 2, x2: g._bx };
      // From the bottom of the AP's ring, under its row, down the inside edge of the box to its client box.
      const ring = ringSize(node) + 6;
      return {
        via: true, x1: node._x + 6 + ring / 2, y1: node._y + node._ch / 2 + ring / 2, vy: node._y + below,
        tx: g._bx - TRUNK / 2, ty: g._y + 2, x2: g._bx,
      };
    });
    out.maxX = Math.max(...out.nodes.map((n) => n._x + (n._rw || n._cw)), ...out.groups.map((g) => g._bx + g._bw));
    out.maxY = Math.max(...out.nodes.map((n) => n._y + (n._ch || CHIP_H)), ...out.groups.map((g) => g._y + g._h));
  }

  /** Keep the details / edit panel at the top of what's on screen: measure where it actually is and move it by the
   *  difference, whatever scrolled (the page, HA's view, the card). Runs after each draw, once the draw has settled,
   *  and on any scroll, so a scroll that happens after the panel opens can't leave it off screen. */
  _placePanel() {
    const panelEl = this.shadowRoot?.querySelector(".panel");
    if (!panelEl || this.hasAttribute("phone")) return;
    const card = panelEl.offsetParent;
    if (!card) return;
    panelEl.style.maxHeight = `min(70%, ${Math.max(240, window.innerHeight - 96)}px)`;
    const cur = parseFloat(panelEl.style.top) || 58;
    const want = Math.max(8, card.getBoundingClientRect().top + 58);
    const room = Math.max(card.clientHeight, card.scrollHeight) - panelEl.offsetHeight - 8;
    const top = Math.max(58, Math.min(Math.round(cur + want - panelEl.getBoundingClientRect().top), room));
    if (Math.abs(top - cur) > 1 || !panelEl.style.top) panelEl.style.top = `${top}px`;
  }

  _panelKeyNow() {
    return `${this._form ? "form:" : ""}${this._selected}`;
  }

  /** Put the panel's own scroll back where the user left it (same panel), once its contents have laid out. */
  _restorePanelScroll() {
    const p = this.shadowRoot?.querySelector(".panel");
    const saved = this._panelScroll;
    if (!p || !saved || saved.key !== this._panelKeyNow()) return;
    if (Math.abs(p.scrollTop - saved.top) > 1) p.scrollTop = saved.top;
  }

  _watchScroll() {
    if (this._scrollWatch) return;
    let queued = false;
    this._scrollWatch = (ev) => {
      const t = ev?.target;
      if (t?.classList?.contains("panel") && performance.now() > (this._panelQuietUntil || 0))
        this._panelScroll = { key: this._panelKeyNow(), top: t.scrollTop };
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; this._placePanel(); });
    };
    window.addEventListener("scroll", this._scrollWatch, { capture: true, passive: true });
    this.shadowRoot.addEventListener("scroll", this._scrollWatch, { capture: true, passive: true });
    window.addEventListener("resize", this._scrollWatch, { passive: true });
  }

  // ---------- render ----------
  _render() {
    this._watchScroll();
    const cfg = this._config;
    const site = this._sites?.[this._siteIdx];
    const prevVp = this.shadowRoot.querySelector(".viewport");
    const scroll = prevVp ? [prevVp.scrollLeft, prevVp.scrollTop] : null;
    // Keep the open details panel (and View menu) where it was scrolled to when the same one is redrawn,
    // e.g. after picking a chart range or port.
    const prevPanel = this.shadowRoot.querySelector(".panel");
    const panelScroll = prevPanel && this._panelFor === this._selected ? prevPanel.scrollTop : 0;
    const prevMenu = this.shadowRoot.querySelector(".viewmenu");
    const menuScroll = prevMenu ? prevMenu.scrollTop : 0;
    // The page itself (HA's view / panel) scrolls outside the card: redrawing the card briefly changes its height,
    // which makes that scroll jump. Remember where every scrolled ancestor was and put it back afterwards.
    const outer = [];
    for (let el = this; el; ) {
      el = el.parentElement || el.getRootNode?.().host || null;
      if (el && el.scrollTop > 0) outer.push([el, el.scrollTop]);
    }
    const docTop = document.scrollingElement?.scrollTop || 0;
    // Put focus (and the caret) back in the same field after the redraw.
    const act = this.shadowRoot.activeElement;
    const actKey = act && [...act.attributes].find((a) => a.name.startsWith("data-") || a.name === "id");
    const actSel = actKey ? `${act.tagName.toLowerCase()}[${actKey.name}${actKey.value ? `="${CSS.escape(actKey.value)}"` : ""}]` : null;
    const caret = act && typeof act.selectionStart === "number" ? [act.selectionStart, act.selectionEnd] : null;
    const keepH = Math.round(this.getBoundingClientRect().height) || 0;
    if (keepH) this.style.minHeight = `${keepH}px`;

    let body = "";
    let W = 0;
    let H = 0;
    // Phone layout follows the screen, not the card: a narrow card in a desktop dashboard column keeps the full map.
    this._phone = cfg.phone_layout !== false && window.innerWidth > 0 && window.innerWidth < PHONE_W;
    this.toggleAttribute("phone", this._phone);
    this._drillOn = this._phone;
    if (this._phone) this._editLayout = false; // nothing to drag in the phone layout
    if (site) {
      const root = site.root;
      applyFontScale(textFs(this._tp));
      VLAN_NAMES = Object.fromEntries(Object.entries(site.vlans || {}).map(([k, v]) => [k, v.name]));
      VLAN_COLORS = Object.fromEntries(Object.keys(site.vlans || {}).map((k, i) => [k, VLAN_PALETTE[i % VLAN_PALETTE.length]]));
      if (this._vlan != null && !(String(this._vlan) in (site.vlans || {}))) this._vlan = null;
      VLAN_SELECTED = this._vlan ?? null;
      const tests = speedInfo(this._hass, cfg, root.wan);
      this._speed = tests;
      if (tests.length) {
        root.subtitle = speedText(tests[0]);
        const gw = root.groups[0]?.children?.[0];
        if (gw && !gw.link?.rate) gw.link = { ...(gw.link || {}), label: speedText(tests[0]), status: root.status === "offline" ? "down" : "up" };
      }
      this._index = new Map();
      const walk = (n) => {
        this._index.set(n.id, n);
        n.groups.forEach((g) => g.children.forEach(walk));
      };
      walk(root);
      DEVICE_SCALE = SIZE_BASE * (this._ds || DS_DEFAULT);
      CLIENT_SCALE = SIZE_BASE * (this._cs || CS_DEFAULT);
      for (const n of this._index.values()) {
        n._ch = chipH(n);
        n._cw = this._chipWidth(n);
        n._rw = null;
      }
      VLAN_EXPANDED = this._vmore || (this._vmore = new Set());
      LINK_GRAPHS = !!this._linkGraphs;
      const availW = (prevVp?.clientWidth || this.getBoundingClientRect().width || 800) - 4;
      // In fit mode wide rows wrap so the map fits at MIN_FIT or larger; a chosen zoom wraps to the same width
      // so the layout does not jump when zooming.
      this._wrapW = cfg.wrap === false ? Infinity : Math.max(700, availW / MIN_FIT - 40);
      const cols = this._layout === "columns" || this._phone;
      const out = { nodes: [], groups: [], edges: [], trunks: [], maxY: 0 };
      let vkey = null;
      if (cols) {
        // Left-to-right columns; saved drag positions belong to the tree layout and are not used here.
        this._vlanMemo = new Map(); // membership is worked out afresh from each update's data
        this._fanDots = new Set();
        this._placeCols(this._drillOn ? this._drillNode(root) : root, out);
        this._finalize(out);
        W = out.maxX + 40;
        // Phone: the VLAN chips sit above the map instead of the key on it.
        vkey = this._drillOn ? null : this._vlanKey(site, root);
        if (vkey) out.maxY = Math.max(out.maxY, vkey.bottom);
      } else {
        // Picking a VLAN shows only what is in it, as in the vertical tree: the tree is laid out from a pruned
        // copy, and each copy's position is handed back to its device so the rest of the card finds it.
        this._vlanMemo = new Map();
        const tree = VLAN_SELECTED === null ? root : this._vlanPrune(root, VLAN_SELECTED);
        this._measure(tree);
        if (!this._drag) this._offsets = { ...(site.positions || {}), ...(this._localOffsets || {}) };
        this._place(tree, tree._w / 2 + 20, 20, out);
        this._finalize(out);
        if (tree !== root)
          for (const c of out.nodes) {
            const orig = this._index.get(c.id);
            if (orig && orig !== c) for (const k of Object.keys(c)) if (k[0] === "_" && k !== "_groups") orig[k] = c[k];
          }
        root._w = tree._w;
        W = Math.max(root._w + 40, out.maxX + 40);
      }
      H = out.maxY + 30;

      const labels = [];
      const sv = VLAN_SELECTED;
      const edges = out.edges
        .map((e) => {
          const x1 = e.from._x + e.from._cw / 2;
          const y1 = e.from._y + e.from._ch;
          const x2 = e.toX;
          const y2 = e.toY;
          const my = (y1 + y2) / 2;
          const members = e.links?.length ? e.links : null;
          const lineCls = (st, m) => {
            const hl = sv !== null && m && carries(m, sv);
            const dim = sv !== null && !hl;
            return [`edge`, st === "down" ? "down" : "", e.dashed ? "dashed" : "", hl ? "hl" : "", dim ? "dim" : ""].join(" ");
          };
          if (cols) return this._colEdge(e, labels, sv, lineCls);
          if (members && members.length > 1) {
            // Split a bundle of parallel links into separate lines, each with its own label.
            // Each line ends at the centre of its port label (the label is opaque and drawn above the
            // lines, so the line meets its edge), entering from the side the parent is on. It leaves the
            // parent from the bottom, top or side facing the labels, so it never runs across a device.
            const n = members.length;
            const step = BUNDLE_STEP;
            // Lines leave from the centre of the parent's box (its own chip if it has no box).
            const p = e.from;
            const b = p._box && p._box._bw ? { x: p._box._bx, y: p._box._y, w: p._box._bw, h: p._box._h } : null;
            const px = b ? b.x : p._x, py = b ? b.y : p._y;
            const pw = b ? b.w : p._rw || p._cw, ph = b ? b.h : p._ch || CHIP_H;
            const pcx = px + pw / 2, pcy = py + ph / 2;
            const lx = x2 + ((n - 1) / 2) * step + 12;
            const rowH = 17 * FS;
            const rows = members.map((m, i) => {
              const key = `${e.cid}:${i}`;
              const w = 10 + 8 + 3 + this._textWidth(m.label, "600 10.5px") +
                this._textWidth(m.speed ? ` ${m.speed} ` : " ", "10.5px") + this._chipsWidth(m, 4, key) +
                (m.peer ? this._textWidth(` ${peerText(m.peer)} `, "10.5px") + 12 + (LINK_GRAPHS ? SPARK_W + 6 : 0) : 0);
              const y = y2 - LABEL_ROW * (n - i) - 4;
              return { m, key, y, cx: lx + w / 2, cy: y + rowH / 2, left: lx, right: lx + w };
            });
            // The bundle runs as one ribbon from the parent's block to the child's block: each line keeps
            // the same offset across the ribbon (measured to the right of the direction of travel) from end to end,
            // so the lines stay parallel and never cross however the blocks are arranged. Port labels stay inside
            // the child's block, matched to their line by colour.
            const c = e.to;
            const cb = c._box;
            const alone = cb && cb.children?.length === 1;
            const T = cb && cb._bw
              ? alone
                ? { x: cb._bx, y: cb._y, w: cb._bw, h: cb._h }
                : { x: c._x, y: cb._y, w: c._rw || c._cw, h: cb._h }
              : { x: c._x, y: c._y, w: c._rw || c._cw, h: c._ch || CHIP_H };
            const tcx = T.x + T.w / 2, tcy = T.y + T.h / 2;
            let d1, S, E;
            if (T.y > py + ph + 16) {
              d1 = [0, 1]; S = [pcx, py + ph]; E = [tcx, T.y];
            } else if (T.y + T.h < py - 16) {
              d1 = [0, -1]; S = [pcx, py]; E = [tcx, T.y + T.h];
            } else if (tcx >= pcx) {
              d1 = [1, 0]; S = [px + pw, pcy]; E = [T.x, tcy];
            } else {
              d1 = [-1, 0]; S = [px, pcy]; E = [T.x + T.w, tcy];
            }
            // Where the two blocks overlap enough (one above the other, or side by side), run the ribbon straight
            // across the shared part instead of bending it into the gap.
            const ribbon = (n - 1) * LABEL_ROW;
            const axis = d1[0] ? 1 : 0; // the coordinate across the ribbon: x for vertical runs, y for sideways
            const lo = axis ? Math.max(py, T.y) : Math.max(px, T.x);
            const hi = axis ? Math.min(py + ph, T.y + T.h) : Math.min(px + pw, T.x + T.w);
            if (hi - lo >= ribbon + 24) {
              const want = ((axis ? pcy : pcx) + (axis ? tcy : tcx)) / 2;
              const at = Math.min(hi - ribbon / 2 - 12, Math.max(lo + ribbon / 2 + 12, want));
              S[axis] = at;
              E[axis] = at;
            }
            const d2 = d1; // leave one block and enter the other square on, in the same direction
            const nrm = [-d1[1], d1[0]]; // right-hand normal (screen y points down)
            const sgn = d1[1] > 0 || d1[0] < 0 ? 1 : -1; // first port on the left going down, on top going sideways
            const gap = LABEL_ROW;
            const span = Math.abs(d1[0] ? E[0] - S[0] : E[1] - S[1]);
            const h = Math.max(24, span / 2);
            const r = (v) => Math.round(v * 10) / 10;
            return rows
              .map(({ m, key, y }, i) => {
                const color = sv !== null && carries(m, sv) ? vlanColor(sv) : vlanColor(m.untagged?.[0]);
                labels.push({
                  gid: e.gid,
                  x: lx,
                  y,
                  html: `<i class="sw" style="background:${color}"></i><b>${esc(m.label)}</b>${m.speed ? ` ${esc(m.speed)}` : ""} ${vlanChips(m, 4, key)}${peerHtml(m.peer)}`,
                  open: VLAN_EXPANDED.has(key),
                  dim: sv !== null && !carries(m, sv),
                });
                const k = sgn * ((n - 1) / 2 - i) * gap;
                const sx = S[0] + k * nrm[0], sy = S[1] + k * nrm[1];
                const ex = E[0] + k * nrm[0], ey = E[1] + k * nrm[1];
                return `<path class="${lineCls(m.status, m)} member" style="--c:${color}" d="M${r(sx)},${r(sy)} C${r(sx + d1[0] * h)},${r(sy + d1[1] * h)} ${r(ex - d2[0] * h)},${r(ey - d2[1] * h)} ${r(ex)},${r(ey)}"/>`;
              })
              .join("");
          }
          const m = members?.[0];
          if (e.label || m) {
            labels.push({
              gid: e.gid,
              x: x2 + 8,
              y: y2 - LABEL_ROW - 3,
              html: `${esc(e.label)} ${m ? vlanChips(m, 3, `${e.cid}:0`) : ""}${m?.peer ? peerHtml(m.peer) : ""}${
                e.rate
                  ? ` <span class="rate ${linkLoad(e.rate.rx, e.rate.tx, e.rate.speed)}" title="WAN port ${esc(e.label)}: download ${esc(fmtRate(e.rate.rx))}, upload ${esc(fmtRate(e.rate.tx))}${e.latency !== null ? `, latency ${Math.round(e.latency)} ms` : ""}">${esc(wanText(e))}</span>${
                      LINK_GRAPHS && e.rate.port ? `<span class="lspark" data-port="${esc(e.rate.port)}">${sparkSvg(ratePoints("30m", e.rate.port))}</span>` : ""
                    }`
                  : ""
              }`,
              open: VLAN_EXPANDED.has(`${e.cid}:0`),
              dim: sv !== null && !(m && carries(m, sv)),
            });
          }
          const style = sv !== null && m && carries(m, sv) ? ` style="--c:${vlanColor(sv)}"` : "";
          const lane = e.toGroup ? e.toGroup._lane : e.to?._lane;
          const tx = lane?.length ? Math.min(...lane.map((b) => (b._bx ?? b._x))) - 12 : 0;
          const ty = lane?.length ? Math.min(...lane.map((b) => b._y)) - 8 : 0;
          const bus = e.toGroup ? y2 - 10 : y2 - LABEL_ROW - 10, k = 6;
          // Only detour when what was above it still is: once it is dragged level with or above those devices,
          // or to their left, the direct curve is the right link.
          if (lane?.length && ty + 2 * k < bus && y1 < ty && tx < Math.min(x1, x2)) {
            // Devices are above it (a wrapped row or a lower box): go down the left of them, then along above it.
            return `<path class="${lineCls(e.status, m)}"${style} d="M${x1},${y1} C${x1},${(y1 + ty) / 2} ${tx},${(y1 + ty) / 2} ${tx},${ty + k} V${bus - k} Q${tx},${bus} ${tx + k},${bus} H${x2 - k} Q${x2},${bus} ${x2},${bus + k} V${y2}"/>`;
          }
          // Placed beside its switch rather than below it (dragged there): leave from the side facing it, run up
          // or down a gutter just short of it, then over the top into it, where its port label sits.
          const tb = e.toGroup ? { l: e.toGroup._bx, r: e.toGroup._bx + e.toGroup._w } : { l: e.to._x, r: e.to._x + e.to._cw };
          const fl = e.from._x, fr = e.from._x + e.from._cw;
          const right = tb.l > fr + 40, left = tb.r < fl - 40;
          if (bus < y1 + 10 && (right || left)) {
            const sx = right ? fr + 6 : fl - 6, sy = e.from._y + e.from._ch / 2;
            const gx = right ? Math.max(sx + 2 * k, tb.l - 16) : Math.min(sx - 2 * k, tb.r + 16);
            const dir = right ? 1 : -1, up = bus < sy ? -1 : 1, toward = x2 > gx ? 1 : -1;
            return `<path class="${lineCls(e.status, m)}"${style} d="M${sx},${sy} H${gx - dir * k} Q${gx},${sy} ${gx},${sy + up * k} V${bus - up * k} Q${gx},${bus} ${gx + toward * k},${bus} H${x2 - toward * k} Q${x2},${bus} ${x2},${bus + k} V${y2}"/>`;
          }
          return `<path class="${lineCls(e.status, m)}"${style} d="M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}"/>`;
        })
        .join("") +
        out.trunks
          .map((t) =>
            t.via
              ? `<path class="edge" d="M${t.x1},${t.y1} V${t.vy - 6} Q${t.x1},${t.vy} ${t.x1 - 6},${t.vy} H${t.tx + 6} Q${t.tx},${t.vy} ${t.tx},${t.vy + 6} V${t.ty - 8} Q${t.tx},${t.ty} ${t.tx + 8},${t.ty} H${t.x2}"/>`
              : `<path class="edge" d="M${t.x1},${t.y1} H${t.tx + 8} Q${t.tx},${t.y1} ${t.tx},${t.y1 + 8} V${t.ty - 8} Q${t.tx},${t.ty} ${t.tx + 8},${t.ty} H${t.x2}"/>`
          )
          .join("");

      const groups = out.groups
        .map(
          (g) => `<div class="group" data-gid="${esc(g.id)}" style="left:${g._bx}px;top:${g._y}px;width:${g._bw}px;height:${g._h}px">
            <div class="glabel"><ha-icon icon="${esc(g.icon)}"></ha-icon><span>${g._owner ? `<b>${esc(g._owner.name)}</b> · ` : ""}${esc(g.label)}</span></div>${(g._bandMarks || [])
              .map((m) => `<div class="band" style="left:${m.x - g._bx}px;top:${m.y - g._y}px">${esc(m.label)} <span>(${m.count})</span></div>`)
              .join("")}${(g._seps || [])
              .map((m) => `<div class="bandsep" style="left:${m.x - g._bx}px;top:${LABEL_H + PAD - 2}px;bottom:${PAD - 2}px"></div>`)
              .join("")}</div>`
        )
        .join("");

      const nodes = out.nodes
        .map((n) => {
          // Internet and the gateway are always shown expanded in the columns layout: no toggle on them.
          const hasKids = n.groups.some((g) => g.children.length) && (this._drillOn ? n._depth === 1 : !(cols && n._depth < 2));
          const toggle = hasKids && this._drillOn
            ? `<button class="toggle drill" title="Open">›</button>`
            : hasKids
            ? `<button class="toggle" data-toggle="${esc(n.id)}" title="${n._collapsed ? "Expand" : "Collapse"}">${n._collapsed ? "+" : "−"}</button>`
            : "";
          const badge =
            (n.badge ? `<span class="badge">${n.badge}</span>` : "") +
            (n.logo ? `<img class="logo" src="${esc(n.logo)}" alt="" loading="lazy">` : "") +
            (n.is_new ? `<span class="new">NEW</span>` : "") +
            (n.alert ? `<span class="alertdot ${esc(n.alert)}" title="${esc((n.unifi?.alerts || []).map((a) => a.text).join(", "))}">!</span>` : "");
          const sel =
            (this._editLayout && DRAGGABLE.has(n.kind) ? " draggable" : "") +
            (this._drag?.id === n.id && this._drag.moved ? " dragging" : "") +
            (this._selected === n.id ? " selected" : "") +
            // Columns: the VLAN key already hides what is not in the VLAN, so nothing left is dimmed.
            (sv !== null && n.vlan && !cols ? (String(n.vlan) === String(sv) ? " vmatch" : " dim") : "") +
            (this._unp != null && UNP_KINDS.has(n.kind) ? (n.unp === this._unp ? " vmatch" : " dim") : "");
          const big = BIG_KINDS.has(n.kind) ? " big" : "";
          const square = n.graphic?.type === "switch" ? " square" : ""; // rounded-square icon (switches)
          const client = CLIENT_KINDS.has(n.kind) ? " client" : "";
          const compact = n._compact ? " compact" : "";
          return `<div class="node ${esc(n.kind)}${big}${square}${client}${compact}${sel}" data-id="${esc(n.id)}"${n._compact ? ` title="${esc(n.name)}${n.subtitle ? " · " + esc(n.subtitle) : ""}"` : ""} style="left:${n._x}px;top:${n._y}px;width:${n._rw || n._cw}px;height:${n._ch || CHIP_H}px;--rs:${ringSize(n)}px">
              <div class="ring ${esc(n.status)} ${n.graphic ? "g-" + esc(n.graphic.type) : ""}${n.photo && !n.graphic ? " hasphoto" : ""}"${big ? ` style="--rs:${ringSize(n)}px;--bs:${Math.round(16 * DEVICE_SCALE)}px"` : ""}>${
                n.graphic ? deviceGraphic(n, true) : n.photo ? `<img class="cphoto" src="${esc(n.photo)}" alt="" loading="lazy">` : `<ha-icon icon="${esc(n.icon)}"></ha-icon>`
              }${badge}</div>
              <div class="txt"><div class="name" title="${esc(n.name)}">${esc(n.name)}</div>
              <div class="sub" title="${esc(n.subtitle)}">${esc(n.subtitle)}</div></div>${toggle}</div>`;
        })
        .join("");

      const vpWidth = prevVp?.clientWidth || this.getBoundingClientRect().width || 800;
      // Fit leaves room for a scrollbar, so the one a tall map brings does not push it into side-scrolling.
      const fitW = this._drillOn ? W : cols ? Math.min(W, this._colFitW || W) : W;
      const userZoom = this._drillOn ? this._phoneZoom : this._zoom;
      const zoom = this._drag ? this._drag.zoom : userZoom ?? Math.min(this._drillOn ? 1.15 : 1, Math.max(0.35, (vpWidth - 24) / fitW));
      this._fitZoom = zoom;
      this._lastZoom = zoom;
      body = `<div class="sizer" style="width:${W * zoom}px;height:${H * zoom}px">
          <div class="canvas${this._editLayout && this._snap ? " grid" : ""}" style="width:${W}px;height:${H}px;transform:scale(${zoom});--fs:${textFs(this._tp).toFixed(4)};--grid:${this._grid}px">
            ${groups}<svg width="${W}" height="${H}">${edges}</svg>
            ${cols ? this._colButtons(out) : ""}${labels.map((l) => `<div class="elabel${l.dim ? " dim" : ""}${l.open ? " open" : ""}" data-gid="${esc(l.gid || "")}" style="left:${l.x}px;top:${l.y}px">${l.html}</div>`).join("")}${nodes}
          </div></div>${
            // The key floats over the map (outside the scaled canvas) so it can follow the visible left edge when
            // the map is scrolled sideways; it keeps the map's scale.
            vkey
              ? `<div class="vkeyfloat" data-x="${vkey.x * zoom}" style="left:${vkey.x * zoom}px;top:${vkey.y * zoom}px;transform:scale(${zoom})">${vkey.html}</div>`
              : ""
          }<div class="lhover" hidden></div>`;
    }

    const s = site?.summary || {};
    const siteSel =
      this._sites && this._sites.length > 1
        ? `<select class="site">${this._sites
            .map((x, i) => `<option value="${i}" ${i === this._siteIdx ? "selected" : ""}>${esc(x.site_name)}</option>`)
            .join("")}</select>`
        : `<span class="sitename">${esc(site?.site_name || "")}</span>`;
    const stats = site
      ? `<span class="stat"><ha-icon icon="mdi:wifi"></ha-icon>${s.wireless_clients}</span>
         <span class="stat" title="${site.mac_table ? "From switch MAC tables" : "Enable SSH MAC tables to see wired clients"}"><ha-icon icon="mdi:ethernet"></ha-icon>${site.mac_table ? s.wired_clients : "–"}</span>
         <span class="stat"><ha-icon icon="mdi:access-point"></ha-icon>${s.access_points}</span>
         ${s.new_devices ? `<span class="stat newstat" title="Devices first seen in the last 24 hours">${s.new_devices} new</span>` : ""}`
      : "";
    const stale =
      this._integrationVersion && this._integrationVersion !== CARD_VERSION
        ? `<div class="warn stale"><span>A new version of the map is installed (v${esc(this._integrationVersion)}); this page is still running v${esc(CARD_VERSION)}.</span><button class="reload" data-reload>Reload</button></div>`
        : "";
    const warn = stale + (site?.ssh_errors?.length
      ? `<div class="warn" title="${esc(site.ssh_errors.join("\n"))}">MAC table read failed – see log</div>`
      : "");

    const sel = this._selected && this._index?.get(this._selected);
    const g = sel?.graphic;
    const linked = g?.type === "switch"
      ? Object.entries(g.ports || {}).filter(([n, p]) => p.label || g.stats?.[n]?.ifAlias).sort((a, b) => a[0] - b[0])
      : [];
    const hasAlias = linked.some(([n]) => g.stats?.[n]?.ifAlias);
    const portSort = this._portSort || "port";
    const nameOf = ([n, p]) => String(g.stats?.[n]?.ifAlias || p.label || "").toLowerCase();
    const bySort = (a, b) => (portSort === "name" ? nameOf(a).localeCompare(nameOf(b)) || a[0] - b[0] : a[0] - b[0]);
    const portRows = (list) => list.map(([n, p]) => `<tr><td>1/1/${esc(n)}</td>${hasAlias ? `<td>${esc(g.stats?.[n]?.ifAlias || "")}</td>` : ""}<td>${esc(p.label || "")}</td></tr>`).join("");
    const infraPorts = linked.filter(([, p]) => p.infra).sort(bySort);
    const otherPorts = linked.filter(([, p]) => !p.infra).sort(bySort);
    const sec = (title, list) => list.length ? `<tr class="psub"><td colspan="${hasAlias ? 3 : 2}">${esc(title)}</td></tr>${portRows(list)}` : "";
    const sortChip = (v, label) => `<button class="vchip clear${portSort === v ? " on" : ""}" style="--c:var(--primary-color)" data-portsort="${v}">${label}</button>`;
    const graphicBlock = !g && sel?.photo
      ? `<div class="pgraphic photo"><img class="photo" src="${esc(sel.photo)}" alt="${esc(sel.name)}"></div>`
      : g
      ? `<div class="pgraphic ${esc(g.type)}">${deviceGraphic(sel, false, this._swPort?.id === sel.id ? this._swPort.n : this._defaultPort(sel))}</div>${
          g.type === "switch"
            ? `<div class="legend"><span><i class="led up"></i>up</span><span><i class="led down"></i>down</span><span><i class="led off"></i>disabled</span><span><i class="swatch linked"></i>has neighbour</span></div>${
                linked.length
                  ? `<div class="hchips"><span class="muted">Sort</span>${sortChip("port", "Port")}${sortChip("name", "Name")}</div><table class="ports"><tr><th>Port</th>${hasAlias ? "<th>Alias</th>" : ""}<th>Device</th></tr>${sec("Switches and access points", infraPorts)}${sec("Other devices", otherPorts)}</table>`
                  : ""
              }`
            : ""
        }`
      : "";
    const entryId = site?.entry_id;
    const svc = sel?.services;
    const canScan = this._isAdmin && sel?.ip && !["internet", "ap", "switch", "gateway"].includes(sel.kind);
    const scanning = this._scanning && this._scanning.ip === sel?.ip ? this._scanning.mode : null;
    const svcRow = (x) => {
      const extra = [x.title, x.server, x.banner, x.certificate].filter(Boolean).join(" · ");
      const label = x.url ? `<a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.service)}</a>` : esc(x.service);
      const naming = this._labeling && this._labeling.ip === sel.ip && this._labeling.port === x.port;
      const nameBtn =
        this._isAdmin && (x.unknown || x.labelled || x.registry)
          ? `<button class="linkbtn" data-nameport="${x.port}">${x.labelled ? "rename" : "Name this port"}</button>`
          : "";
      const form = naming
        ? `<form class="portname" data-portform="${x.port}"><input id="ovc-portname" placeholder="What runs on port ${x.port}?" value="${esc(x.labelled ? x.service : "")}" maxlength="60">
             <label class="chk"><input type="checkbox" id="ovc-portall" ${x.label_scope === "all" ? "checked" : ""}> Use for this port on every device</label>
             <div class="row"><button class="act" type="submit">Save</button><button class="act ghost" type="button" data-portcancel>Cancel</button>
             ${x.labelled ? `<button class="act ghost" type="button" data-portclear="${x.port}">Clear name</button>` : ""}</div></form>`
        : "";
      const tag = x.unknown ? `<span class="tag unk">unknown</span>` : x.labelled ? `<span class="tag">${x.label_scope === "all" ? "your name · all devices" : "your name"}</span>` : x.registry ? `<span class="tag" title="Named from the IANA port registry: the registered use, which may not be what runs here">IANA</span>` : "";
      return `<tr class="${x.unknown ? "unk" : ""}"><td>${x.port}</td><td>${label} ${tag}${extra ? `<div class="muted">${esc(extra)}</div>` : ""}${nameBtn}${form}</td></tr>`;
    };
    const unknownCount = (svc?.services || []).filter((x) => x.unknown).length;
    const servicesBlock =
      sel && (svc || canScan)
        ? `<div class="section"><div class="sublabel">Services${
            svc?.ts ? ` · ${svc.mode === "full" ? "full scan" : "quick scan"} · ${esc(ago(svc.ts))}` : ""
          }</div>
            ${svc?.note ? `<div class="muted">${esc(svc.note)}</div>` : ""}
            ${svc?.role || svc?.os ? `<div class="role">${esc([svc.role, svc.os].filter(Boolean).join(" · "))}</div>` : ""}
            ${unknownCount ? `<div class="muted">${unknownCount} open port${unknownCount > 1 ? "s" : ""} not recognised: name ${unknownCount > 1 ? "them" : "it"} below.</div>` : ""}
            ${
              svc?.services?.length
                ? `<table class="svc">${svc.services.map(svcRow).join("")}</table>`
                : svc
                ? `<div class="muted">No open ${svc.mode === "full" ? "TCP ports" : "common service ports"} found.</div>`
                : ""
            }
            ${
              canScan
                ? `<div class="row">${
                    scanning
                      ? `<button class="act" disabled>${scanning === "full" ? "Scanning all 65,535 ports… (can take a few minutes)" : "Scanning…"}</button>`
                      : `<button class="act" data-scan="quick" data-ip="${esc(sel.ip)}" title="About 40 common service ports">Quick scan</button>
                         <button class="act ghost" data-scan="full" data-ip="${esc(sel.ip)}" title="Every TCP port, then a slower re-check of well-known ones">Full scan (all ports)</button>`
                  }</div>${
                    this._scanErr?.ip === sel.ip ? `<div class="muted err">${esc(this._scanErr.text)}</div>` : ""
                  }<div class="muted">Full scans check every TCP port and name them from the IANA port registry.</div>`
                : ""
            }
          </div>`
        : "";
    // ---- add / edit device form
    const switchOptions = (site?.switches || [])
      .map((x) => `<option value="${esc(x.serial)}" ${this._form?.values?.switch === x.serial ? "selected" : ""}>${esc(x.name)}</option>`)
      .join("");
    const fv = this._form?.values || {};
    const typeOpts = Object.entries(this._types || {})
      .map(([k, v]) => `<option value="${esc(k)}" ${(fv.dev_type || "server") === k ? "selected" : ""}>${esc(v)}</option>`)
      .join("");
    const formBlock = this._form
      ? `<div class="panel"><div class="ptitle"><ha-icon icon="mdi:plus-network"></ha-icon><b>${this._form.mode === "edit" ? "Edit device" : "Add a device"}</b>
           <button class="close" data-formclose>×</button></div>
           <form class="edit devform" data-devform>
             <label>Name<input id="ovc-d-name" required maxlength="80" value="${esc(fv.name || "")}" placeholder="e.g. Proxmox host"></label>
             <label>IP address<input id="ovc-d-ip" value="${esc(fv.ip || "")}" placeholder="192.168.69.20"></label>
             <label>MAC address <span class="muted">(optional; places it from the switch MAC table)</span><input id="ovc-d-mac" value="${esc(fv.mac || "")}" placeholder="aa:bb:cc:dd:ee:ff"></label>
             <label>Type<select id="ovc-d-type">${typeOpts}</select></label>
             <label>Switch<select id="ovc-d-switch"><option value="">Find it automatically</option>${switchOptions}</select></label>
             <label>Switch port <span class="muted">(optional, e.g. 1/1/22)</span><input id="ovc-d-port" value="${esc(fv.port || "")}"></label>
             <label>Discover services<select id="ovc-d-scan">
               <option value="quick" ${(fv.scan || "quick") === "quick" && fv.discover !== false ? "selected" : ""}>Quick scan (about 40 common ports)</option>
               <option value="full" ${fv.scan === "full" && fv.discover !== false ? "selected" : ""}>Full scan (all 65,535 TCP ports)</option>
               <option value="none" ${fv.discover === false ? "selected" : ""}>Don't scan</option></select></label>
             <label>Notes<input id="ovc-d-notes" value="${esc(fv.notes || "")}"></label>
             ${this._formError ? `<div class="formerr">${esc(this._formError)}</div>` : ""}
             <div class="row"><button class="act" type="submit">${this._form.mode === "edit" ? "Save" : "Add to map"}</button>
               <button class="act ghost" type="button" data-formclose>Cancel</button>
               ${this._form.mode === "edit" ? `<button class="act ghost danger" type="button" data-devremove="${esc(fv.id)}">Remove from map</button>` : ""}</div>
           </form></div>`
      : "";
    const canAdd = this._isAdmin && sel && ["wired", "endpoint", "bridge"].includes(sel.kind) && (sel.ip || sel.mac);
    const deviceActions =
      (this._isAdmin && sel?.kind === "manual"
        ? `<button class="act ghost" data-devedit>Edit device</button>`
        : canAdd
        ? `<button class="act ghost" data-devpromote>Add to map as a device</button>`
        : "") +
      (this._isAdmin && sel?.mac && ["wireless", "wired", "manual", "endpoint", "bridge"].includes(sel.kind)
        ? `<button class="act ghost" data-register title="Fixed IP from the gateway's DHCP and a Cirrus UNP (preview)">Register device…</button>`
        : "");
    const speedBlock =
      sel?.kind === "internet" && this._speed?.length
        ? `<div class="section"><div class="sublabel">Speed test</div><table>${this._speed
            .map((t) => `<tr><td>${esc(t.source)}</td><td>${esc(speedText(t))}${t.ts ? `<div class="muted">${esc(ago(t.ts))}</div>` : ""}</td></tr>`)
            .join("")}</table></div>`
        : "";
    const typeOptions = Object.entries(this._types || {})
      .map(([k, v]) => `<option value="${esc(k)}" ${sel?.dev_type === k ? "selected" : ""}>${esc(v)}</option>`)
      .join("");
    // Where a device can be drawn as connected: switches, unmanaged devices, APs (never itself or under itself).
    const below = new Set();
    const markBelow = (n) => {
      below.add(n.id);
      for (const g of n.groups || []) for (const c of g.children || []) markBelow(c);
    };
    if (sel) markBelow(sel);
    const KIND_LABEL = { gateway: "Gateway", switch: "Switch", bridge: "Unmanaged", endpoint: "Wired device", ap: "Access point" };
    const parentOptions = (site?.parents || [])
      .filter((p) => !below.has(p.id))
      .map((p) => `<option value="${esc(p.id)}" ${sel?.parent_set === p.id ? "selected" : ""}>${esc(p.name)} · ${esc(KIND_LABEL[p.kind] || p.kind)}</option>`)
      .join("");
    const editBlock =
      sel?.editable && sel.mac && this._isAdmin
        ? this._editing
          ? `<form class="edit" data-edit="${esc(sel.mac)}"><label>Name<input id="ovc-name" value="${esc(sel.name)}"></label>
               <label>Type<select id="ovc-type"><option value="">Automatic</option>${typeOptions}</select></label>
               ${sel.kind === "wireless" ? "" : `<label>Connected to<select id="ovc-parent"><option value="">Automatic (from the switch tables)</option>${parentOptions}</select></label>`}
               <div class="row"><button class="act" type="submit">Save</button><button class="act ghost" type="button" data-cancel>Cancel</button>
               <button class="act ghost" type="button" data-reset>Reset to automatic</button></div></form>`
          : `<button class="act ghost" data-startedit>${sel.kind === "wireless" ? "Rename / change type" : "Rename / change type / move"}</button>`
        : "";
    const photoBlock =
      sel?.photo_key && this._isAdmin
        ? `<div class="row photorow">${
            this._photoBusy
              ? `<button class="act ghost" disabled>Saving picture…</button>`
              : `<button class="act ghost" data-photo="pick" title="A PNG, JPEG or WebP picture of this exact device; it is shrunk to ${PHOTO_PX}px before upload">${sel.photo ? "Change picture" : "Add picture"}</button>${
                  sel.photo ? `<button class="act ghost" data-photo="remove">Remove picture</button>` : ""
                }`
          }<input type="file" accept="image/png,image/jpeg,image/webp" data-photofile hidden></div>${
            this._photoMsg ? `<div class="muted err">${esc(this._photoMsg)}</div>` : ""
          }`
        : "";
    const panel = sel
      ? `<div class="panel ${g?.type === "switch" ? "wide xwide" : sel.unifi ? "wide" : ""}"><div class="ptitle"><ha-icon icon="${esc(sel.icon)}"></ha-icon><b>${esc(sel.name)}</b>
           ${sel.is_new ? `<span class="new inline">NEW</span>` : ""}<button class="close" data-close>×</button></div>${graphicBlock}
           ${this._connBlock(sel, site)}${speedBlock}${this._unifiBlock(sel)}
           <table>${(sel.details || []).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>
           ${servicesBlock}${editBlock}${photoBlock}${deviceActions}</div>`
      : "";

    this.shadowRoot.innerHTML = `<style>${STYLE}</style>
      <ha-card>
        <div class="header">
          ${cfg.title === false ? "" : `<div class="title">${esc(cfg.title || "Network map")}</div>`}${siteSel}
          ${this._phone ? `<button class="phmenubtn${this._phMenu ? " on" : ""}" data-phmenu aria-label="Menu" aria-expanded="${!!this._phMenu}"><ha-icon icon="mdi:menu"></ha-icon></button>` : ""}
          ${site ? this._tabsHtml(site) : ""}${this._phone ? `<div class="phtools"${this._phMenu ? "" : " hidden"}>` : ""}
          <div class="stats">${stats}</div>
          ${
            this._canEditLayout() && this._tab === "map"
              ? `<div class="layout">${
                  this._editLayout
                    ? `<span class="hint">Drag devices to arrange the map${this._snap ? " (hold Alt to place freely)" : ""}</span><button data-layout="add" title="Add a server or other wired device to the map">+ Add device</button><button data-layout="snap" class="${this._snap ? "on" : ""}" aria-pressed="${this._snap}" title="Snap devices to a ${this._grid}px grid">Snap to grid</button><button data-layout="reset" title="Put every device back where it was drawn automatically">Reset layout</button><button data-layout="done" class="on">Done</button>`
                    : `${this._isAdmin ? `<button data-layout="add" title="Add a server or other wired device to the map">+ Add device</button>` : ""}${
                        this._layout === "columns" || this._phone ? "" : `<button data-layout="edit" title="Drag devices to rearrange the map">Edit layout</button>`
                      }`
                }</div>`
              : ""
          }<div class="zoom">
            <span class="viewwrap"><button class="viewbtn${this._viewOpen ? " on" : ""}" data-viewmenu aria-haspopup="true" aria-expanded="${!!this._viewOpen}" title="Text, client and device size"><ha-icon icon="mdi:tune-variant"></ha-icon>View</button>${this._viewOpen ? this._viewMenu() : ""}</span>
            ${this._tab === "map" ? "" : "<!--"}<span class="grp" title="Zoom"><ha-icon icon="mdi:magnify"></ha-icon><button data-zoom="-" title="Zoom out" aria-label="Zoom out">−</button><button data-zoom="fit" title="Fit to width">fit</button><button data-zoom="+" title="Zoom in" aria-label="Zoom in">+</button></span>${this._tab === "map" ? "" : "-->"}
          </div>${this._phone ? "</div>" : ""}
        </div>${warn}${
          // The columns layout draws its VLAN key on the map itself, so the bar above it is left out.
          this._tab === "map" && site && Object.keys(site.vlans || {}).length && cfg.show_vlans !== false && (this._layout !== "columns" || this._drillOn)
            ? `<div class="vlans"><span class="vlabel">VLANs</span>${Object.entries(site.vlans)
                .map(
                  ([id, v]) =>
                    `<button class="vchip${String(this._vlan) === id ? " on" : ""}${v.up ? "" : " down"}" data-vlan="${esc(id)}" style="--c:${vlanColor(id)}" title="${esc(v.name)}${v.up ? "" : " (down)"}"><i></i>${esc(id)}<span>${esc(v.name)}</span></button>`
                )
                .join("")}${this._vlan != null ? `<button class="vchip clear" data-vlan="">Clear</button>` : ""}</div>`
            : ""
        }${this._tab === "map" && site ? this._unpRow(site) : ""}${this._tab === "map" && site && this._drillOn ? this._crumbs() : ""}
        <div class="viewport${this._tab === "map" ? "" : " listview"}" style="${cfg.height === "fill" ? "" : `height:${cfg.height}px`}">${
          this._error && !site ? `<div class="empty">${esc(this._error)}</div>`
          : this._tab === "ip" ? this._ipamView(site)
          : this._tab === "conn" ? this._connView(site)
          : this._tab === "alerts" ? this._alertsView(site)
          : this._tab === "access" ? this._accessView(site)
          : body}</div>
        ${this._form ? formBlock : this._tab === "map" ? panel : ""}
      </ha-card>`;

    const vp = this.shadowRoot.querySelector(".viewport");
    const canvas = this.shadowRoot.querySelector(".canvas");
    if (canvas) {
      // Only measure when the card is actually laid out: HA often renders it while still hidden,
      // where every size reads 0 (that used to shrink every box to a thin sliver).
      const visible = canvas.offsetWidth > 0 && canvas.getClientRects().length > 0;
      if (!visible) this._needsMeasure = true;
      // Safety net: if a label still renders wider than estimated, grow its box to cover it.
      // Positions come from the inline styles we set (layout units), widths from the label itself.
      const boxes = new Map([...canvas.querySelectorAll(".group[data-gid]")].map((b) => [b.dataset.gid, b]));
      for (const l of visible ? canvas.querySelectorAll(".elabel[data-gid]") : []) {
        const box = boxes.get(l.dataset.gid);
        if (!box || !l.offsetWidth) continue;
        const need = parseFloat(l.style.left) + l.offsetWidth + PAD - parseFloat(box.style.left);
        if (need > parseFloat(box.style.width)) box.style.width = `${need}px`;
      }
      // Link labels are HTML, so their width is only known after layout: grow the map to fit them.
      const labelEls = visible ? [...canvas.querySelectorAll(".elabel")] : [];
      const right = Math.max(0, ...labelEls.map((l) => parseFloat(l.style.left) + l.offsetWidth + 12));
      const w = parseFloat(canvas.style.width);
      if (right > w) {
        const zoom = this._lastZoom || 1;
        canvas.style.width = `${right}px`;
        const sizer = this.shadowRoot.querySelector(".sizer");
        if (sizer) sizer.style.width = `${right * zoom}px`;
        const svg = canvas.querySelector("svg");
        if (svg) svg.setAttribute("width", right);
      }
    }
    if (scroll && vp && !this._drillMoved) [vp.scrollLeft, vp.scrollTop] = scroll;
    this._drillMoved = false;
    // Columns: after opening a device, bring the new right-hand column into view (the left columns scroll off).
    // Done once the frame is drawn (another redraw may land first), and by asking the browser to show the first
    // client, so whichever box does the sideways scrolling (the map, or the dashboard around it) moves.
    if (this._scrollRight) {
      const id = this._scrollRight;
      this._scrollRight = null;
      requestAnimationFrame(() => {
        const opened = this._index?.get(id);
        const first = opened?.groups?.find((g) => g.children.length)?.children[0];
        const el = first && this.shadowRoot.querySelector(`.node[data-id="${CSS.escape(first.id)}"]`);
        el?.scrollIntoView({ inline: "end", block: "nearest", behavior: "smooth" });
      });
    }
    // Keep the VLAN key inside the visible part of the map: it sits under Internet until that scrolls off, then
    // rides along the left edge.
    const vkf = vp && vp.querySelector(".vkeyfloat");
    if (vkf) {
      const place = () => (vkf.style.left = `${Math.max(+vkf.dataset.x, vp.scrollLeft + 12)}px`);
      place();
      vp.addEventListener("scroll", place, { passive: true });
    }
    // Hover card on a client's line: the link stats Cirrus reports for that wireless session.
    const card = vp && vp.querySelector(".lhover");
    if (card) {
      const hide = () => {
        card.hidden = true;
        vp.querySelectorAll("path.hit.on").forEach((h) => h.classList.remove("on"));
      };
      vp.querySelectorAll("path.hit").forEach((h) => {
        const show = (ev) => {
          if (ev.pointerType === "touch") return;
          const n = this._index?.get(h.dataset.hc);
          const w = linkInfo(n);
          if (!w) return;
          if (card.hidden || card.dataset.for !== n.id) {
            card.dataset.for = n.id;
            card.innerHTML = `<div class="lhhead">${qBadge(w.q)}<b>${esc(n.name)} ↔ ${esc(w.via)}</b></div>
              ${w.sub ? `<div class="lhsub">${esc(w.sub)}</div>` : ""}
              <table>${w.rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>`;
            card.hidden = false;
            vp.querySelectorAll("path.hit.on").forEach((x) => x !== h && x.classList.remove("on"));
            h.classList.add("on");
          }
          const box = vp.getBoundingClientRect();
          let x = ev.clientX - box.left + vp.scrollLeft + 16;
          let y = ev.clientY - box.top + vp.scrollTop + 16;
          if (x + card.offsetWidth > vp.scrollLeft + vp.clientWidth - 8) x -= card.offsetWidth + 32;
          if (y + card.offsetHeight > vp.scrollTop + vp.clientHeight - 8) y -= card.offsetHeight + 32;
          card.style.left = `${Math.max(vp.scrollLeft + 4, x)}px`;
          card.style.top = `${Math.max(vp.scrollTop + 4, y)}px`;
        };
        h.addEventListener("pointermove", show);
        h.addEventListener("pointerleave", hide);
        // A tap selects the client, so its details panel (with the full Connection section) opens.
        h.addEventListener("click", () => {
          this._selected = h.dataset.hc;
          this._render();
        });
      });
    }
    const panelEl = this.shadowRoot.querySelector(".panel");
    if (panelEl && panelScroll) panelEl.scrollTop = panelScroll;
    this._panelFor = this._selected;
    const menu = this.shadowRoot.querySelector(".viewmenu");
    if (menu && menuScroll) menu.scrollTop = menuScroll;
    for (const [el, top] of outer) if (el.scrollTop !== top) el.scrollTop = top;
    if (document.scrollingElement && document.scrollingElement.scrollTop !== docTop) document.scrollingElement.scrollTop = docTop;
    this._panelQuietUntil = performance.now() + 400;
    this._placePanel();
    this._restorePanelScroll();
    requestAnimationFrame(() => requestAnimationFrame(() => { this._placePanel(); this._restorePanelScroll(); }));
    setTimeout(() => this._restorePanelScroll(), 300);
    this.style.minHeight = "";
    this._dirty = false;
    this._bind();
    if (actSel) {
      const el = this.shadowRoot.querySelector(actSel);
      if (el && el !== this.shadowRoot.activeElement) {
        el.focus({ preventScroll: true });
        if (caret && el.setSelectionRange) {
          try {
            el.setSelectionRange(caret[0], caret[1]);
          } catch (e) {
            // not a text field
          }
        }
      }
    }
    if (!this._focusHook) {
      // a refresh that was held back while a field was in use is drawn once focus leaves the field
      this._focusHook = true;
      this.shadowRoot.addEventListener("focusout", () =>
        setTimeout(() => {
          if (this._dirty && !this._userBusy() && !this._editing && !this._drag) this._render();
        }, 0)
      );
    }
  }

  // ---------- tabs: map, addresses (IPAM), alerts ----------
  _tabsHtml(site) {
    const active = (site.alerts || []).filter((a) => !a.acknowledged);
    const worst = active.reduce((m, a) => Math.min(m, a.rank ?? 5), 9);
    const conflicts = (site.ipam?.networks || []).reduce((n, x) => n + (x.conflicts || 0), 0);
    const tab = (id, icon, label, extra = "") =>
      `<button class="tab${this._tab === id ? " on" : ""}" data-tab="${id}" aria-pressed="${this._tab === id}"><ha-icon icon="${icon}"></ha-icon>${label}${extra}</button>`;
    return `<div class="tabs" role="group" aria-label="View">${tab("map", "mdi:graph-outline", "Map")}${tab(
      "ip", "mdi:ip-network-outline", "Addresses",
      conflicts ? `<span class="count bad" title="${conflicts} address conflict${conflicts > 1 ? "s" : ""}">${conflicts}</span>` : ""
    )}${tab("access", "mdi:shield-lock-outline", "Access")}${site.link_stats === false ? "" : tab("conn", "mdi:access-point-network", "Connections")}${tab(
      "alerts", "mdi:alert-outline", "Alerts",
      active.length ? `<span class="count${worst <= 1 ? " bad" : worst <= 3 ? " warnc" : ""}">${active.length}</span>` : ""
    )}</div>`;
  }

  _unpRow(site) {
    const unps = site.unps || [];
    if (!unps.length) {
      return site.access_error
        ? `<div class="vlans unps"><span class="vlabel">UNPs</span><span class="muted" title="Give the Cirrus application's user read access to UPAM to see which UNP each client is in">${esc(site.access_error)}</span></div>`
        : "";
    }
    if (this._unp != null && !unps.some((u) => u.name === this._unp)) this._unp = null;
    // UNPs with clients (and the highlighted one) are shown; the rest sit behind "+N more".
    const shown = this._unpAll ? unps : unps.filter((u) => u.clients || u.name === this._unp);
    const hidden = unps.length - shown.length;
    return `<div class="vlans unps"><span class="vlabel">UNPs</span>${shown
      .map((u) => {
        const vl = [...new Set([...(u.vlans || []), ...(u.seen_vlans || [])])];
        const tip = [u.name, u.policy_list ? `Policy list: ${u.policy_list}` : "", vl.length ? `VLAN ${vl.join(", ")}` : "",
          `${u.clients} client${u.clients === 1 ? "" : "s"} now`, u.status && u.status !== "SUCCESSFUL" ? `Config: ${u.status}` : ""].filter(Boolean).join("\n");
        const c = vl.length ? vlanColor(vl[0]) : "var(--secondary-text-color)";
        return `<button class="vchip${this._unp === u.name ? " on" : ""}${u.clients ? "" : " down"}" data-unp="${esc(u.name)}" style="--c:${c}" title="${esc(tip)}"><i></i>${esc(u.name)}<span>${u.clients}</span></button>`;
      })
      .join("")}${
        hidden ? `<button class="vchip clear" data-unpall title="UNPs with no clients right now">+${hidden} more</button>`
        : this._unpAll && unps.some((u) => !u.clients) ? `<button class="vchip clear" data-unpall>Show fewer</button>` : ""
      }${!shown.length ? `<span class="muted">No clients are in a UNP right now</span>` : ""}${this._unp != null ? `<button class="vchip clear" data-unp="">Clear</button>` : ""}</div>`;
  }

  _macOnMap(mac) {
    if (!mac || !this._index) return null;
    const m = String(mac).toUpperCase();
    for (const n of this._index.values()) if (n.mac && String(n.mac).toUpperCase() === m) return n;
    return null;
  }

  _nodeByIp(ip) {
    if (!ip || !this._index) return null;
    for (const n of this._index.values())
      if (n.ip === ip || (n.details || []).some(([k, v]) => k === "IP" && v === ip)) return n;
    return null;
  }

  _goto(mac) {
    const node = this._macOnMap(mac);
    if (!node) return;
    // Open every box on the way down so the device is drawn.
    const site = this._sites?.[this._siteIdx];
    const path = [];
    const find = (n) => {
      if (n.id === node.id) return true;
      for (const g of n.groups || []) for (const c of g.children || []) if (find(c)) { path.push(n.id); return true; }
      return false;
    };
    if (site) find(site.root);
    path.forEach((id) => this._collapsed.set(id, false));
    this._setTab("map");
    this._selected = node.id;
    this._render();
    this.shadowRoot.querySelector(`.node[data-id="${CSS.escape(node.id)}"]`)?.scrollIntoView({ block: "center", inline: "center" });
  }

  // ---------- link stats: the details panel's Connection section ----------
  // The front-panel port whose stats a switch's panel shows: the one clicked, else its uplink.
  _defaultPort(n) {
    const g = n?.graphic;
    if (!g?.stats) return null;
    const up = (n.link?.links || []).map((m) => m.stats?.port).find(Boolean);
    const idx = up && /^1\/1\/(\d+)$/.exec(up)?.[1];
    return idx && g.stats[idx] ? idx : null;
  }

  // One cached websocket fetch per key; re-fetched after five minutes. Re-renders the card when it lands.
  _wsCached(key, msg, ttl = 300e3) {
    const c = (this._wsc ||= {})[key];
    if ((!c || Date.now() - c.at > ttl) && !c?.busy) {
      this._wsc[key] = { ...(c || {}), busy: true, at: Date.now() };
      this._hass
        .callWS(msg)
        .then((r) => (this._wsc[key] = { at: Date.now(), r }))
        .catch((e) => (this._wsc[key] = { at: Date.now(), r: { error: e?.message || String(e) } }))
        .finally(() => this._render());
    }
    return c?.r;
  }

  // The history graph under a link's tiles: recorded by this integration (1h to 30d); a wireless client falls
  // back to Cirrus's own history until enough has been recorded.
  _linkGraph(statKey, site, wireless, mac) {
    const rng = this._histRange || "24h";
    const metric = wireless ? this._histMetric || "rate" : "rate";
    if (!statKey || !site?.entry_id) return "";
    const rec = this._wsCached(`lh|${statKey}|${rng}`, { type: "ovcirrus/link_history", entry_id: site.entry_id, key: statKey, range: rng });
    let h = null, src = "";
    if (rec && !rec.error && (rec.points || []).length >= 2) {
      h = recToHist(rec);
      src = `Recorded by Home Assistant at every counter update (SNMP: each poll; Cirrus: ~10 min)${rng === "7d" || rng === "30d" ? ", hourly averages" : ""}.`;
    } else if (wireless && mac && rec) {
      const hours = HIST_RANGES.find((r) => r[0] === rng)?.[2] || 168;
      const c = this._wsCached(`ch|${mac}|${hours}`, { type: "ovcirrus/client_history", entry_id: site.entry_id, mac, hours });
      if (c && !c.error) {
        h = cirrusToHist(c);
        src = `From Cirrus's own history${rng === "30d" ? " (it keeps up to 7 days)" : ""}, until Home Assistant has recorded enough.`;
      } else if (c?.error) h = { empty: `Couldn't load the history: ${c.error}` };
    } else if (rec?.error) h = { empty: `Couldn't load the history: ${rec.error}` };
    else if (rec) h = { empty: rec.off ? "Link stats history is off (integration Configure → General)." : "No history recorded for this link yet: the first points appear after Cirrus refreshes its counters (about every 5 minutes)." };
    const chip = (attr, v, cur, label) => `<button class="vchip clear${String(v) === String(cur) ? " on" : ""}" style="--c:var(--primary-color)" ${attr}="${v}">${label}</button>`;
    const metrics = wireless ? `${chip("data-hmetric", "rate", metric, "Traffic")}${chip("data-hmetric", "signal", metric, "Signal")}${chip("data-hmetric", "phy", metric, "Link speed")}` : `<span class="muted">Traffic</span>`;
    return `<div class="hchips">${metrics}<span class="gap"></span>${HIST_RANGES.map(([v, label]) => chip("data-hrange", v, rng, label)).join("")}</div>
      ${h ? histChart(h, metric) : `<div class="muted hempty">Loading history…</div>`}${src ? `<div class="muted hempty">${esc(src)}</div>` : ""}`;
  }

  _insightLine(site, key) {
    const mine = (site?.alerts || []).filter((a) => a.source === "insight" && a.key && a.key === key && !a.acknowledged);
    return mine.map((a) => `<div class="insline ${esc(a.severity)}"><ha-icon icon="mdi:lightbulb-alert-outline"></ha-icon><b>${esc(a.type)}</b> <span>${esc(a.reason || "")}</span></div>`).join("");
  }

  _connBlock(n, site) {
    if (n?.graphic?.type === "switch" && n.graphic.stats) {
      const sel = this._swPort?.id === n.id ? this._swPort.n : this._defaultPort(n);
      const st = sel && n.graphic.stats[sel];
      if (!st) {
        return `<div class="conn"><div class="psec">Port stats</div><div class="muted hempty">Click a port on the switch above to see its traffic, speed and errors.</div></div>`;
      }
      const label = n.graphic.ports?.[sel]?.label;
      return this._connBlock({ id: `${n.id}#${sel}`, port_stats: st, _portLabel: label }, site)
        .replace('<div class="psec">Connection', `<div class="psec">Port 1/1/${esc(sel)}${label ? ` · ${esc(label)}` : ""}<span class="muted"> (click another port to switch)</span></div><div class="psec" hidden>Connection`);
    }
    const w = linkInfo(n);
    if (!w) return "";
    if (w.kind === "wired") {
      const t = (label, value, extra = "") => `<div class="ctile"><span>${esc(label)}</span><b>${value}</b>${extra}</div>`;
      const st = w.s;
      return `<div class="conn"><div class="psec">Connection${w.sub ? `<span class="muted"> · ${esc(w.sub)}</span>` : ""}</div>
        <div class="ctiles">${[
          t("Quality", qBadge(w.q)),
          t("Link speed", esc(fmtMbps(w.down))),
          t("Traffic now", `↓ ${esc(w.nowDown === null ? "–" : fmtRate(w.nowDown))}`, `<small>↑ ${esc(w.nowUp === null ? "–" : fmtRate(w.nowUp))}</small>`),
          t("Counters updated", num(st.age) === null ? "–" : `${esc(fmtDuration(st.age))} ago`, st.interval ? `<small>every ~${esc(st.interval < 120 ? `${Math.round(st.interval)} s` : `${Math.round(st.interval / 60)} min`)} · ${st.source === "snmp" ? "SNMP" : "Cirrus"}</small>` : ""),
          t("Errors", esc(String(w.errors)), `<small>${esc(w.discards)} discards${w.newErrors ? ` · ${esc(w.newErrors)} new` : ""}</small>`),
          t("Port", esc(st.port || "–"), `<small>${esc([st.switch, num(st.ifMtu) && `MTU ${st.ifMtu}`].filter(Boolean).join(" · "))}</small>`),
        ].join("")}</div>
        <div class="muted hempty">Traffic now is the average over ${st.source === "snmp" ? "the last SNMP read of the switch" : "the switch's last counter refresh in Cirrus"}${st.interval ? ` (${esc(st.interval < 120 ? `${Math.round(st.interval)} s` : `${Math.round(st.interval / 60)} min`)})` : ""}${num(st.age) !== null ? `, ${esc(fmtDuration(st.age))} ago` : ""}. ↓ is out of the switch port.</div>${this._insightLine(site, st.key)}${this._linkGraph(st.key, site, false)}</div>`;
    }
    const s = w.s;
    const tile = (label, value, extra = "") => `<div class="ctile"><span>${esc(label)}</span><b>${value}</b>${extra}</div>`;
    const tiles = [
      tile("Quality", qBadge(w.q) || "–"),
      tile("Signal", `${w.rssi ?? "–"} dBm`, w.snr !== null ? `<small>SNR ${w.snr} dB</small>` : ""),
      tile("Link speed", `↓ ${esc(fmtMbps(w.down))}`, `<small>↑ ${esc(fmtMbps(w.up))}</small>`),
      tile("This session", esc(fmtBytes(w.total)), `<small>↓ ${esc(fmtBytes(s.txBytes))} ↑ ${esc(fmtBytes(s.rxBytes))}</small>`),
      tile("Connected", esc(fmtDuration(s.sessionDuration)), num(s.rxError) ? `<small>${esc(s.rxError)} errors</small>` : ""),
      tile("Radio", esc([s.band, s.channel && `ch ${s.channel}`].filter(Boolean).join(" ") || "–"), s.wifiMode ? `<small>${esc(s.wifiMode)}</small>` : ""),
    ].join("");
    return `<div class="conn"><div class="psec">Connection${w.sub ? `<span class="muted"> · ${esc(w.sub)}</span>` : ""}</div>
      <div class="ctiles">${tiles}</div>
      ${this._insightLine(site, s.stat_key)}${this._linkGraph(s.stat_key, site, true, n.mac)}</div>`;
  }

  // ---------- the Connections tab: every client's link in one sortable table ----------
  _connRows(site) {
    const rows = [];
    const walk = (n) => {
      const w = n.kind !== "internet" && linkInfo(n);
      if (w) rows.push({ n, w });
      for (const g of n.groups || []) for (const c of g.children || []) walk(c);
    };
    if (site?.root) walk(site.root);
    return rows;
  }

  _connView(site) {
    const all = this._connRows(site);
    if (!all.length) return `<div class="empty">No links with stats from Cirrus yet.</div>`;
    const usage = (site?.entry_id && this._wsCached(`lu|${site.entry_id}`, { type: "ovcirrus/link_usage", entry_id: site.entry_id })) || {};
    const used = (r, p) => {
      const u = usage.usage?.[r.w.kind === "wireless" ? r.w.s?.stat_key : r.w.s?.key]?.[p];
      return u ? { d: u[0], u: u[1], t: u[0] + u[1] } : null;
    };
    const f = this._conFilter || "all";
    const poor = (r) => r.w.q && r.w.q.cls !== "good";
    const shown = all.filter((r) => f === "all" || (f === "poor" ? poor(r) : r.w.kind === f));
    const { key = "quality", dir = 1 } = this._conSort || {};
    const qRank = (r) => (r.w.q ? { bad: 0, warn: 1, good: 2 }[r.w.q.cls] : 3);
    const val = {
      name: (r) => String(r.n.name || "").toLowerCase(),
      via: (r) => `${r.w.via} ${r.w.viaSub}`.toLowerCase(),
      quality: (r) => qRank(r) * 1000 + (r.w.rssi ?? 0),
      signal: (r) => r.w.rssi ?? (r.w.kind === "wired" ? 1 : -999),
      speed: (r) => r.w.down ?? -1,
      now: (r) => r.w.nowDown ?? -1,
      u24: (r) => used(r, "24h")?.t ?? -1,
      u7: (r) => used(r, "7d")?.t ?? -1,
      u30: (r) => used(r, "30d")?.t ?? -1,
      time: (r) => r.w.secs ?? -1,
    }[key] || ((r) => 0);
    shown.sort((a, b) => (val(a) < val(b) ? -1 : val(a) > val(b) ? 1 : 0) * dir);
    const th = (k, label, cls = "") =>
      `<th class="sortable${cls}${k === key ? " sorted" : ""}" data-csort="${k}">${label}${k === key ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`;
    const rate = (v) => (v === null ? "–" : fmtRate(v));
    const row = ({ n, w }) => {
      const sig = w.kind === "wireless"
        ? `${w.rssi ?? "–"} dBm<div class="muted">${w.snr !== null ? `SNR ${w.snr} dB` : ""}</div>`
        : `Wired<div class="muted">${w.errors ? `${w.errors} errors` : "no errors"}</div>`;
      const speed = w.kind === "wireless" ? `↓ ${esc(fmtMbps(w.down))}<div class="muted">↑ ${esc(fmtMbps(w.up))}</div>` : esc(fmtMbps(w.down));
      return `<tr class="connrow" data-cid="${esc(n.id)}" data-cmac="${esc(n.mac || "")}" data-q="${esc(`${n.name} ${n.ip || ""} ${w.via} ${w.viaSub}`.toLowerCase())}">
        <td><b>${esc(n.name)}</b><div class="muted">${esc(n.ip || "")}</div></td>
        <td>${esc(w.via)}<div class="muted">${esc(w.viaSub)}</div></td>
        <td>${qBadge(w.q)}</td>
        <td class="num">${sig}</td>
        <td class="num">${speed}</td>
        <td class="num">↓ ${esc(rate(w.nowDown))}<div class="muted">↑ ${esc(rate(w.nowUp))}</div></td>
        ${["24h", "7d", "30d"].map((p) => { const u = used({ w }, p); return `<td class="num">${u ? `${esc(fmtBytes(u.t))}<div class="muted">↓ ${esc(fmtBytes(u.d))} ↑ ${esc(fmtBytes(u.u))}</div>` : "–"}</td>`; }).join("")}
        <td class="num">${w.secs === null ? "–" : esc(fmtDuration(w.secs))}</td></tr>`;
    };
    const fchip = (v, label, count) => `<button class="vchip clear${f === v ? " on" : ""}" style="--c:var(--primary-color)" data-cfilter="${v}">${label} <span class="muted">${count}</span></button>`;
    const count = (k) => all.filter((r) => r.w.kind === k).length;
    return `<div class="connview"><div class="connbar">${fchip("all", "All", all.length)}${fchip("wireless", "Wireless", count("wireless"))}${fchip("wired", "Wired", count("wired"))}${fchip("poor", "Poor", all.filter(poor).length)}
        <input class="connsearch" type="search" placeholder="Search name, address, AP, switch, port" value="${esc(this._conQ || "")}"></div>
      <table class="iptable conntable"><thead><tr>${th("name", "Device")}${th("via", "Via")}${th("quality", "Quality")}${th("signal", "Signal", " num")}${th("speed", "Link speed", " num")}${th("now", "Now", " num")}${th("u24", "Used 24h", " num")}${th("u7", "7d", " num")}${th("u30", "30d", " num")}${th("time", "Connected", " num")}</tr></thead>
      <tbody>${shown.map(row).join("")}</tbody></table>
      <div class="muted connnote">Usage is recorded by Home Assistant from each Cirrus counter refresh${usage.since ? `, since ${esc(new Date(usage.since * 1000).toLocaleDateString())}` : ""}${usage.off ? " (link stats history is off in the integration options)" : ""}. Click a row to show the device on the map.</div></div>`;
  }

  _setTab(tab) {
    this._tab = tab;
    try {
      localStorage.setItem(TAB_KEY, tab);
    } catch (e) {
      // storage blocked: not remembered
    }
  }

  _ipamView(site) {
    const ipam = site?.ipam || {};
    const nets = ipam.networks || [];
    if (!nets.length) {
      return `<div class="empty">No address data yet. Connect the UniFi gateway (integration <b>Configure</b> → <b>UniFi gateway</b>) for subnets, DHCP pools and reservations; switch IP interfaces from Cirrus are used for VLANs the gateway does not serve.</div>`;
    }
    const toInt = (ip) => ip.split(".").reduce((a, o) => a * 256 + Number(o), 0);
    const toIp = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
    const STATE = { gateway: "Gateway", reserved: "Reserved", dhcp: "DHCP", static: "Static", free: "Free" };
    const row = (a) => {
      const onMap = this._macOnMap(a.mac);
      const name = a.name || (a.state === "free" ? "" : "–");
      const q = [a.ip, a.name, a.mac, a.reserved_for].filter(Boolean).join(" ").toLowerCase();
      return `<tr class="st-${a.state}${a.conflict ? " conflict" : ""}" data-q="${esc(q)}">
        <td class="mono">${esc(a.ip)}</td>
        <td><span class="pill ${a.state}">${STATE[a.state] || esc(a.state)}</span>${!["free", "gateway"].includes(a.state) ? `<i class="on ${a.online ? "yes" : "no"}" title="${a.online ? "Online now" : "Not seen online now"}"></i>` : ""}</td>
        <td>${onMap ? `<a href="#" data-goto="${esc(a.mac)}" title="Show on the map">${esc(name)}</a>` : esc(name)}</td>
        <td class="mono">${esc(a.mac || "")}${a.reserved_for && a.reserved_for !== a.mac ? `<div class="muted">reserved for ${esc(a.reserved_for)}</div>` : ""}</td>
        <td class="muted">${esc((a.sources || []).join(", "))}</td>
        <td>${a.conflict ? `<span class="bad">⚠ ${esc(a.conflict)}</span>` : a.note ? `<span class="muted">${esc(a.note)}</span>` : a.in_pool && a.state === "free" ? `<span class="muted">in DHCP pool</span>` : ""}</td></tr>`;
    };
    const section = (n) => {
      let rows = n.addresses || [];
      if (this._showFree && n.enumerable) {
        const used = new Map(rows.map((a) => [a.ip, a]));
        const [base] = n.cidr.split("/");
        const bits = Number(n.cidr.split("/")[1]);
        const first = toInt(base) + (bits < 31 ? 1 : 0);
        const last = toInt(base) + 2 ** (32 - bits) - (bits < 31 ? 2 : 1);
        const p0 = n.pool ? toInt(n.pool[0]) : null, p1 = n.pool ? toInt(n.pool[1]) : null;
        rows = [];
        for (let i = first; i <= last; i++) {
          const ip = toIp(i);
          rows.push(used.get(ip) || { ip, state: "free", in_pool: p0 !== null && i >= p0 && i <= p1, sources: [] });
        }
      }
      // Networks with nothing in use start collapsed; a click flips whichever way it started.
      const startClosed = !n.in_use && !n.reserved;
      const closed = this._netClosed.has(n.id) ? !startClosed : startClosed;
      const pct = n.pool_pct ?? null;
      const bar = n.pool_size
        ? `<span class="usage" title="${n.pool_used} of ${n.pool_size} pool addresses in use or reserved"><span style="width:${Math.min(100, pct || 0)}%" class="${pct >= 90 ? "bad" : pct >= 75 ? "warnc" : ""}"></span></span><b>${pct}%</b> of pool (${n.pool_free} free)`
        : n.dhcp ? "DHCP" : `<span class="muted">${n.source === "Cirrus" ? "from switch interface, no DHCP pool known" : "no DHCP"}</span>`;
      return `<section class="net${closed ? " closed" : ""}">
        <button class="nethead" data-net="${esc(n.id)}" aria-expanded="${!closed}">
          <ha-icon icon="${closed ? "mdi:chevron-right" : "mdi:chevron-down"}"></ha-icon>
          ${n.vlan != null ? `<span class="vchip static" style="--c:${vlanColor(n.vlan)}"><i></i>${esc(n.vlan)}</span>` : ""}
          <b>${esc(n.name)}</b><span class="mono">${esc(n.cidr)}</span>
          ${n.pool ? `<span class="muted mono">pool ${esc(n.pool[0])} – ${esc(n.pool[1])}</span>` : ""}
          <span class="netstats">${bar}<span>${n.in_use} online</span><span>${n.reserved} reserved</span>${n.conflicts ? `<span class="bad">⚠ ${n.conflicts} conflict${n.conflicts > 1 ? "s" : ""}</span>` : ""}</span>
        </button>
        ${closed ? "" : `<table class="iptable">${IP_COLS}<thead><tr><th>Address</th><th>State</th><th>Name</th><th>MAC</th><th>Seen by</th><th></th></tr></thead><tbody>${rows.map(row).join("")}</tbody></table>`}
      </section>`;
    };
    const other = ipam.other || [];
    return `<div class="listbar"><input type="search" class="filter" data-filter="ip" placeholder="Filter by address, name or MAC" value="${esc(this._ipFilter || "")}">
        <label class="check"><input type="checkbox" data-showfree ${this._showFree ? "checked" : ""}> Show free addresses</label>
        ${this._isAdmin && !this._reg ? `<button class="act" data-regopen>Register device</button>` : ""}
        <span class="muted">Read-only. Subnets and pools from ${nets.some((n) => n.source === "UniFi") ? "the UniFi gateway" : "Cirrus"}; addresses from every source the map uses.</span></div>
      ${this._reg ? this._regPanel() : ""}${nets.map(section).join("")}${
        other.length
          ? `<section class="net"><div class="nethead static"><b>Other private addresses</b><span class="muted">not in any known subnet</span></div><table class="iptable">${IP_COLS}<tbody>${other.map(row).join("")}</tbody></table></section>`
          : ""
      }`;
  }

  // ---------- device registration (preview only: nothing is changed in UniFi or Cirrus) ----------
  async _openRegister(prefill = {}) {
    const site = this._sites?.[this._siteIdx];
    if (!site) return;
    this._reg = { form: { name: "", mac: "", network_id: "", ip: "", unp: "", ...prefill }, opts: null, preview: null, busy: true, err: null, sweep: {}, sweeping: false };
    this._setTab("ip");
    this._render();
    try {
      this._reg.opts = await this._hass.callWS({ type: "ovcirrus/register_options", entry_id: site.entry_id });
    } catch (err) {
      this._reg.err = `Could not load networks and UNPs: ${err?.message || err}`;
    }
    const f = this._reg.form, nets = this._reg.opts?.networks || [];
    if (!f.current_ip && f.mac) f.current_ip = prefill.current_ip = this._regLookupIp(f.mac);
    if (!f.network_id && prefill.current_ip) f.network_id = nets.find((n) => ipInCidr(prefill.current_ip, n.cidr))?.id || "";
    if (!f.network_id && nets.length === 1) f.network_id = nets[0].id;
    if (!f.ip) f.ip = this._regDefaultIp();
    this._reg.busy = false;
    this._render();
    this.shadowRoot.querySelector(".regpanel")?.scrollIntoView({ block: "nearest" });
  }

  _regNet() {
    return (this._reg?.opts?.networks || []).find((n) => n.id === this._reg.form.network_id);
  }

  // The address a MAC has now, from the IP list (UniFi, ARP, reservations): online entries first.
  _regLookupIp(mac) {
    const m = String(mac || "").trim().toUpperCase().replace(/-/g, ":");
    if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(m)) return "";
    const rows = (this._sites?.[this._siteIdx]?.ipam?.networks || []).flatMap((n) => n.addresses || []);
    const hit = rows.filter((a) => (a.mac || "").toUpperCase() === m || (a.reserved_for || "").toUpperCase() === m)
      .sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0))[0];
    return hit?.ip || "";
  }

  // Use the device's current address: pick its network and offer that address first.
  _regUseCurrent(ip) {
    const f = this._reg.form, nets = this._reg.opts?.networks || [];
    f.current_ip = ip;
    const net = nets.find((n) => ipInCidr(ip, n.cidr));
    if (net) {
      f.network_id = net.id;
      f.ip = ip;
    }
  }

  // Keep the device's current address if it is in the chosen network, else the first free one in the pool.
  _regDefaultIp() {
    const n = this._regNet(), f = this._reg.form;
    if (!n) return "";
    if (f.current_ip && ipInCidr(f.current_ip, n.cidr)) return f.current_ip;
    const used = this._reg.sweep?.[n.id]?.in_use || {};
    return n.free_pool.find((ip) => !used[ip]) || n.free_other.find((ip) => !used[ip]) || "";
  }

  // Ping every address offered as free in the chosen network (from the HA host; read-only).
  async _regSweep() {
    const site = this._sites?.[this._siteIdx], n = this._regNet();
    if (!site || !n || this._reg.sweeping) return;
    this._reg.sweeping = true;
    this._reg.err = null;
    this._render();
    try {
      const res = await this._hass.callWS({ type: "ovcirrus/register_ping", entry_id: site.entry_id, network_id: n.id });
      this._reg.sweep[n.id] = { ...res, at: Date.now() };
      if (res.in_use[this._reg.form.ip] && this._reg.form.ip !== this._reg.form.current_ip) {
        this._reg.form.ip = this._regDefaultIp();
        this._reg.preview = null;
      }
    } catch (err) {
      this._reg.err = `Ping check failed: ${err?.message || err}`;
    }
    this._reg.sweeping = false;
    this._render();
  }

  _regPanel() {
    const r = this._reg, f = r.form, o = r.opts || { networks: [], unps: [] };
    const n = this._regNet();
    const opt = (v, label, sel) => `<option value="${esc(v)}"${sel ? " selected" : ""}>${esc(label)}</option>`;
    const nets = o.networks.map((x) => opt(x.id, `${x.name}${x.vlan ? ` · VLAN ${x.vlan}` : ""} · ${x.cidr}`, x.id === f.network_id)).join("");
    let ips = "", sweepLine = "";
    if (n) {
      const sw = r.sweep[n.id], used = sw?.in_use || {};
      const pool = n.free_pool.filter((ip) => !used[ip]), other = n.free_other.filter((ip) => !used[ip]);
      const busyIps = Object.keys(used).filter((ip) => ip !== f.current_ip);
      const extra = f.ip && !pool.includes(f.ip) && !other.includes(f.ip) && !busyIps.includes(f.ip) ? f.ip : null;
      const tag = sw ? " · ping-checked" : "";
      ips =
        (extra ? `<optgroup label="Current">${opt(extra, extra === f.current_ip ? `${extra} (its address now)` : extra, true)}</optgroup>` : "") +
        (pool.length ? `<optgroup label="Free in the DHCP pool (${pool.length}${n.free_pool.length >= 256 ? "+" : ""}${tag})">${pool.map((ip) => opt(ip, ip, ip === f.ip)).join("")}</optgroup>` : "") +
        (other.length ? `<optgroup label="Free outside the pool${tag}">${other.map((ip) => opt(ip, ip, ip === f.ip)).join("")}</optgroup>` : "") +
        (busyIps.length
          ? `<optgroup label="Answered a ping: in use">${busyIps
              .map((ip) => `<option value="${esc(ip)}" disabled>${esc(ip)}${used[ip].mac ? ` · ${esc(used[ip].mac)}` : ""}</option>`)
              .join("")}</optgroup>`
          : "");
      if (r.sweeping) sweepLine = `<span class="muted">Pinging ${n.free_pool.length + n.free_other.length} addresses… (takes up to ~20 s)</span>`;
      else if (sw) {
        const blocked = sw.control.tried && !sw.control.answered;
        const nUsed = Object.keys(used).length;
        sweepLine = blocked
          ? `<span class="regwarn">Pinged ${sw.checked} addresses, but none of the ${sw.control.tried} addresses known to be up answered either: pings from Home Assistant look blocked on ${esc(n.name)}, so this proves nothing. Allow ICMP (ping) from the Home Assistant host to this network in the gateway's firewall.</span>`
          : `<span class="muted">Pinged ${sw.checked} addresses ${new Date(sw.at).toLocaleTimeString()}: <b>${nUsed}</b> answered and ${nUsed === 1 ? "is" : "are"} taken out of the free list (${sw.control.answered}/${sw.control.tried} known-up addresses answered as a check).</span>`;
      } else sweepLine = `<span class="muted">“Free” means UniFi and Cirrus know nothing on it. A device with a static address they never saw would not show. The ping check needs the gateway's firewall to let the Home Assistant host ping this network.</span>`;
    }
    const unps =
      opt("", "— none: leave Cirrus as it is —", !f.unp) +
      o.unps.map((u) => opt(u.name, `${u.name}${u.vlans.length ? ` · VLAN ${u.vlans.join(", ")}` : ""}`, u.name === f.unp)).join("");
    const pv = r.preview;
    const SYS = { UniFi: "mdi:router-network", Cirrus: "mdi:cloud-outline" };
    const ACT = { create: "Create", update: "Update", coa: "Apply now" };
    const result = pv
      ? `<div class="regresult">
          ${pv.errors.length ? `<div class="regmsgs bad"><b>Would not register:</b><ul>${pv.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : ""}
          ${pv.warnings.length ? `<div class="regmsgs warn"><ul>${pv.warnings.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : ""}
          ${pv.changes.length ? `<div class="sublabel">What registering would change</div><ol class="regsteps">${pv.changes
            .map(
              (c) => `<li><div class="rshead"><ha-icon icon="${SYS[c.system] || "mdi:cog"}"></ha-icon><b>${esc(c.system)}</b><span class="pill">${esc(ACT[c.action] || c.action)}</span>${esc(c.title)}</div>
                ${(c.details || []).map((d) => `<div class="muted">${esc(d)}</div>`).join("")}
                <details><summary>Request</summary><pre>${esc(c.request.method)} ${esc(c.request.path)}\n${esc(JSON.stringify(c.request.body, null, 2))}</pre></details></li>`
            )
            .join("")}</ol>` : ""}
          ${pv.notes.length ? `<ul class="regnotes">${pv.notes.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}
        </div>`
      : "";
    return `<section class="regpanel"><div class="reghead"><b>Register a device</b><span class="pill">Preview only</span>
        <span class="muted">Nothing is changed in UniFi or Cirrus yet: this shows exactly what a registration would do.</span>
        <button class="act ghost" data-regclose>Close</button></div>
      ${r.err ? `<div class="formerr">${esc(r.err)}</div>` : ""}
      <form class="regform" data-regform>
        <label>Name<input data-reg="name" value="${esc(f.name)}" placeholder="e.g. Front door camera" required></label>
        <label>MAC address<input data-reg="mac" class="mono" value="${esc(f.mac)}" placeholder="60:74:F4:EA:F6:8E" required></label>
        <label>Network<select data-reg="network_id">${f.network_id ? "" : opt("", r.busy ? "Loading…" : "Pick a network", true)}${nets}</select></label>
        <label>Fixed IP (DHCP reservation)<select data-reg="ip" ${n ? "" : "disabled"}>${ips || opt("", n ? "No free addresses" : "Pick a network first", true)}</select></label>
        <label>UNP (Cirrus access role)<select data-reg="unp">${unps}</select></label>
        ${n ? `<div class="regsweep"><button class="act ghost" type="button" data-regsweep ${r.sweeping ? "disabled" : ""} title="Ping every free address from Home Assistant and drop the ones that answer">${r.sweeping ? "Pinging…" : "Check free addresses (ping)"}</button>${sweepLine}</div>` : ""}
        <div class="row"><button class="act" type="submit" ${r.busy ? "disabled" : ""}>${r.busy ? "Checking…" : "Preview"}</button></div>
      </form>${result}</section>`;
  }

  async _openDesigner() {
    const site = this._sites?.[this._siteIdx];
    if (!site) return;
    this._des = { form: { name: "", vlan: "", targets: [], rules: [], template: "", default_deny: true, service_groups: [] }, opts: null, preview: null, busy: true, err: null, find: { q: "", hits: null } };
    this._render();
    try {
      this._des.opts = await this._hass.callWS({ type: "ovcirrus/unp_design_options", entry_id: site.entry_id });
    } catch (err) {
      this._des.err = `Could not load the designer: ${err?.message || err}`;
    }
    this._des.busy = false;
    this._render();
  }

  _desSvcLabel(s) {
    if (!s) return "?";
    const base = s.proto === "ICMP" || !s.ports ? s.name : `${s.name} · ${s.proto} ${s.ports}`;
    return s.in_cirrus === false ? `${base} · new` : base;
  }

  _desPanel() {
    const d = this._des, f = d.form, o = d.opts || { services: [], templates: [], networks: [], targets: [], dest_kinds: {} };
    const opt = (v, label, sel, extra = "") => `<option value="${esc(v)}"${sel ? " selected" : ""}${extra}>${esc(label)}</option>`;
    const groups = {};
    // Service groups defined in this design come first (unless Cirrus already lists one by that name).
    const sgs = f.service_groups || [];
    const mine = sgs.filter((g) => g.name && !o.services.some((s) => s.id === `sg:${g.name}`))
      .map((g) => ({ id: `sg:${g.name}`, name: g.name, proto: "GROUP", ports: `${(g.services || []).length} service${(g.services || []).length === 1 ? "" : "s"}`, group: "Service groups in this design" }));
    [...mine, ...o.services].forEach((s) => (groups[s.group] = groups[s.group] || []).push(s));
    const groupable = o.services.filter((s) => ["TCP", "UDP", "TCP/UDP"].includes(s.proto) && s.ports);
    const sgEditor = sgs.length
      ? sgs.map((g, gi) => `<div class="dessg"><input data-dessg="${gi}" maxlength="32" placeholder="Group name, e.g. Web" value="${esc(g.name || "")}">
          ${(g.services || []).map((sid, j) => { const s = o.services.find((x) => x.id === sid); return `<span class="zchip">${esc(s ? this._desSvcLabel(s) : sid)} <button type="button" class="act ghost" data-dessgrm="${gi}:${j}" title="Take it out of the group">✕</button></span>`; }).join("")}
          <select data-dessgadd="${gi}">${opt("", "Add a service…", true)}${groupable.filter((s) => !(g.services || []).includes(s.id)).map((s) => opt(s.id, this._desSvcLabel(s), false)).join("")}</select>
          <button type="button" class="act ghost" data-dessgdel="${gi}" title="Delete this group from the design">✕</button></div>`).join("")
      : `<div class="muted">None yet. A group bundles TCP and UDP services (HTTP, HTTPS, DNS…) so one rule covers them all, instead of one switch rule per port.</div>`;
    const svcSelect = (r, i) =>
      `<select data-desrule="${i}" data-desk="service">${opt("any", "Anything (all traffic)", r.service === "any")}${opt("custom", "Custom protocol / port…", r.service === "custom")}${Object.entries(groups)
        .map(([g, list]) => `<optgroup label="${esc(g)}">${list.map((s) => opt(s.id, this._desSvcLabel(s), r.service === s.id)).join("")}</optgroup>`)
        .join("")}</select>`;
    const nets = o.networks.filter((n) => n.cidr);
    const destSelect = (r, i) => {
      const k = r.dest?.kind || "any", cur = k === "network" ? `network:${r.dest.network_id}` : k;
      const base = ["any", "internet", "local", "gateway", "ha"].map((x) => opt(x, (o.dest_kinds[x] || x)[0].toUpperCase() + (o.dest_kinds[x] || x).slice(1) + (x === "ha" && o.ha_ip ? ` (${o.ha_ip})` : ""), cur === x)).join("");
      return `<select data-desrule="${i}" data-desk="dest">${base}<optgroup label="Networks">${nets
        .map((n) => opt(`network:${n.id}`, `${n.name} · ${n.cidr}`, cur === `network:${n.id}`))
        .join("")}</optgroup>${opt("cidr", "An address or range…", cur === "cidr")}</select>`;
    };
    const precText = (k) => {
      const n = d.numbers?.[k];
      if (!d.numbers) return `<span class="muted">…</span>`;
      if (!n) return `<span class="muted" title="This rule has a problem; Preview says what">–</span>`;
      return n[0] === n[1] ? `${n[0]}` : `<span title="This rule becomes ${(n[0] - n[1]) / 10 + 1} switch rules">${n[0]}–${n[1]}</span>`;
    };
    const ruleRows = f.rules
      .map(
        (r, i) => `<tr><td class="num">${i + 1}</td><td class="num desprec">${precText(String(i + 1))}</td>
          <td><select data-desrule="${i}" data-desk="action">${opt("allow", "Allow", r.action === "allow")}${opt("block", "Block", r.action !== "allow")}</select></td>
          <td>${svcSelect(r, i)}${
            r.service === "custom"
              ? `<div class="desinline"><select data-desrule="${i}" data-desk="proto">${["TCP", "UDP", "TCP/UDP"].map((p) => opt(p, p, (r.custom?.proto || "TCP") === p)).join("")}</select>
                 <input data-desrule="${i}" data-desk="ports" class="mono" placeholder="e.g. 3306 or 8000-8100" value="${esc(r.custom?.ports || "")}">
                 <input data-desrule="${i}" data-desk="cname" placeholder="Name (optional)" value="${esc(r.custom?.name || "")}"></div>`
              : ""
          }${
            r.service && r.service !== "any" && !r.service.startsWith("sg:") && (o.services.find((s) => s.id === r.service)?.proto || r.custom?.proto || "TCP") !== "ICMP"
              ? `<div class="desinline"><label class="check" title="Lets the destination open connections to this port on the device (SSH, VNC…). The switch only sees the device's traffic, so this matches its replies by source port."><input type="checkbox" data-desrule="${i}" data-desk="inbound" ${r.inbound ? "checked" : ""}> Inbound: destination connects in</label></div>`
              : ""
          }<div class="desinline"><input data-desrule="${i}" data-desk="rname" maxlength="14" placeholder="Rule name (auto: to-service)" title="Names the switch rules in Cirrus, after the UNP name and number (22 characters in all)" value="${esc(r.name || "")}"></div></td>
          <td>${destSelect(r, i)}${r.dest?.kind === "cidr" ? `<div class="desinline"><input data-desrule="${i}" data-desk="cidr" class="mono" placeholder="192.168.1.10 or 10.0.0.0/8" value="${esc(r.dest.cidr || "")}"><input data-desrule="${i}" data-desk="dlabel" maxlength="12" placeholder="Label, e.g. NVR" value="${esc(r.dest.label || "")}"></div>` : ""}</td>
          <td class="desbtns"><button type="button" class="act ghost" data-desmove="${i}:-1" ${i ? "" : "disabled"} title="Move up">↑</button><button type="button" class="act ghost" data-desmove="${i}:1" ${i < f.rules.length - 1 ? "" : "disabled"} title="Move down">↓</button><button type="button" class="act ghost" data-desdel="${i}" title="Remove">✕</button></td></tr>`
      )
      .join("");
    const last = f.rules[f.rules.length - 1];
    const endsBlocked = last && last.action !== "allow" && (last.service || "any") === "any" && (last.dest?.kind || "any") === "any";
    const allowsAll = f.rules.some((r) => r.action === "allow" && (r.service || "any") === "any" && ["any", "internet"].includes(r.dest?.kind || "any"));
    const denyRow = !d.append && f.default_deny !== false && f.rules.length && !endsBlocked && !allowsAll
      ? `<tr class="desimplicit"><td class="num">${f.rules.length + 1}</td><td class="num desprec">${precText("deny")}</td><td>Block</td><td>Anything</td><td>Anywhere</td><td class="muted">added</td></tr>`
      : "";
    const hits = d.find.hits;
    const findHtml = `<div class="desfind"><input type="search" data-desfind placeholder="Find a service or port (e.g. mysql, 3306)" value="${esc(d.find.q)}">${
      hits == null ? "" : hits.length
        ? `<div class="deshits">${hits.map((h, j) => `<button type="button" class="zchip" data-deshit="${j}" title="Add an Allow rule for this">${esc(this._desSvcLabel(h))}</button>`).join("")}</div>`
        : `<span class="muted">Nothing found; use “Custom protocol / port…” instead.</span>`
    }<span class="muted">Services marked “new” aren't in Cirrus yet and would be added to its service list${o.service_ports_live === false ? " (Cirrus's list couldn't be read, so the built-in copy is used)" : ""}.</span></div>`;
    const targets = o.targets
      .map((t) => `<label class="check"><input type="checkbox" data-destarget="${esc(t.id)}" ${f.targets.includes(t.id) ? "checked" : ""}> ${esc(t.kind)} <b>${esc(t.name)}</b>${t.devices != null ? ` <span class="muted">(${t.devices} device${t.devices === 1 ? "" : "s"})</span>` : ""}</label>`)
      .join("");
    const byVlan = {};
    o.networks.filter((n) => n.vlan).forEach((n) => (byVlan[n.vlan] = byVlan[n.vlan] || []).push(n));
    const vlanNets = Object.entries(byVlan).map(([v, ns]) => ({ vlan: +v, name: ns.map((n) => n.name).join(" / "), cidr: ns.map((n) => n.cidr).join(", ") }));
    const pv = d.preview;
    const result = pv
      ? `<div class="regresult">
          ${pv.errors.length ? `<div class="regmsgs bad"><b>Can't create it like this:</b><ul>${pv.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : ""}
          ${pv.warnings.length ? `<div class="regmsgs warn"><ul>${pv.warnings.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : ""}
          ${pv.summary.length ? `<div class="sublabel">Rules, in order (first match wins)</div><div class="dessum">${pv.summary.map((x) => `<div>${esc(x)}</div>`).join("")}</div>` : ""}
          ${pv.requests.length ? `<div class="sublabel">What Cirrus would receive: ${pv.requests.length} request${pv.requests.length > 1 ? "s" : ""} (${pv.policy_count} switch rule${pv.policy_count === 1 ? "" : "s"})</div><ol class="regsteps">${pv.requests
            .map((q) => `<li><div class="rshead"><ha-icon icon="mdi:cloud-outline"></ha-icon><b>Cirrus</b><span class="pill">${q.method === "PUT" ? "Update" : q.method === "DELETE" ? "Delete" : "Create"}</span>${esc(q.purpose)}</div>
                <details><summary>Request</summary><pre>${esc(q.method)} ${esc(q.path)}\n${esc(JSON.stringify(q.body, null, 2))}</pre></details></li>`)
            .join("")}</ol>` : ""}
          ${pv.notes.length ? `<ul class="regnotes">${pv.notes.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}
          ${pv.ok && pv.requests.length && !d.applyRes ? `<div class="row"><button type="button" class="act" data-desapply ${d.applying ? "disabled" : ""} title="Send these ${pv.requests.length} requests to Cirrus. You confirm first; if Cirrus refuses one, what was already created is deleted again.">${d.applying ? (d.append ? "Adding in Cirrus…" : d.rebuild ? "Rebuilding in Cirrus…" : "Creating in Cirrus…") : `${d.append ? "Add to Cirrus" : d.rebuild ? "Rebuild in Cirrus" : "Create in Cirrus"} (${pv.requests.length} request${pv.requests.length > 1 ? "s" : ""})`}</button></div>` : ""}
        </div>`
      : "";
    const ar = d.applyRes;
    const stepList = (steps) => `<ol class="regsteps">${steps.map((x) => `<li><div class="rshead"><ha-icon icon="${x.ok ? "mdi:check-circle-outline" : "mdi:alert-circle-outline"}"></ha-icon>${esc(x.purpose)}${x.error ? ` <span style="color:var(--error-color,#db4437)">${esc(x.error)}</span>` : ""}</div></li>`).join("")}</ol>`;
    const applied = ar
      ? `<div class="regresult"><div class="regmsgs ${ar.ok ? "" : "bad"}"><b>${ar.ok ? (ar.rebuilt ? `Rebuilt ${esc(ar.name)}: ${ar.list_count} switch rules (was ${ar.old_policies?.length ?? "?"}).` : ar.appended ? `Added ${ar.policy_count} switch rule${ar.policy_count === 1 ? "" : "s"} to ${esc(ar.name)}.` : `Created ${esc(ar.name)} in Cirrus.`) : ar.deleted ? "Delete" : ar.rebuilt ? "Not rebuilt." : ar.appended ? "Not added." : "Not created."}</b>
          ${ar.missing?.length ? `<div>Not in the list when read back: ${esc(ar.missing.join(", "))}</div>` : ""}
          ${ar.warnings?.length && ar.ok ? `<ul>${ar.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}
          ${ar.read_back?.length ? `<div class="sublabel">Read back from Cirrus</div><div class="dessum mono">${ar.read_back.map((r) => `<div>${esc(r.name)} · precedence ${esc(String(r.precedence ?? "?"))}${r.text ? ` · ${esc(r.text)}` : ` · ${r.in_list ? "in the list" : "NOT in the list"} · ${esc(JSON.stringify(r.l4 || {}))}`}</div>`).join("")}</div>` : ""}
          ${ar.errors?.length ? `<ul>${ar.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}
          ${ar.ok && !ar.deleted ? `<div class="muted">It reaches the switches at their next rediscovery (up to an hour). Check it in Cirrus under Configure › Auth &amp; Automation › Access Profiles.</div>` : ""}</div>
          ${ar.steps?.length ? stepList(ar.steps) : ""}
          ${ar.undo?.length ? `<div class="sublabel">Undone</div>${stepList(ar.undo)}` : ""}</div>`
      : "";
    const made = d.opts?.created || [];
    const madeList = made.length
      ? `<div class="destargets"><div class="sublabel">UNPs created with this designer</div>${made
          .map((m) => `<div class="row"><b>${esc(m.name)}</b> <span class="muted">${esc((m.created || "").replace("T", " ").slice(0, 16))} · ${m.rules} switch rule${m.rules === 1 ? "" : "s"}</span>
            <button type="button" class="act ghost" data-desrebuild="${esc(m.name)}" ${d.applying || d.append || d.rebuild ? "disabled" : ""} title="Edit this UNP's rules; its policy list is rebuilt from them (the UNP itself stays)">Edit rules</button>
            <button type="button" class="act ghost" data-desappend="${esc(m.name)}" ${d.applying || d.append || d.rebuild ? "disabled" : ""} title="Add rules to this UNP's policy list, keeping its existing rules, or remove some">Add / remove rules</button>
            <button type="button" class="act ghost" data-desdelete="${esc(m.name)}" ${d.applying ? "disabled" : ""} title="Delete this UNP, its policy list and its switch rules from Cirrus">Delete from Cirrus</button></div>`)
          .join("")}</div>`
      : "";
    return `<section class="regpanel"><div class="reghead"><b>Design a UNP</b><span class="pill">Writes to Cirrus</span>
        <span class="muted">Preview shows exactly what it takes; nothing is sent to Cirrus until you press Create and confirm.</span>
        <button class="act ghost" data-desclose>Close</button></div>
      ${d.err ? `<div class="formerr">${esc(d.err)}</div>` : ""}
      <form class="regform" data-desform>
        ${d.rebuild ? `<div class="destargets"><div class="sublabel">Editing the rules of <b>${esc(d.rebuild.name)}</b> <span class="muted">(policy list ${esc(d.rebuild.list || "")}, ${d.rebuild.count} switch rules now)</span>
          <button type="button" class="act ghost" data-desappendcancel>Back to a new UNP</button></div>
          <div class="muted">Change, add, remove or reorder rules below. Create rebuilds the list: the new switch rules are made first, the list switches to them in one update, then the old ones are deleted. The UNP and its VLAN stay as they are.</div></div>` : d.append ? `<div class="destargets"><div class="sublabel">Adding rules to <b>${esc(d.append.name)}</b> <span class="muted">(policy list ${esc(d.append.list || "")}; its rules stay as they are)</span>
          <button type="button" class="act ghost" data-desappendcancel>Back to a new UNP</button></div>
          ${d.append.rules?.length
            ? `${d.append.drift?.length ? `<div class="regmsgs warn"><b>Changed in Cirrus since the designer last ran</b> <span class="muted">(a rebuild would replace these)</span><ul>${d.append.drift.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
              <div class="row"><button type="button" class="act ghost" data-desadopt ${d.applying ? "disabled" : ""} title="Make the stored design match the simple changes made in Cirrus, so a rebuild keeps them. Sends nothing to Cirrus; you see the list and confirm first.">${d.applying === "adopt" ? "Updating the design…" : "Keep these in the design"}</button></div></div>` : ""}
          ${d.adoptRes ? `<div class="regmsgs ${d.adoptRes.ok ? "" : "bad"}"><b>${d.adoptRes.saved ? `Design updated with ${d.adoptRes.adopted.length} change${d.adoptRes.adopted.length === 1 ? "" : "s"} from Cirrus.` : d.adoptRes.ok ? "Nothing simple enough to keep." : "Design not updated."}</b>
            ${[...(d.adoptRes.errors || []), ...(d.adoptRes.adopted || []), ...(d.adoptRes.left || []).map((x) => `Left as is: ${x}`)].length ? `<ul>${[...(d.adoptRes.errors || []), ...(d.adoptRes.adopted || []), ...(d.adoptRes.left || []).map((x) => `Left as is: ${x}`)].map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}</div>` : ""}
          <div class="sublabel">Switch rules in Cirrus now <span class="muted">(highest precedence first; tick any to remove)</span></div>
          <div class="dessum">${d.append.rules.map((r) => `<label class="check"><input type="checkbox" data-desrm="${esc(r.name)}" ${(d.append.rm || []).includes(r.name) ? "checked" : ""} ${d.applying ? "disabled" : ""}> <span class="mono">${esc(r.name)}</span> <span class="muted">· ${esc(String(r.precedence ?? "?"))} · ${esc(r.text)}</span></label>`).join("")}</div>
          <div class="row"><button type="button" class="act ghost" data-desrmgo ${!(d.append.rm || []).length || d.applying ? "disabled" : ""} title="Take the ticked rules out of the policy list and delete them from Cirrus. You see exactly what will be sent and confirm first.">${d.applying === "rm" ? "Removing in Cirrus…" : `Remove ticked from Cirrus (${(d.append.rm || []).length})`}</button></div>`
            : `<div class="dessum">${(d.append.summary || []).map((x) => `<div class="muted">${esc(x)}</div>`).join("")}</div>`}
          ${d.rmRes ? `<div class="regresult"><div class="regmsgs ${d.rmRes.ok ? "" : "bad"}"><b>${d.rmRes.ok ? `Removed ${d.rmRes.summary?.length || 0} rule${d.rmRes.summary?.length === 1 ? "" : "s"} from ${esc(d.rmRes.list || "")}${d.rmRes.list_count != null ? ` (${d.rmRes.list_count} left)` : ""}.` : "Not removed."}</b>
            ${[...(d.rmRes.errors || []), ...(d.rmRes.warnings || [])].length ? `<ul>${[...(d.rmRes.errors || []), ...(d.rmRes.warnings || [])].map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}
            ${d.rmRes.still_listed?.length ? `<div>Still in the list when read back: ${esc(d.rmRes.still_listed.join(", "))}</div>` : ""}</div>
            ${d.rmRes.steps?.length ? stepList(d.rmRes.steps) : ""}</div>` : ""}
          <div class="muted">New rules go after these and above the final “block everything else” rule.</div></div>` : `
        <label>Name<input data-des="name" value="${esc(f.name)}" placeholder="e.g. Guest-Internet" required></label>
        <label>VLAN<select data-des="vlan">${opt("", "None: AP groups use the SSID's VLAN", f.vlan === "")}${vlanNets
          .map((n) => opt(String(n.vlan), `${n.vlan} · ${n.name} · ${n.cidr}`, String(f.vlan) === String(n.vlan)))
          .join("")}${f.vlan && !vlanNets.some((n) => String(n.vlan) === String(f.vlan)) ? opt(f.vlan, `${f.vlan} (not on the gateway)`, true) : ""}${opt("other", "Another VLAN number…", false)}</select></label>
        <label>Start from<select data-destemplate>${opt("", "Pick a template…", !f.template)}${o.templates.map((t) => opt(t.id, t.name, f.template === t.id, ` title="${esc(t.description)}"`)).join("")}</select></label>
        <div class="destargets"><div class="sublabel">Apply to</div>${targets || `<span class="muted">${d.busy ? "Loading…" : "No switches or AP groups known."}</span>`}</div>`}
        <div class="desrules"><div class="sublabel">Service groups <span class="muted">made in Cirrus (with a policy service per port) when a rule uses one${o.service_groups_live === false ? "; Cirrus's groups couldn't be read, so none can be made now" : ""}</span></div>
          ${sgEditor}<div class="row"><button type="button" class="act ghost" data-dessgnew>New service group</button></div></div>
        <div class="desrules"><div class="sublabel">Access rules <span class="muted">checked top to bottom; the first that matches decides</span></div>
          ${f.rules.length ? `<table class="iptable destable"><colgroup><col style="width:28px"><col style="width:84px"><col style="width:92px"><col><col style="width:34%"><col style="width:96px"></colgroup><thead><tr><th class="num">#</th><th class="num" title="The number each switch rule gets in Cirrus. Higher wins: when several rules match, the switch applies the one with the highest number. Move rules with ↑ ↓ to change it.">Precedence</th><th>Action</th><th>Service</th><th>To</th><th></th></tr></thead><tbody>${ruleRows}${denyRow}</tbody></table>` : `<div class="muted">No rules: the UNP only sets the VLAN (as your UNPs do today).</div>`}
          ${d.append ? "" : `<label class="check desdeny" title="Switches allow anything no rule matches. With this on, a last rule blocks everything your rules don't allow, like a firewall's implicit deny."><input type="checkbox" data-desdeny ${f.default_deny !== false ? "checked" : ""}> Block everything else (like a firewall's implicit deny)</label>`}
          <div class="row"><button type="button" class="act ghost" data-desadd>Add rule</button>${findHtml}</div></div>
        <div class="row"><button class="act" type="submit" ${d.busy ? "disabled" : ""}>${d.busy ? "Checking…" : "Preview"}</button></div>
      </form>${result}${applied}${madeList}</section>`;
  }

  async _desAppendStart(name) {
    const d = this._des, site = this._sites?.[this._siteIdx];
    if (!site || !d) return;
    try {
      const res = await this._hass.callWS({ type: "ovcirrus/unp_design_load", entry_id: site.entry_id, name });
      if (!res.ok) {
        d.err = res.errors?.join(" ") || `Can't add rules to ${name}.`;
        return this._render();
      }
      d.saved = d.saved || JSON.parse(JSON.stringify(d.form));
      d.rebuild = null;
      d.append = { name, list: res.list, summary: res.summary, rules: res.rules || [], drift: res.drift_lines || [], rm: [] };
      d.form = { ...d.form, name, rules: [], template: "", service_groups: JSON.parse(JSON.stringify(res.design?.service_groups || [])) };
      d.preview = d.applyRes = d.numbers = d.rmRes = d.adoptRes = null;
      d.err = null;
    } catch (err) {
      d.err = `Couldn't load ${name}: ${err?.message || err}`;
    }
    this._render();
  }

  _desAppendStop() {
    const d = this._des;
    if (!d) return;
    if (d.saved) d.form = d.saved;
    d.saved = d.append = d.rebuild = d.preview = d.applyRes = d.numbers = d.rmRes = d.adoptRes = null;
    this._render();
  }

  async _desAdopt() {
    const d = this._des, site = this._sites?.[this._siteIdx], ap = d?.append;
    if (!site || !ap) return;
    const call = { type: "ovcirrus/unp_design_adopt", entry_id: site.entry_id, name: ap.name };
    let pv;
    try {
      pv = await this._hass.callWS(call);
    } catch (err) {
      d.adoptRes = { ok: false, errors: [`${err?.message || err}`] };
      return this._render();
    }
    if (!pv.ok || !pv.adopted?.length) {
      d.adoptRes = pv;
      return this._render();
    }
    const left = (pv.left || []).map((x) => `! Left as is: ${x}`).join("\n");
    if (!window.confirm(`Update the design of "${ap.name}" to match Cirrus?\n\n${pv.adopted.map((x) => `• ${x}`).join("\n")}${left ? `\n\n${left}` : ""}\n\nNothing is sent to Cirrus.`)) return;
    d.applying = "adopt";
    this._render();
    try {
      d.adoptRes = await this._hass.callWS({ ...call, confirm: ap.name });
      const res = await this._hass.callWS({ type: "ovcirrus/unp_design_load", entry_id: site.entry_id, name: ap.name });
      if (res.ok) Object.assign(ap, { summary: res.summary, rules: res.rules || [], drift: res.drift_lines || [] });
    } catch (err) {
      d.adoptRes = { ok: false, errors: [`${err?.message || err}`] };
    }
    d.applying = false;
    this._render();
  }

  async _desRemoveRules() {
    const d = this._des, site = this._sites?.[this._siteIdx], ap = d?.append;
    if (!site || !ap?.rm?.length) return;
    const call = { type: "ovcirrus/unp_design_remove", entry_id: site.entry_id, name: ap.name, policies: ap.rm };
    let pv;
    try {
      pv = await this._hass.callWS(call);
    } catch (err) {
      d.rmRes = { ok: false, errors: [`${err?.message || err}`] };
      return this._render();
    }
    if (!pv.ok) {
      d.rmRes = pv;
      return this._render();
    }
    const reqs = pv.requests.map((q) => `• ${q.method === "PUT" ? "Update" : "Delete"}: ${q.purpose}`).join("\n");
    const warn = [...(pv.warnings || []), ...(pv.notes || [])].map((w) => `! ${w}`).join("\n");
    if (!window.confirm(`Remove from "${ap.name}" in Cirrus?\n\n${pv.summary.join("\n")}\n\n${reqs}${warn ? `\n\n${warn}` : ""}`)) return;
    d.applying = "rm";
    this._render();
    try {
      d.rmRes = await this._hass.callWS({ ...call, confirm: ap.name });
    } catch (err) {
      d.rmRes = { ok: false, errors: [`${err?.message || err}`], steps: [] };
    }
    try {
      const res = await this._hass.callWS({ type: "ovcirrus/unp_design_load", entry_id: site.entry_id, name: ap.name });
      if (res.ok) Object.assign(ap, { summary: res.summary, rules: res.rules || [], drift: res.drift_lines || [], rm: [] });
    } catch (err) {
      /* keep the old view */
    }
    await this._desReload(site);
    d.applying = false;
    this._render();
  }

  async _desApply() {
    const d = this._des, site = this._sites?.[this._siteIdx], pv = d?.preview;
    if (!site || !pv?.ok) return;
    if (d.rebuild) {
      const name = d.rebuild.name;
      if (!window.confirm(`Rebuild the rules of "${name}" in Cirrus?\n\n${pv.old_policies.length} switch rules now, ${pv.policy_count} after.\n${pv.requests.length} requests: the new rules first, then ${pv.list} switched over to them in one update, then the old rules deleted.\nThe UNP and its VLAN don't change. The switches pick it up at their next rediscovery (up to an hour).`)) return;
      d.applying = true;
      this._render();
      try {
        d.applyRes = { ...(await this._hass.callWS(this._desCall(site, name))), rebuilt: true };
      } catch (err) {
        d.applyRes = { ok: false, rebuilt: true, errors: [`${err?.message || err}`], steps: [] };
      }
      await this._desReload(site);
      d.applying = false;
      return this._render();
    }
    if (d.append) {
      const name = d.append.name;
      if (!window.confirm(`Add ${pv.policy_count} switch rule(s) to "${name}" in Cirrus?\n\n${pv.requests.length} requests: the new rules, then ${pv.list} updated to include them. Existing rules are not changed.\nThe switches pick it up at their next rediscovery (up to an hour).`)) return;
      d.applying = true;
      this._render();
      try {
        d.applyRes = { ...(await this._hass.callWS({ type: "ovcirrus/unp_design_append", entry_id: site.entry_id, name, rules: d.form.rules, confirm: name })), appended: true };
      } catch (err) {
        d.applyRes = { ok: false, appended: true, errors: [`${err?.message || err}`], steps: [] };
      }
      await this._desReload(site);
      d.applying = false;
      return this._render();
    }
    const name = d.form.name;
    const ok = window.confirm(`Create the UNP "${name}" in Cirrus?\n\n${pv.requests.length} requests: ${pv.policy_count} switch rule(s), ${pv.policy_count ? "1 policy list, " : ""}the UNP and its assignments.\nThe switches pick it up at their next rediscovery (up to an hour).`);
    if (!ok) return;
    d.applying = true;
    this._render();
    try {
      d.applyRes = await this._hass.callWS({ type: "ovcirrus/unp_design_apply", entry_id: site.entry_id, design: this._desDesign(), confirm: name });
    } catch (err) {
      d.applyRes = { ok: false, errors: [`${err?.message || err}`], steps: [] };
    }
    await this._desReload(site);
    d.applying = false;
    this._render();
  }

  async _desDelete(name) {
    const d = this._des, site = this._sites?.[this._siteIdx];
    if (!site || !d) return;
    if (!window.confirm(`Delete the UNP "${name}" from Cirrus, with its policy list and switch rules?`)) return;
    d.applying = true;
    this._render();
    try {
      const res = await this._hass.callWS({ type: "ovcirrus/unp_design_delete", entry_id: site.entry_id, name });
      d.applyRes = { ...res, deleted: true, errors: res.ok ? [`Deleted ${name} from Cirrus.`] : res.errors };
    } catch (err) {
      d.applyRes = { ok: false, deleted: true, errors: [`${err?.message || err}`], steps: [] };
    }
    await this._desReload(site);
    d.applying = false;
    this._render();
  }

  async _desReload(site) {
    try {
      this._des.opts = await this._hass.callWS({ type: "ovcirrus/unp_design_options", entry_id: site.entry_id });
    } catch (err) {
      /* keep the old options */
    }
  }

  /** The websocket call for the designer's current mode: a new UNP, adding rules, or editing (rebuilding) one. */
  _desCall(site, confirm) {
    const d = this._des, f = d.form;
    const extra = confirm ? { confirm } : {};
    const sg = { service_groups: f.service_groups || [] };
    if (d.append) return { type: "ovcirrus/unp_design_append", entry_id: site.entry_id, name: d.append.name, rules: f.rules, ...sg, ...extra };
    if (d.rebuild) return { type: "ovcirrus/unp_design_rebuild", entry_id: site.entry_id, name: d.rebuild.name, rules: f.rules, default_deny: f.default_deny !== false, ...sg, ...extra };
    return { type: "ovcirrus/unp_design_preview", entry_id: site.entry_id, design: this._desDesign() };
  }

  async _desRebuildStart(name) {
    const d = this._des, site = this._sites?.[this._siteIdx];
    if (!site || !d) return;
    try {
      const res = await this._hass.callWS({ type: "ovcirrus/unp_design_load", entry_id: site.entry_id, name });
      if (!res.ok) {
        d.err = res.errors?.join(" ") || `Can't edit ${name}.`;
        return this._render();
      }
      d.saved = d.saved || JSON.parse(JSON.stringify(d.form));
      d.append = null;
      d.rebuild = { name, list: res.list, count: (res.rules || []).length };
      d.form = { ...d.form, name, template: "", rules: JSON.parse(JSON.stringify(res.design.rules || [])), default_deny: res.design.default_deny !== false,
                 service_groups: JSON.parse(JSON.stringify(res.design.service_groups || [])) };
      d.preview = d.applyRes = d.numbers = d.rmRes = d.adoptRes = null;
      d.err = null;
      this._desNumber();
    } catch (err) {
      d.err = `Couldn't load ${name}: ${err?.message || err}`;
    }
    this._render();
  }

  _desDesign() {
    const f = this._des.form;
    return { name: f.name, vlan: f.vlan === "" ? null : f.vlan, targets: f.targets, rules: f.rules, default_deny: f.default_deny !== false,
             service_groups: f.service_groups || [] };
  }

  // Number the rules as the preview would (precedence per design rule), without showing the whole preview.
  _desNumber() {
    clearTimeout(this._desNumT);
    const d = this._des, site = this._sites?.[this._siteIdx];
    if (!d || !site) return;
    if (!d.form.rules.length) {
      d.numbers = {};
      return;
    }
    this._desNumT = setTimeout(async () => {
      const design = JSON.stringify(this._desDesign());
      try {
        const res = await this._hass.callWS(this._desCall(site));
        if (this._des === d && JSON.stringify(this._desDesign()) === design) {
          d.numbers = res.rule_precedence || {};
          this._render();
        }
      } catch (err) {
        /* the numbers are a convenience; Preview shows any error */
      }
    }, 350);
  }

  async _desPreview() {
    const site = this._sites?.[this._siteIdx];
    if (!site || !this._des) return;
    this._des.busy = true;
    this._des.err = null;
    this._render();
    try {
      this._des.preview = await this._hass.callWS(this._desCall(site));
      this._des.numbers = this._des.preview.rule_precedence || {};
    } catch (err) {
      this._des.err = `Preview failed: ${err?.message || err}`;
    }
    this._des.busy = false;
    this._render();
  }

  async _desFind(q) {
    const site = this._sites?.[this._siteIdx];
    this._des.find = { q, hits: null };
    if (q.trim().length < 2 || !site) return this._render();
    try {
      const hits = await this._hass.callWS({ type: "ovcirrus/service_search", entry_id: site.entry_id, query: q });
      if (this._des?.find.q === q) this._des.find.hits = hits;
    } catch (err) {
      this._des.find.hits = [];
    }
    this._render();
  }

  _wireDesigner(root) {
    const d = this._des;
    root.querySelector("[data-desopen]")?.addEventListener("click", () => this._openDesigner());
    if (!d) return;
    const dirty = () => {
      d.preview = null;
      d.applyRes = null;
      d.numbers = null;
      this._render();
      this._desNumber();
    };
    root.querySelector("[data-desclose]")?.addEventListener("click", () => {
      this._des = null;
      this._render();
    });
    root.querySelector("[data-desform]")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      d.applyRes = null;
      this._desPreview();
    });
    root.querySelector("[data-desapply]")?.addEventListener("click", () => this._desApply());
    root.querySelectorAll("[data-desdelete]").forEach((b) => b.addEventListener("click", () => this._desDelete(b.dataset.desdelete)));
    root.querySelectorAll("[data-desappend]").forEach((b) => b.addEventListener("click", () => this._desAppendStart(b.dataset.desappend)));
    root.querySelectorAll("[data-desrebuild]").forEach((b) => b.addEventListener("click", () => this._desRebuildStart(b.dataset.desrebuild)));
    root.querySelector("[data-desappendcancel]")?.addEventListener("click", () => this._desAppendStop());
    root.querySelectorAll("[data-desrm]").forEach((el) => el.addEventListener("change", () => {
      const ap = d.append;
      if (!ap) return;
      const n = el.dataset.desrm;
      ap.rm = el.checked ? [...new Set([...(ap.rm || []), n])] : (ap.rm || []).filter((x) => x !== n);
      d.rmRes = null;
      this._render();
    }));
    root.querySelector("[data-desrmgo]")?.addEventListener("click", () => this._desRemoveRules());
    root.querySelector("[data-desadopt]")?.addEventListener("click", () => this._desAdopt());
    root.querySelector("[data-des='name']")?.addEventListener("change", (ev) => {
      d.form.name = ev.target.value.trim();
      dirty();
    });
    root.querySelector("[data-des='vlan']")?.addEventListener("change", (ev) => {
      let v = ev.target.value;
      if (v === "other") v = (prompt("VLAN number (1–4094)") || "").trim();
      d.form.vlan = v;
      dirty();
    });
    root.querySelector("[data-desdeny]")?.addEventListener("change", (ev) => {
      d.form.default_deny = ev.target.checked;
      dirty();
    });
    root.querySelector("[data-destemplate]")?.addEventListener("change", (ev) => {
      const t = (d.opts?.templates || []).find((x) => x.id === ev.target.value);
      if (!t) return;
      if (d.form.rules.length && !confirm(`Replace the ${d.form.rules.length} rule(s) with the “${t.name}” template?`)) return this._render();
      d.form.template = t.id;
      d.form.rules = JSON.parse(JSON.stringify(t.rules));
      dirty();
    });
    root.querySelectorAll("[data-destarget]").forEach((cb) =>
      cb.addEventListener("change", () => {
        const id = cb.dataset.destarget;
        d.form.targets = cb.checked ? [...new Set([...d.form.targets, id])] : d.form.targets.filter((x) => x !== id);
        dirty();
      })
    );
    root.querySelectorAll("[data-desrule]").forEach((el) =>
      el.addEventListener("change", () => {
        const r = d.form.rules[+el.dataset.desrule], k = el.dataset.desk, v = el.value;
        if (!r) return;
        r.custom = r.custom || {};
        if (k === "action") r.action = v;
        else if (k === "service") r.service = v;
        else if (k === "proto") r.custom.proto = v;
        else if (k === "ports") r.custom.ports = v.trim();
        else if (k === "cname") r.custom.name = v.trim();
        else if (k === "dest") r.dest = v.startsWith("network:") ? { kind: "network", network_id: v.slice(8) } : { kind: v, cidr: r.dest?.cidr };
        else if (k === "cidr") r.dest = { kind: "cidr", cidr: v.trim(), label: r.dest?.label };
        else if (k === "dlabel") r.dest = { ...r.dest, label: v.trim() || undefined };
        else if (k === "rname") r.name = v.trim() || undefined;
        else if (k === "inbound") r.inbound = el.checked || undefined;
        d.form.template = "";
        dirty();
      })
    );
    const sgList = () => (d.form.service_groups = d.form.service_groups || []);
    root.querySelector("[data-dessgnew]")?.addEventListener("click", () => {
      const taken = new Set(sgList().map((g) => g.name));
      let n = "Web", k = 2;
      while (taken.has(n) || (d.opts?.services || []).some((s) => s.id === `sg:${n}`)) n = `Web-${k++}`;
      sgList().push({ name: n, services: [] });
      dirty();
    });
    root.querySelectorAll("[data-dessg]").forEach((el) =>
      el.addEventListener("change", () => {
        const g = sgList()[+el.dataset.dessg], v = el.value.trim();
        if (!g || !v || v === g.name) return this._render();
        d.form.rules.forEach((r) => { if (r.service === `sg:${g.name}`) r.service = `sg:${v}`; });
        g.name = v;
        dirty();
      })
    );
    root.querySelectorAll("[data-dessgadd]").forEach((el) =>
      el.addEventListener("change", () => {
        const g = sgList()[+el.dataset.dessgadd];
        if (!g || !el.value) return;
        g.services = [...new Set([...(g.services || []), el.value])];
        dirty();
      })
    );
    root.querySelectorAll("[data-dessgrm]").forEach((b) =>
      b.addEventListener("click", () => {
        const [gi, j] = b.dataset.dessgrm.split(":").map(Number), g = sgList()[gi];
        if (g) g.services.splice(j, 1);
        dirty();
      })
    );
    root.querySelectorAll("[data-dessgdel]").forEach((b) =>
      b.addEventListener("click", () => {
        const g = sgList()[+b.dataset.dessgdel];
        if (!g) return;
        const users = d.form.rules.filter((r) => r.service === `sg:${g.name}`).length;
        if (users && !confirm(`${users} rule(s) use ${g.name}. Delete the group anyway? Those rules will show an error until you pick another service.`)) return;
        sgList().splice(+b.dataset.dessgdel, 1);
        dirty();
      })
    );
    root.querySelector("[data-desadd]")?.addEventListener("click", () => {
      d.form.rules.push({ action: "allow", service: "https", dest: { kind: "internet" } });
      dirty();
    });
    root.querySelectorAll("[data-desdel]").forEach((b) =>
      b.addEventListener("click", () => {
        d.form.rules.splice(+b.dataset.desdel, 1);
        dirty();
      })
    );
    root.querySelectorAll("[data-desmove]").forEach((b) =>
      b.addEventListener("click", () => {
        const [i, dir] = b.dataset.desmove.split(":").map(Number), rs = d.form.rules;
        if (rs[i + dir]) [rs[i], rs[i + dir]] = [rs[i + dir], rs[i]];
        dirty();
      })
    );
    const find = root.querySelector("[data-desfind]");
    find?.addEventListener("input", () => {
      clearTimeout(this._desFindT);
      const q = find.value;
      this._desFindT = setTimeout(() => this._desFind(q), 300);
    });
    root.querySelectorAll("[data-deshit]").forEach((b) =>
      b.addEventListener("click", () => {
        const h = d.find.hits?.[+b.dataset.deshit];
        if (!h) return;
        const known = (d.opts?.services || []).some((s) => s.id === h.id);
        d.form.rules.push(
          known
            ? { action: "allow", service: h.id, dest: { kind: "any" } }
            : { action: "allow", service: "custom", custom: { proto: h.proto === "TCP/UDP" ? "TCP/UDP" : h.proto, ports: h.ports, name: h.name.replace(/ \(IANA\)$/, "") }, dest: { kind: "any" } }
        );
        d.find = { q: "", hits: null };
        dirty();
      })
    );
  }

  async _regPreview() {
    const site = this._sites?.[this._siteIdx];
    if (!site || !this._reg) return;
    const f = this._reg.form;
    this._reg.busy = true;
    this._reg.err = null;
    this._render();
    try {
      this._reg.preview = await this._hass.callWS({
        type: "ovcirrus/register_preview", entry_id: site.entry_id,
        name: f.name || "", mac: f.mac || "", network_id: f.network_id || null, ip: f.ip || null, unp: f.unp || null,
      });
    } catch (err) {
      this._reg.err = `Preview failed: ${err?.message || err}`;
    }
    this._reg.busy = false;
    this._render();
    this.shadowRoot.querySelector(".regresult")?.scrollIntoView({ block: "nearest" });
  }

  // ---------- access: Cirrus UNPs and the gateway firewall (read-only) ----------
  _unpAssignments(u) {
    const list = u.assignments || [];
    if (!list.length)
      return (u.assigned || []).map((a) => `<div>${esc(a)}</div>`).join("") || `<span class="muted">not assigned</span>`;
    return list
      .map((a) => {
        let map = "";
        if (a.vlans?.length) map = a.vlans.map((v) => `<span class="vchip static" style="--c:${vlanColor(v)}"><i></i>${esc(v)}</span>`).join(" ");
        else if (a.ssid_vlan) map = `<span class="muted">→ SSID VLAN</span>`;
        else if (a.mapping) map = `<span class="muted">${esc(a.mapping)}</span>`;
        else if (u.detailed === false) map = `<span class="muted" title="Cirrus didn't return this UNP's detail">VLAN ?</span>`;
        const tip = `${a.kind} ${a.target}${a.in_use?.length ? ` · used by ${a.in_use.map((t) => (t === "SSID" ? "an SSID" : t)).join(", ")}` : ""}`;
        const bad = a.status && a.status !== "SUCCESSFUL" ? ` <span class="regwarn">· ${esc(a.status.toLowerCase())}</span>` : "";
        return `<div class="unpassign" title="${esc(tip)}">${a.kind === "AP group" ? "APs" : esc(a.kind)} <b>${esc(a.target.match(/\(([^)]+)\)$/)?.[1] || a.target)}</b> ${map}${bad}</div>`;
      })
      .join("");
  }

  _accessView(site) {
    const fw = site?.firewall || {}, unps = site?.unp_details || [];
    const zones = fw.zones || [], zname = Object.fromEntries(zones.map((z) => [z.id, z.name]));
    const anyRules = unps.some((u) => u.policy_list);
    const VERB = { ALLOW: "Allow", BLOCK: "Block", REJECT: "Reject", NONE: "–" };
    const zchip = (zid, label) =>
      zid ? `<button class="zchip${this._fwSrc === zid && !this._fwDst ? " on" : ""}" data-fwzone="${esc(zid)}" title="Show the rules for traffic from this zone">${esc(label || zname[zid] || zid)}</button>` : "";
    const builtin = (u) => /^(devProf|default)/.test(u.name);
    const nBuiltin = unps.filter(builtin).length;
    const unpRows = unps
      .filter((u) => this._unpBuiltin || !builtin(u) || u.clients)
      .map(
        (u) => `<tr><td><b>${esc(u.name)}</b>${u.status && u.status !== "SUCCESSFUL" ? `<div class="muted">${esc(u.status)}</div>` : ""}</td>
          <td>${this._unpAssignments(u)}</td>
          <td>${
            u.networks?.length
              ? u.networks
                  .map((n) => `<div title="From ${esc(n.how || "Cirrus")}">${n.vlan != null ? `<span class="vchip static" style="--c:${vlanColor(n.vlan)}"><i></i>${esc(n.vlan)}</span> ` : ""}${esc(n.network)} <span class="mono muted">${esc(n.cidr)}</span> ${zchip(n.zone_id, n.zone)}</div>`)
                  .join("")
              : u.vlans?.length ? u.vlans.map((v) => `<span class="vchip static" style="--c:${vlanColor(v)}"><i></i>${esc(v)}</span>`).join(" ")
              : (u.assignments || []).some((a) => a.ssid_vlan) ? `<span class="muted" title="Every assignment leaves the VLAN unset, so wireless devices stay on their SSID's VLAN (see Wireless networks below)">SSID's VLAN</span>`
              : `<span class="muted" title="Cirrus doesn't report the VLAN; it shows once a device is online in this UNP">not known yet</span>`
          }</td>
          <td class="num">${u.clients || 0}</td>
          <td>${[
            u.policy_list ? `Rules: ${esc(u.policy_list)}` : `<span class="muted">no access rules</span>`,
            u.captive_portal ? `Captive portal: ${esc(u.captive_portal)}` : "",
            u.bandwidth ? `Bandwidth: ${esc(Object.values(u.bandwidth).join(" / "))}` : "",
          ].filter(Boolean).map((x) => `<div>${x}</div>`).join("")}</td></tr>`
      )
      .join("");
    const unpSection = `${this._des ? this._desPanel() : ""}<section class="net"><div class="nethead static"><ha-icon icon="mdi:badge-account-outline"></ha-icon><b>UNPs (Cirrus access roles)</b><span class="muted">${unps.length} profile${unps.length === 1 ? "" : "s"}</span>${this._isAdmin && !this._des ? `<button class="act" data-desopen title="Design a new UNP with access rules, preview what Cirrus needs, then create it">Design a UNP</button>` : ""}</div>
      ${unps.length && !anyRules ? `<div class="fwnote">None of these UNPs has Cirrus access rules (a policy list): each one only picks the VLAN a device lands on. What that VLAN can reach is decided by the gateway's firewall below. Click a zone to see its rules.</div>` : ""}
      ${nBuiltin ? `<div class="fwnote"><label class="check"><input type="checkbox" data-unpbuiltin ${this._unpBuiltin ? "checked" : ""}> Show Cirrus's ${nBuiltin} built-in profiles (devProf…, default…)</label></div>` : ""}
      ${unps.length ? `<table class="iptable fwtable"><thead><tr><th>UNP</th><th>Assigned to · VLAN</th><th>VLAN → network · zone</th><th class="num">Online</th><th>Other settings</th></tr></thead><tbody>${unpRows}</tbody></table>` : `<div class="empty">${esc(site?.access_error || "No UNPs from Cirrus.")}</div>`}</section>`;

    const ssids = site?.ssids || [];
    const ssidSection = ssids.length
      ? `<section class="net"><div class="nethead static"><ha-icon icon="mdi:wifi"></ha-icon><b>Wireless networks (SSIDs)</b><span class="muted">as their connected devices show them</span></div>
        <div class="fwnote">A wireless device whose UNP sets no VLAN (or that has no UNP) lands on its SSID's VLAN: tagged, or untagged on the AP port's native VLAN.</div>
        <table class="iptable fwtable"><thead><tr><th>SSID</th><th class="num">Devices</th><th>VLAN</th><th>Network · zone</th><th>UNPs in use</th></tr></thead><tbody>${ssids
          .map((x) => `<tr><td><b>${esc(x.ssid)}</b></td><td class="num">${x.clients}</td>
            <td>${Object.entries(x.vlans).map(([v, n]) => v === "untagged" ? `<div>untagged <span class="muted">(AP native VLAN) · ${n}</span></div>` : `<div><span class="vchip static" style="--c:${vlanColor(v)}"><i></i>${esc(v)}</span> <span class="muted">${n}</span></div>`).join("")}</td>
            <td>${x.nets.map((n) => `<div>${n.vlan != null ? `<span class="vchip static" style="--c:${vlanColor(n.vlan)}"><i></i>${esc(n.vlan)}</span> ` : ""}${esc(n.network)} <span class="mono muted">${esc(n.cidr)}</span> ${zchip(n.zone_id, n.zone)} <span class="muted">${n.clients}</span></div>`).join("") || `<span class="muted">–</span>`}</td>
            <td>${Object.entries(x.unps).map(([u, n]) => `<div>${u === "(none)" ? `<span class="muted">no UNP → SSID VLAN</span>` : esc(u)} <span class="muted">${n}</span></div>`).join("")}</td></tr>`)
          .join("")}</tbody></table></section>`
      : "";
    const errs = Object.entries(fw.errors || {});
    const errLine = errs.length ? `<div class="fwnote muted">Couldn't read from the gateway: ${errs.map(([k, v]) => `${esc(k.replace("_", " "))} (${esc(v)})`).join("; ")}</div>` : "";
    let fwBody = "";
    if (fw.model === "zones") {
      const cell = (src, dst) => {
        const c = fw.matrix?.[src]?.[dst];
        if (!c || !c.rules.length) return `<td class="fwcell none">–</td>`;
        const cls = c.verdict === "ALLOW" ? "allow" : c.return_only ? "ret" : c.verdict === "NONE" ? "none" : "block";
        const label = c.verdict === "ALLOW" ? "Allow" : c.return_only ? "Return only" : VERB[c.verdict] || c.verdict;
        const sel = this._fwSrc === src && this._fwDst === dst;
        const dim = (this._fwSrc && this._fwSrc !== src) || (this._fwDst && this._fwDst !== dst);
        return `<td class="fwcell ${cls}${sel ? " sel" : ""}${dim ? " dim" : ""}"><button data-fwcell="${esc(src)}|${esc(dst)}" title="${c.rules.length} rule${c.rules.length === 1 ? "" : "s"}">${label}${c.exceptions ? `<small>${c.exceptions} exception${c.exceptions === 1 ? "" : "s"}</small>` : ""}</button></td>`;
      };
      const rowsZ = zones;
      const matrix = `<div class="fwscroll"><table class="fwmatrix"><thead><tr><th class="corner">From ↓ · To →</th>${zones.map((z) => `<th>${esc(z.name)}</th>`).join("")}</tr></thead><tbody>${rowsZ
        .map((z) => `<tr><th>${esc(z.name)}</th>${zones.map((d) => cell(z.id, d.id)).join("")}</tr>`)
        .join("")}</tbody></table></div>`;
      const zoneList = `<div class="fwzones">${zones
        .map((z) => `<div><b>${esc(z.name)}</b> ${z.networks.length ? z.networks.map((n) => `${n.vlan != null ? `<span class="vchip static" style="--c:${vlanColor(n.vlan)}"><i></i>${esc(n.vlan)}</span>` : ""}${esc(n.name)}`).join(", ") : `<span class="muted">${z.key === "external" ? "internet / WAN" : z.key === "gateway" ? "the gateway itself" : "no networks"}</span>`}</div>`)
        .join("")}</div>`;
      const zopt = (sel) => `<option value="">Any zone</option>` + zones.map((z) => `<option value="${esc(z.id)}"${sel === z.id ? " selected" : ""}>${esc(z.name)}</option>`).join("");
      const q = (this._fwText || "").trim().toLowerCase();
      const filtering = !!(this._fwSrc || this._fwDst || q || this._fwCustom);
      const match = (p) =>
        (!this._fwSrc || p.src_zone === this._fwSrc) && (!this._fwDst || p.dst_zone === this._fwDst) && (!this._fwCustom || !p.predefined) &&
        (!q || [p.name, p.description, p.src, p.dst, p.protocol, p.action, p.state].join(" ").toLowerCase().includes(q));
      const hits = filtering ? (fw.policies || []).filter(match) : [];
      const groups = new Map();
      hits.forEach((p) => {
        const k = `${p.src_zone}|${p.dst_zone}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(p);
      });
      const order = new Map(zones.map((z, i) => [z.id, i]));
      const keys = [...groups.keys()].sort((a, b) => {
        const [a1, a2] = a.split("|"), [b1, b2] = b.split("|");
        return (order.get(a1) ?? 99) - (order.get(b1) ?? 99) || (order.get(a2) ?? 99) - (order.get(b2) ?? 99);
      });
      const ruleRow = (p) => `<tr class="${p.enabled ? "" : "off"}${p.predefined ? " builtin" : ""}"><td class="num">${p.pos}</td>
              <td>${esc(p.name)}${p.predefined ? ` <span class="pill">built-in</span>` : ""}${p.enabled ? "" : ` <span class="pill">off</span>`}${p.logging ? ` <span class="pill">logged</span>` : ""}${p.schedule !== "ALWAYS" ? ` <span class="pill">scheduled</span>` : ""}${p.description ? `<div class="muted">${esc(p.description)}</div>` : ""}</td>
              <td><span class="pill fw ${p.action.toLowerCase()}">${esc(VERB[p.action] || p.action)}</span>${p.state ? `<div class="muted">${esc(p.state)}</div>` : ""}</td>
              <td>${esc(p.src)}</td><td>${esc(p.dst)}</td><td>${esc(p.protocol || "any")}${p.ip_version && p.ip_version !== "BOTH" ? ` <span class="muted">${esc(p.ip_version)}</span>` : ""}</td></tr>`;
      const filterBar = `<div class="fwfilter">
          <label>From<select data-fwsrc>${zopt(this._fwSrc)}</select></label>
          <span class="arrow">→</span>
          <label>To<select data-fwdst>${zopt(this._fwDst)}</select></label>
          <input type="search" class="filter" data-fwtext placeholder="Filter rules: name, address, port…" value="${esc(this._fwText || "")}">
          <label class="check"><input type="checkbox" data-fwcustom ${this._fwCustom ? "checked" : ""}> Your rules only</label>
          ${filtering ? `<button class="act ghost" data-fwclear>Clear</button>` : ""}
          <span class="muted">${filtering ? `${hits.length} rule${hits.length === 1 ? "" : "s"}` : "Pick zones, or click a cell above"}</span></div>`;
      const detail = !filtering
        ? ""
        : keys.length
          ? keys
              .map((k) => {
                const [src, dst] = k.split("|");
                // position = where the rule sits in the gateway's full order for this zone pair
                const full = (fw.policies || []).filter((p) => p.src_zone === src && p.dst_zone === dst).sort((a, b) => a.index - b.index);
                const pos = new Map(full.map((p, i) => [p.id, i + 1]));
                const c = fw.matrix?.[src]?.[dst] || {};
                const verdict = c.verdict === "ALLOW" ? "allow" : c.return_only ? "return only" : (VERB[c.verdict] || "").toLowerCase();
                return `<div class="sublabel">${esc(zname[src] || src)} → ${esc(zname[dst] || dst)}${verdict ? ` <span class="muted">· otherwise ${esc(verdict)}</span>` : ""}</div>
                  <table class="iptable fwtable"><thead><tr><th>#</th><th>Rule</th><th>Action</th><th>From</th><th>To</th><th>Protocol</th></tr></thead><tbody>${groups
                    .get(k)
                    .sort((a, b) => a.index - b.index)
                    .map((p) => ruleRow({ ...p, pos: pos.get(p.id) }))
                    .join("")}</tbody></table>`;
              })
              .join("")
          : `<div class="muted fwnote">No rules match.</div>`;
      fwBody = `<div class="fwnote muted">Each cell is what the gateway does with new traffic from the row's zone to the column's zone. “Return only” means replies to traffic the other side started are let back in. Click a cell, or use the filter, for the rules behind it (# is the order the gateway checks them in).</div>${matrix}${zoneList}${filterBar}<div class="fwrules">${detail}</div>`;
    } else if (fw.model === "legacy" || (fw.rules || []).length) {
      const sets = {};
      (fw.rules || []).forEach((r) => (sets[r.ruleset] = sets[r.ruleset] || []).push(r));
      fwBody = Object.keys(sets).length
        ? Object.entries(sets)
            .map(([rs, rows]) => `<div class="sublabel">${esc(rs)}</div><table class="iptable fwtable"><thead><tr><th>#</th><th>Rule</th><th>Action</th><th>From</th><th>To</th><th>Protocol</th></tr></thead><tbody>${rows
              .map((r) => `<tr class="${r.enabled ? "" : "off"}"><td class="num">${r.index}</td><td>${esc(r.name)}${r.state ? `<div class="muted">${esc(r.state)}</div>` : ""}</td><td><span class="pill fw ${r.action === "ACCEPT" ? "allow" : "block"}">${esc(r.action)}</span></td><td>${esc(r.src)}</td><td>${esc(r.dst)}</td><td>${esc(r.protocol || "any")}</td></tr>`)
              .join("")}</tbody></table>`)
            .join("")
        : `<div class="muted fwnote">No custom firewall rules; the gateway's defaults apply.</div>`;
    } else {
      fwBody = `<div class="empty">${errs.length ? "The gateway's firewall could not be read with this UniFi account." : "No firewall data yet. Connect the UniFi gateway (integration Configure → UniFi gateway)."}</div>`;
    }
    const tr = fw.traffic_rules || [], pf = fw.port_forwards || [];
    const extra =
      (tr.length
        ? `<div class="sublabel">Traffic rules</div><table class="iptable fwtable"><thead><tr><th>Rule</th><th>Action</th><th>Who</th><th>What</th></tr></thead><tbody>${tr
            .map((r) => `<tr class="${r.enabled ? "" : "off"}"><td>${esc(r.name)}${r.schedule !== "ALWAYS" ? ` <span class="pill">scheduled</span>` : ""}</td><td><span class="pill fw ${r.action === "ALLOW" ? "allow" : "block"}">${esc(VERB[r.action] || r.action)}</span></td><td>${esc(r.who)}</td><td>${esc(r.what)}</td></tr>`)
            .join("")}</tbody></table>`
        : "") +
      (pf.length
        ? `<div class="sublabel">Port forwards (internet → inside)</div><table class="iptable fwtable"><thead><tr><th>Name</th><th>WAN port</th><th>To</th><th>Protocol</th><th>From</th></tr></thead><tbody>${pf
            .map((f) => `<tr class="${f.enabled ? "" : "off"}"><td>${esc(f.name)}</td><td class="mono">${esc(f.wan_port)}</td><td class="mono">${esc(f.to)}</td><td>${esc(f.protocol)}</td><td>${esc(f.from)}</td></tr>`)
            .join("")}</tbody></table>`
        : "");
    return `<div class="listbar"><span class="muted">Nothing here changes Cirrus or the gateway except the UNP designer's Create and Delete, which ask first. UNPs from Cirrus; firewall from the UniFi gateway (refreshed every 5 minutes).</span></div>
      ${unpSection}${ssidSection}
      <section class="net"><div class="nethead static"><ha-icon icon="mdi:wall-fire"></ha-icon><b>Gateway firewall</b><span class="muted">${fw.model === "zones" ? `zone-based · ${zones.length} zones · ${(fw.policies || []).filter((p) => !p.predefined).length} custom rules` : fw.model === "legacy" ? "rule sets" : ""}</span></div>
        ${errLine}<div class="fwbody">${fwBody}${extra}</div></section>`;
  }

  _alertsView(site) {
    if (site?.alerts_error) return `<div class="empty">${esc(site.alerts_error)}</div>`;
    const all = site?.alerts || [];
    const SEVS = ["critical", "major", "minor", "warning", "info"];
    const shown = all.filter((a) => this._showAcked || !a.acknowledged);
    const counts = {};
    shown.forEach((a) => (counts[a.severity || "other"] = (counts[a.severity || "other"] || 0) + 1));
    const rows = shown.filter((a) => this._alertSev === "all" || (a.severity || "other") === this._alertSev);
    const sevBtn = (k, label, n) =>
      `<button class="vchip sev ${esc(k)}${this._alertSev === k ? " on" : ""}" data-sev="${esc(k)}"><i></i>${esc(label)}<span>${n}</span></button>`;
    const sevs = [...SEVS.filter((k) => counts[k]), ...Object.keys(counts).filter((k) => !SEVS.includes(k))];
    const canAck = this._isAdmin && !this._ackBusy;
    const macCell = (mac) => {
      if (!mac) return "";
      const n = this._macOnMap(mac);
      return n ? `<a href="#" data-goto="${esc(mac)}" title="Show on the map">${esc(n.name)}</a>` : `<span class="mono">${esc(mac)}</span>`;
    };
    return `<div class="listbar">${sevBtn("all", "All", shown.length)}${sevs.map((k) => sevBtn(k, k[0].toUpperCase() + k.slice(1), counts[k])).join("")}
        <input type="search" class="filter" data-filter="alerts" placeholder="Filter alerts" value="${esc(this._alertFilter || "")}">
        <label class="check"><input type="checkbox" data-acked ${this._showAcked ? "checked" : ""}> Show acknowledged</label>
        ${canAck && rows.some((a) => !a.acknowledged) ? `<button class="act" data-ackshown title="Acknowledge every unacknowledged alert in this list, here and in Cirrus">Acknowledge shown</button>` : ""}
        ${this._ackBusy ? `<span class="muted">Acknowledging…</span>` : ""}${this._ackError ? `<span class="ackerr">${esc(this._ackError)}</span>` : ""}</div>
      ${
        rows.length
          ? `<table class="iptable alerts"><colgroup><col style="width:110px"><col style="width:100px"><col><col style="width:22%"><col style="width:18%">${this._isAdmin ? `<col style="width:44px">` : ""}</colgroup><thead><tr><th>When</th><th>Severity</th><th>Alert</th><th>Device</th><th>Client</th>${this._isAdmin ? "<th></th>" : ""}</tr></thead><tbody>${rows
              .map((a) => {
                const q = [a.type, a.reason, a.device, a.client_mac, a.ssid, a.site].filter(Boolean).join(" ").toLowerCase();
                const when = a.time ? new Date(a.time * 1000).toLocaleString() : "";
                const open = this._alertOpen === a.id;
                return `<tr class="alertrow${a.acknowledged ? " acked" : ""}${open ? " open" : ""}" data-q="${esc(q)}" data-alert="${esc(a.id)}" data-open="${a.acknowledged ? "" : "1"}" title="Click for details"><td title="${esc(when)}">${esc(ago(a.time))}</td>
                  <td><span class="pill sev ${esc(a.severity || "")}">${esc(a.severity || "–")}</span></td>
                  <td><b>${esc(a.type || "Alert")}</b>${a.source === "insight" ? ` <span class="pill insight" title="Found by Home Assistant in the link stats history, not by Cirrus">Insight</span>` : ""}${a.reason ? `<div class="muted">${esc(a.reason)}</div>` : ""}</td>
                  <td>${a.device_mac && this._macOnMap(a.device_mac) ? macCell(a.device_mac) : esc(a.device || "")}${a.ssid ? `<div class="muted">${esc(a.ssid)}</div>` : ""}</td>
                  <td>${macCell(a.client_mac)}</td>${
                    this._isAdmin
                      ? `<td>${a.acknowledged ? `<ha-icon class="ackd" icon="mdi:check" title="Acknowledged"></ha-icon>` : `<button class="ackbtn" data-ack="${esc(a.id)}" ${canAck ? "" : "disabled"} title="${a.source === "insight" ? "Dismiss for a day" : "Acknowledge (also in Cirrus)"}"><ha-icon icon="mdi:check"></ha-icon></button>`}</td>`
                      : ""
                  }</tr>${open ? `<tr class="alertdetail" data-q="${esc(q)}"><td colspan="${this._isAdmin ? 6 : 5}">${this._alertDetail(a, all)}</td></tr>` : ""}`;
              })
              .join("")}</tbody></table>`
          : `<div class="empty">${all.length ? "No alerts match." : "No alerts from Cirrus and no link insights for this site."}</div>`
      }`;
  }

  _alertDetail(a, all) {
    const kv = (rows) =>
      rows.filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `<div class="k">${esc(k)}</div><div>${v}</div>`).join("");
    const when = (t) => (t ? new Date(t * 1000).toLocaleString() : "");
    const isoWhen = (v) => { const t = Date.parse(v); return isNaN(t) ? esc(v) : esc(new Date(t).toLocaleString()); };
    const nodeBox = (mac, title) => {
      if (!mac) return "";
      const n = this._macOnMap(mac);
      if (!n) return `<div class="adbox"><h4>${esc(title)}</h4><div class="mono">${esc(mac)}</div><div class="muted">Not on the map now (offline or not seen).</div></div>`;
      const det = (n.details || []).filter(([k]) => !/^(MAC|Name)$/i.test(k)).slice(0, 12);
      return `<div class="adbox"><h4>${esc(title)}</h4><div><a href="#" data-goto="${esc(mac)}">${esc(n.name)}</a> <span class="mono muted">${esc(mac)}</span></div>
        <div class="adkv">${kv(det.map(([k, v]) => [k, esc(v)]))}</div></div>`;
    };
    const related = (key, label) => {
      const v = a[key];
      if (!v) return "";
      const others = all.filter((x) => x.id !== a.id && x[key] === v);
      if (!others.length) return `<div class="muted">No other alerts for this ${label} in the last 7 days.</div>`;
      const byType = {};
      others.forEach((x) => (byType[x.type || "Alert"] = (byType[x.type || "Alert"] || 0) + 1));
      return `<div><b>${others.length}</b> other alert${others.length > 1 ? "s" : ""} for this ${label} in the last 7 days: ${Object.entries(byType)
        .sort((p, q) => q[1] - p[1]).map(([t, n]) => `${esc(t)} <span class="muted">×${n}</span>`).join(", ")}</div>`;
    };
    if (a.source === "insight") {
      const site = this._sites?.[this._siteIdx];
      const wifi = String(a.key || "").startsWith("wifi:");
      if (wifi && !this._histMetric) this._histMetric = a.rule === "signal" ? "signal" : "rate";
      return `<div class="alertdet"><div class="adbox wide"><h4>${esc(a.type)}</h4><div>${esc(a.reason || "")}</div>
          <div class="muted">First seen ${esc(when(a.time))}. Found by Home Assistant in the link stats history; it clears by itself when the link is back to normal.</div>
          <div class="conn">${this._linkGraph(a.key, site, wifi, a.client_mac)}</div></div>
        ${nodeBox(a.device_mac, "Device")}${nodeBox(a.client_mac, "Client")}</div>`;
    }
    const d = this._alertDet?.[a.id];
    let cirrus;
    if (!d || d.loading) cirrus = `<div class="muted">Loading more from Cirrus…</div>`;
    else if (d.error) cirrus = `<div class="ackerr">${esc(d.error)}</div>`;
    else {
      const f = d.fields || {};
      const occ = f.recordCount || f.recurrence;
      const main = kv([
        ["Category", esc(d.category || "")],
        ["Description", f.description && f.description !== a.reason ? esc(f.description) : ""],
        ["First seen", f.firstOccurence ? isoWhen(f.firstOccurence) : ""],
        ["Last seen", f.lastOccurence ? isoWhen(f.lastOccurence) : ""],
        ["Occurrences", occ > 1 ? esc(occ) : ""],
        ["Code", esc(f.code || "")],
        ["Source", esc(f.source || "")],
        ["Device IP", f.deviceIp ? `<span class="mono">${esc(f.deviceIp)}</span>` : ""],
        ["Radio / VAP", esc(f.vap || "")],
        ["Firmware", esc(f.version || "")],
        ["Alert enabled", d.definition ? (d.definition.isEnabled === false ? "no" : "yes") : ""],
      ]);
      const hist = d.client_history;
      const histHtml = hist == null ? "" : hist.length
        ? `<div class="adbox wide"><h4>This client's alerts in Cirrus (30 days) <span class="muted">${d.client_total || hist.length}${(d.client_total || 0) > 25 ? ", newest 25 shown" : ""}</span></h4><table class="adhist">${hist.slice(0, 25)
            .map((h) => `<tr class="${h.acknowledged ? "acked" : ""}${h.id === a.id ? " cur" : ""}"><td>${esc(when(h.time))}</td><td><span class="pill sev ${esc(h.severity || "")}">${esc(h.severity || "–")}</span></td><td>${esc(h.type || "")}${h.reason ? ` <span class="muted">${esc(h.reason)}</span>` : ""}</td><td>${esc(this._nodeByIp(h.device)?.name || h.device || "")}${h.ssid ? ` <span class="muted">${esc(h.ssid)}</span>` : ""}</td></tr>`)
            .join("")}</table></div>`
        : `<div class="adbox wide"><h4>This client's alerts in Cirrus (30 days)</h4><div class="muted">None other than this.</div></div>`;
      const errs = Object.entries(d.errors || {}).map(([k, e]) => `<div class="muted">Couldn't read ${k === "client_history" ? "the client's alert history" : "alert definitions"}: ${esc(e)}</div>`).join("");
      const allRows = Object.entries(f).sort(([p], [q]) => p.localeCompare(q)).map(([k, v]) => [k, `<span class="mono">${esc(v)}</span>`]);
      cirrus = `${main ? `<div class="adkv">${main}</div>` : ""}${histHtml}${errs}
        <details class="adraw"><summary>Every field Cirrus sent (${allRows.length})</summary><div class="adkv">${kv(allRows)}</div></details>`;
    }
    return `<div class="alertdet">
      <div class="adbox"><h4>Alert</h4><div class="adkv">${kv([
        ["When", esc(when(a.time))],
        ["Type", esc(a.type || "")],
        ["Reason", esc(a.reason || "")],
        ["SSID", esc(a.ssid || "")],
        ["Site", esc(a.site || "")],
        ["Status", a.acknowledged ? "acknowledged" : "open"],
      ])}</div>${related("device_mac", "device")}${related("client_mac", "client")}</div>
      ${nodeBox(a.device_mac, "Device")}${nodeBox(a.client_mac, "Client")}
      <div class="adbox wide"><h4>From Cirrus</h4>${cirrus}</div></div>`;
  }

  async _toggleAlert(id) {
    this._alertOpen = this._alertOpen === id ? null : id;
    this._alertDet = this._alertDet || {};
    const site = this._sites?.[this._siteIdx];
    if (this._alertOpen && site && !String(id).startsWith("ins:") && !this._alertDet[id]?.fields) {
      this._alertDet[id] = { loading: true };
      this._render();
      try {
        this._alertDet[id] = await this._hass.callWS({ type: "ovcirrus/alert_details", entry_id: site.entry_id, alert_id: id });
      } catch (err) {
        this._alertDet[id] = { error: `Couldn't load more from Cirrus: ${err?.message || err}` };
      }
    }
    this._render();
  }

  async _ackAlerts(ids) {
    const site = this._sites?.[this._siteIdx];
    if (!site || !ids.length || this._ackBusy) return;
    this._ackBusy = true;
    this._ackError = null;
    this._render();
    try {
      await this._hass.callWS({ type: "ovcirrus/ack_alerts", entry_id: site.entry_id, ids });
    } catch (err) {
      this._ackError = `Not acknowledged: ${err?.message || err}`;
    }
    this._ackBusy = false;
    await this._fetch();
  }

  _applyListFilter(kind) {
    const q = ((kind === "ip" ? this._ipFilter : this._alertFilter) || "").trim().toLowerCase();
    this.shadowRoot.querySelectorAll(".listview tr[data-q]").forEach((tr) => {
      tr.hidden = !!q && !q.split(/\s+/).every((w) => tr.dataset.q.includes(w));
    });
  }

  _applyServerView(view) {
    this._serverView = view || {};
    if (!this._local?.font && viewText(view)) this._tp = viewText(view);
    const cs = sizeFrom(view.clients, view.client, CS_MIN, CS_MAX);
    const ds = sizeFrom(view.devices, view.device, DS_MIN, DS_MAX);
    if (!this._local?.client && cs) this._cs = cs;
    if (!this._local?.device && ds) this._ds = ds;
  }

  _chartBlock(u, port, range) {
    const p = (u.ports || []).find((x) => x.ifname === port) || {};
    const wan = p.role === "wan";
    const title = wan && /^Port \d+$/.test(p.name || "") ? "WAN" : p.name || port;
    const dnLabel = wan ? "Download" : `To ${p.name || port}`, upLabel = wan ? "Upload" : `From ${p.name || port}`;
    const pts = ratePoints(range, port);
    const last = pts[pts.length - 1];
    const now = (k) => (last ? fmtRate(last[k]) : "–");
    return `<div class="uchead"><b>${esc(title)}</b><span class="muted">${esc(port)}${wan && title !== "WAN" ? " · WAN" : ""}</span>
        <span class="rchips">${this._shownRanges()
          .map((k) => `<button class="rchip${k === range ? " on" : ""}" data-rrange="${k}">${RANGE_INFO[k].label}</button>`)
          .join("")}</span></div>
      <div class="ulegend"><span><i class="key dn"></i>↓ ${esc(dnLabel)} <b data-now="dn">${esc(now(1))}</b></span><span><i class="key up"></i>↑ ${esc(upLabel)} <b data-now="up">${esc(now(2))}</b></span></div>
      <div class="uchartwrap" data-port="${esc(port)}" data-range="${range}" data-dn="${esc(dnLabel)}" data-up="${esc(upLabel)}">${bandwidthChart(pts, range, dnLabel, upLabel)}<div class="utip" hidden></div></div>`;
  }

  // Gateway details from the UniFi controller: port table, Internet and health.
  _unifiBlock(sel) {
    const u = sel?.unifi;
    if (!u) return "";
    const range = this._chartRange();
    const port = this._rPort || (u.ports || []).find((p) => p.role === "wan")?.ifname || u.ports?.[0]?.ifname;
    const pct = (v) => (num(v) === null ? "" : `${Math.round(v)}%`);
    const bytes = (v) => (num(v) === null ? "" : v >= 1e9 ? `${(v / 1e9).toFixed(1)} GB` : v >= 1e6 ? `${Math.round(v / 1e6)} MB` : `${Math.round(v / 1e3)} kB`);
    const row = (k, v, extra) => (v === "" || v == null ? "" : `<tr><td>${esc(k)}</td><td>${esc(v)}${extra ? `<div class="muted">${esc(extra)}</div>` : ""}</td></tr>`);
    const alerts = (u.alerts || [])
      .map((a) => `<div class="ualert ${esc(a.level)}"><ha-icon icon="${a.level === "info" ? "mdi:information-outline" : "mdi:alert"}"></ha-icon>${esc(a.text)}</div>`)
      .join("");
    const ports = (u.ports || [])
      .map((p) => {
        const load = p.up ? linkLoad(p.rx, p.tx, p.speed) : "";
        const dn = p.role === "wan" ? p.rx : p.tx, upv = p.role === "wan" ? p.tx : p.rx;
        return `<tr class="${p.up ? "" : "off"}${p.ifname === port ? " sel" : ""}" data-rport="${esc(p.ifname)}" title="Show ${esc(p.name)} on the graph"><td>${esc(p.ifname)}</td><td>${esc(p.name)}${p.role === "wan" ? ` <span class="tag">WAN</span>` : ""}</td>
          <td>${p.up ? `${p.speed >= 1000 ? p.speed / 1000 + "G" : p.speed + "M"}` : "down"}</td>
          <td class="trend"><span class="tspark" data-port="${esc(p.ifname)}">${p.up ? sparkSvg(ratePoints(range, p.ifname), 48, 16) : ""}</span></td>
          <td class="num ${load}">${p.up ? esc(fmtRate(dn)) : ""}</td><td class="num ${load}">${p.up ? esc(fmtRate(upv)) : ""}</td></tr>`;
      })
      .join("");
    const i = u.internet || {};
    const st = i.speedtest || {};
    const h = u.health || {};
    const temps = (h.temps || []).map((t) => `${t.name} ${t.value} °C`).join(", ");
    const store = (h.storage || []).map((x) => `${x.name} ${bytes(x.used)} of ${bytes(x.size)}`).join(" · ");
    const mons = (i.monitors || []).filter((m) => m.latency != null).map((m) => `${m.target} ${m.latency} ms`).join(" · ");
    return `${alerts ? `<div class="ualerts">${alerts}</div>` : ""}
      <div class="section"><div class="sublabel">Ports</div>
        <table class="uports"><tr><th>Port</th><th>Name</th><th>Link</th><th>Trend</th><th class="num" title="Download: towards the device on this port">↓ Download</th><th class="num" title="Upload: from the device on this port">↑ Upload</th></tr>${ports}</table></div>
      <div class="section"><div class="sublabel">Bandwidth</div>${this._chartBlock(u, port, range)}</div>
      <div class="section"><div class="sublabel">Internet</div><table>
        ${row("Status", [i.status, i.isp].filter(Boolean).join(" · "))}
        ${row("WAN IP", i.wan_ip)}
        ${row("Traffic", i.port ? `↓ ${fmtRate(i.rx)} · ↑ ${fmtRate(i.tx)}` : "", i.port ? `on ${i.port}${i.link_speed ? ", " + i.link_speed + " Mbps link" : ""}` : "")}
        ${row("Availability", num(i.availability) !== null ? `${i.availability}%` : "")}
        ${row("Latency", num(i.latency) !== null ? `${Math.round(i.latency)} ms` : "", mons)}
        ${row("Speed test", st.down ? `↓ ${Math.round(st.down)} / ↑ ${Math.round(st.up)} Mbps${st.ping ? ` · ${Math.round(st.ping)} ms` : ""}` : "", [st.ts ? ago(st.ts) : "", st.server].filter(Boolean).join(" · "))}
      </table></div>
      <div class="section"><div class="sublabel">Health</div><table>
        ${row("CPU", pct(h.cpu), (h.load || []).every((v) => v != null) ? `load ${h.load.join(" / ")}` : "")}
        ${row("Memory", pct(h.mem))}
        ${row("Temperature", temps, h.overheating ? "overheating" : "")}
        ${row("Firmware", h.version ? `${h.version}${h.upgradable ? ` → ${h.upgrade_to || "update available"}` : " (up to date)"}` : "")}
        ${row("Storage", store)}
        ${row("Threat signatures", h.ips_rules ? `${Number(h.ips_rules).toLocaleString()} rules` : "", h.ips_updated ? `updated ${ago(h.ips_updated)}` : "")}
      </table></div>`;
  }

  _viewMenu() {
    const row = (label, key, value, hint) => `<div class="vrow"><span class="vlab">${label}<small>${hint}</small></span>
      <span class="vctl"><button data-${key}="-" aria-label="Smaller ${label.toLowerCase()}">−</button><b>${value}</b><button data-${key}="+" aria-label="Larger ${label.toLowerCase()}">+</button></span></div>`;
    const sv = this._serverView || {};
    const svCs = sizeFrom(sv.clients, sv.client, CS_MIN, CS_MAX);
    const svDs = sizeFrom(sv.devices, sv.device, DS_MIN, DS_MAX);
    const saved = viewText(sv) || svCs || svDs;
    return `<div class="viewmenu" role="dialog" aria-label="Map view">
      ${row("Text", "font", `${this._tp || TEXT_DEFAULT}pt`, "size of device names; other map labels follow")}
      ${row("Clients", "csize", relSize(this._cs, CS_DEFAULT), "wireless and wired clients")}
      ${row("Devices", "dsize", relSize(this._ds, DS_DEFAULT), "switches, APs, gateway, client counts")}
      <div class="vrow"><span class="vlab">Layout<small>${
        this._layout === "columns" ? "left to right, one coloured line per VLAN on each link" : "top down; devices can be dragged"
      }</small></span>
        <span class="vchips">${[["tree", "Horizontal tree"], ["columns", "Vertical tree"]]
          .map(([k, l]) => `<button class="rchip${this._layout === k ? " on" : ""}" data-layoutmode="${k}" aria-pressed="${this._layout === k}">${l}</button>`)
          .join("")}</span></div>
      <div class="vrow"><span class="vlab">Sort devices<small>switches and APs first, then the rest${this._layout === "columns" ? "" : " (vertical tree)"}</small></span>
        <span class="vchips">${[["name", "Name"], ["port", "Port"]]
          .map(([k, l]) => `<button class="rchip${this._mapSort === k ? " on" : ""}" data-mapsort="${k}" aria-pressed="${this._mapSort === k}">${l}</button>`)
          .join("")}</span></div>
      ${this._hasUnifi() ? `<div class="vsec">Bandwidth graphs</div>
      <div class="vrow vstack"><span class="vlab">Range buttons<small>which time ranges the gateway chart offers${
        rangesAvailable().length < RANGE_DEFS.length ? "; longer ones need a longer history in the integration options" : ""
      }</small></span>
        <span class="vchips">${RANGE_DEFS.map(([k, l]) => {
          const ok = rangesAvailable().includes(k), on = this._rateRanges.includes(k);
          return `<button class="rchip${on ? " on" : ""}" data-rangeopt="${k}" aria-pressed="${on}" ${ok ? "" : 'disabled title="Not kept: raise the long history in the integration options"'}>${l}</button>`;
        }).join("")}</span></div>
      <div class="vrow"><span class="vlab">Units<small>for live rates and the graphs</small></span>
        <span class="vchips">${[["bits", "bits/s"], ["bytes", "bytes/s"]]
          .map(([k, l]) => `<button class="rchip${this._rateUnit === k ? " on" : ""}" data-runit="${k}" aria-pressed="${this._rateUnit === k}">${l}</button>`)
          .join("")}</span></div>
      <label class="vrow vtoggle"><span class="vlab">Traffic graphs on links<small>a small 30-minute trend next to each gateway link's live rate</small></span>
        <input type="checkbox" data-linkgraphs ${this._linkGraphs ? "checked" : ""}></label>` : ""}
      <div class="vfoot">
        ${this._isAdmin ? `<button class="act" data-viewsave title="Every browser and device starts with these sizes">Save as default for all devices</button>` : ""}
        <button class="act ghost" data-viewreset>${saved ? "Use saved default" : "Reset"}</button>
        <div class="muted">${this._viewSaved ? "Saved as the default for all devices." : "Changes are remembered in this browser."}${saved ? ` Saved default: text ${viewText(sv) || TEXT_DEFAULT}pt, clients ${relSize(svCs, CS_DEFAULT)}, devices ${relSize(svDs, DS_DEFAULT)}.` : ""}</div>
      </div>${this._isAdmin ? this._myPortsBlock() : ""}${this._isAdmin ? `
      <div class="vfoot backup">
        <div class="vlab">Backup &amp; restore<small>settings, manual devices, names, layout and your device images; never your Cirrus or UniFi credentials</small></div>
        <div class="vbtns"><button class="act" data-backup ${this._backupBusy ? "disabled" : ""}>Download backup</button>
          <button class="act ghost" data-restore ${this._backupBusy ? "disabled" : ""}>Restore from file…</button></div>
        <input type="file" accept=".json,application/json" data-restorefile hidden>
        ${this._backupMsg ? `<div class="muted${this._backupMsg.error ? " err" : ""}">${esc(this._backupMsg.text)}</div>` : ""}
      </div>` : ""}</div>`;
  }

  _myPortsBlock() {
    const names = this._sites?.[this._siteIdx]?.port_names || {};
    const rows = Object.entries(names)
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([port, name]) => `<div class="myport"><b>${esc(port)}</b><span>${esc(name)}</span>
        <button class="linkbtn" data-myportdel="${esc(port)}" aria-label="Remove port ${esc(port)}">remove</button></div>`)
      .join("");
    return `<div class="vfoot myports">
        <div class="vlab">Your ports<small>names used on every device; quick and full scans also check these ports</small></div>
        ${rows || `<div class="muted">None yet. Add one below, or use “Name this port” on a scan result.</div>`}
        <form class="myportadd" data-myportform>
          <input type="number" id="ovc-myport" min="1" max="65535" placeholder="Port" required aria-label="Port number">
          <input type="text" id="ovc-myportname" maxlength="60" placeholder="Service, e.g. Nginx Proxy Manager" required aria-label="Service name">
          <button class="act" type="submit">Add</button>
        </form>
        ${this._myPortMsg ? `<div class="muted${this._myPortMsg.error ? " err" : ""}">${esc(this._myPortMsg.text)}</div>` : ""}
      </div>`;
  }

  _bindPhone(root) {
    if (!this._phone) return;
    const vp = root.querySelector(".viewport");
    const canvas = vp?.querySelector(".canvas");
    const sizer = vp?.querySelector(".sizer");
    if (vp && canvas && sizer && this._tab === "map") {
      const pts = new Map();
      let pinch = null;
      const dist = () => {
        const [a, b] = [...pts.values()];
        return Math.hypot(a.x - b.x, a.y - b.y) || 1;
      };
      vp.addEventListener("pointerdown", (e) => {
        if (e.pointerType !== "touch") return;
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pts.size === 2) pinch = { d: dist(), z: this._lastZoom || 1, cur: null };
      });
      vp.addEventListener("pointermove", (e) => {
        if (!pts.has(e.pointerId)) return;
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (!pinch || pts.size !== 2) return;
        // Scale what is drawn straight away; the map is redrawn at the new size when the fingers lift.
        const z = Math.min(2, Math.max(0.3, (pinch.z * dist()) / pinch.d));
        pinch.cur = z;
        canvas.style.transform = `scale(${z})`;
        sizer.style.width = `${parseFloat(canvas.style.width) * z}px`;
        sizer.style.height = `${parseFloat(canvas.style.height) * z}px`;
      });
      const end = (e) => {
        pts.delete(e.pointerId);
        if (pinch && pts.size < 2) {
          const z = pinch.cur;
          pinch = null;
          if (z) {
            this._phoneZoom = z;
            this._render();
          }
        }
      };
      vp.addEventListener("pointerup", end);
      vp.addEventListener("pointercancel", end);
    }
    const sheet = root.querySelector(".panel");
    const head = sheet?.querySelector(".ptitle");
    if (head) {
      let y0 = null;
      head.addEventListener("pointerdown", (e) => (y0 = e.clientY));
      head.addEventListener("pointerup", (e) => {
        if (y0 != null && e.clientY - y0 > 50) sheet.querySelector("[data-close], [data-formclose]")?.click();
        y0 = null;
      });
    }
  }

  _canEditLayout() {
    const mode = this._config.layout_editing;
    return mode === true || (mode !== false && this._isAdmin);
  }

  _startDrag(ev, id) {
    if (ev.button !== undefined && ev.button !== 0) return;
    const zoom = this._lastZoom || 1;
    const node = this._index?.get(id);
    this._drag = {
      id, sx: ev.clientX, sy: ev.clientY, base: this._off(id), moved: false, zoom,
      nx: node?._x ?? 0, ny: node?._y ?? 0, // where the device was drawn when the drag started
    };
    const move = (e) => {
      const d = this._drag;
      if (!d) return;
      const dx = (e.clientX - d.sx) / d.zoom;
      const dy = (e.clientY - d.sy) / d.zoom;
      if (!d.moved && Math.hypot(dx, dy) < 4) return;
      d.moved = true;
      let mx = dx, my = dy;
      if (this._snap && !e.altKey) {
        // Snap the device's top-left corner to the grid the canvas shows.
        const g = this._grid;
        mx = Math.round((d.nx + dx) / g) * g - d.nx;
        my = Math.round((d.ny + dy) / g) * g - d.ny;
      }
      this._offsets = { ...this._offsets, [d.id]: [d.base[0] + mx, d.base[1] + my] };
      if (!this._raf) {
        this._raf = requestAnimationFrame(() => {
          this._raf = null;
          this._render();
        });
      }
    };
    const up = async () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      const d = this._drag;
      this._drag = null;
      if (!d?.moved) return;
      this._suppressClick = true;
      const offset = this._offsets[d.id];
      this._localOffsets = { ...(this._localOffsets || {}), [d.id]: offset };
      this._render();
      const site = this._sites?.[this._siteIdx];
      try {
        await this._hass.callWS({
          type: "ovcirrus/set_position", entry_id: site.entry_id, site_id: site.site_id,
          node_id: d.id, dx: offset[0], dy: offset[1],
        });
      } catch (err) {
        console.warn("ovcirrus: could not save layout", err);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  _bind() {
    const root = this.shadowRoot;
    root.querySelectorAll("[data-toggle]").forEach((b) =>
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const node = this._index.get(b.dataset.toggle);
        const opening = this._isCollapsed(node);
        this._collapsed.set(node.id, !opening);
        if (opening && this._layout === "columns") this._scrollRight = node.id;
        this._render();
      })
    );
    root.querySelectorAll(".node.draggable").forEach((el) =>
      el.addEventListener("pointerdown", (ev) => {
        if (ev.target.closest("button")) return;
        ev.preventDefault();
        this._startDrag(ev, el.dataset.id);
      })
    );
    root.querySelectorAll("[data-layout]").forEach((b) =>
      b.addEventListener("click", async () => {
        const action = b.dataset.layout;
        if (action === "edit") {
          this._editLayout = true;
          this._zoom = this._zoom ?? this._fitZoom; // keep the scale steady while arranging
        }
        if (action === "done") this._editLayout = false;
        if (action === "add") {
          this._form = { mode: "add", values: { dev_type: "server", scan: "quick" } };
          this._formError = null;
        }
        if (action === "snap") {
          this._snap = !this._snap;
          try {
            localStorage.setItem(SNAP_KEY, this._snap ? "1" : "0");
          } catch (e) {
            // storage blocked: the setting still applies until the page reloads
          }
        }
        if (action === "reset") {
          const site = this._sites?.[this._siteIdx];
          this._localOffsets = {};
          this._offsets = {};
          if (site) site.positions = {};
          try {
            await this._hass.callWS({ type: "ovcirrus/reset_positions", entry_id: site.entry_id, site_id: site.site_id });
          } catch (err) {
            console.warn("ovcirrus: could not reset layout", err);
          }
        }
        this._render();
      })
    );
    root.querySelectorAll(".node").forEach((el) =>
      el.addEventListener("click", () => {
        if (this._suppressClick) {
          this._suppressClick = false;
          return;
        }
        // Phone: tapping a device that has something below it opens it (it becomes the left column).
        const tapped = this._drillOn && this._index?.get(el.dataset.id);
        if (tapped && tapped._depth === 1 && tapped.groups.some((g) => g.children.length)) return this._goDrill(tapped.id);
        this._selected = this._selected === el.dataset.id ? null : el.dataset.id;
        this._render();
      })
    );
    root.querySelectorAll("[data-crumb]").forEach((b) => b.addEventListener("click", () => this._goDrill(b.dataset.crumb)));
    root.querySelector("[data-crumbsel]")?.addEventListener("click", (ev) => {
      const id = ev.currentTarget.dataset.crumbsel;
      this._selected = this._selected === id ? null : id;
      this._render();
    });
    root.querySelector("[data-phmenu]")?.addEventListener("click", () => {
      this._phMenu = !this._phMenu;
      this._render();
    });
    this._bindPhone(root);
    root.querySelector("[data-close]")?.addEventListener("click", () => {
      this._selected = null;
      this._editing = false;
      this._render();
    });
    const entryId = this._sites?.[this._siteIdx]?.entry_id;
    root.querySelectorAll("[data-scan]").forEach((b) =>
      b.addEventListener("click", async () => {
        const ip = b.dataset.ip, mode = b.dataset.scan;
        this._scanning = { ip, mode };
        this._render();
        this._scanErr = null;
        try {
          await this._hass.callWS({ type: "ovcirrus/discover", entry_id: entryId, ip, mode });
        } catch (err) {
          console.warn("ovcirrus scan failed", err);
          this._scanErr = { ip, text: `The scan failed: ${err?.message || err?.code || err}` };
        }
        this._scanning = null;
        await this._fetch();
      })
    );
    // your own picture of this client / device
    const photoInput = root.querySelector("[data-photofile]");
    root.querySelector('[data-photo="pick"]')?.addEventListener("click", () => photoInput?.click());
    const sendPhoto = async (data) => {
      const sel = this._index?.get(this._selected);
      if (!sel?.photo_key) return;
      this._photoBusy = true;
      this._photoMsg = null;
      this._render();
      try {
        await this._hass.callWS({ type: "ovcirrus/set_photo", entry_id: entryId, key: sel.photo_key, data });
      } catch (err) {
        this._photoMsg = err?.message || "The picture could not be saved.";
      }
      this._photoBusy = false;
      await this._fetch();
    };
    photoInput?.addEventListener("change", async () => {
      const file = photoInput.files?.[0];
      if (!file) return;
      try {
        sendPhoto(await shrinkPhoto(file));
      } catch (err) {
        this._photoMsg = "That file could not be read as a picture.";
        this._render();
      }
    });
    root.querySelector('[data-photo="remove"]')?.addEventListener("click", () => sendPhoto(null));
    // name unknown ports
    root.querySelectorAll("[data-nameport]").forEach((b) =>
      b.addEventListener("click", () => {
        const sel = this._index?.get(this._selected);
        this._labeling = { ip: sel?.ip, port: Number(b.dataset.nameport) };
        this._editing = true; // pause refresh re-renders while typing
        this._render();
        root.getElementById("ovc-portname")?.focus();
      })
    );
    const savePort = async (port, label, all) => {
      const sel = this._index?.get(this._selected);
      try {
        await this._hass.callWS({ type: "ovcirrus/label_port", entry_id: entryId, ip: sel?.ip, port, label, all_devices: all });
      } catch (err) {
        console.warn("ovcirrus: could not name port", err);
      }
      this._labeling = null;
      this._editing = false;
      await this._fetch();
    };
    root.querySelector("[data-portform]")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      savePort(Number(ev.currentTarget.dataset.portform), root.getElementById("ovc-portname").value, root.getElementById("ovc-portall").checked);
    });
    root.querySelector("[data-portcancel]")?.addEventListener("click", () => {
      this._labeling = null;
      this._editing = false;
      this._render();
    });
    root.querySelector("[data-portclear]")?.addEventListener("click", (ev) =>
      savePort(Number(ev.currentTarget.dataset.portclear), null, root.getElementById("ovc-portall").checked)
    );
    // add / edit / remove devices
    const openForm = (mode, values) => {
      this._form = { mode, values };
      this._formError = null;
      this._editing = true;
      this._render();
      root.getElementById("ovc-d-name")?.focus();
    };
    root.querySelector("[data-devpromote]")?.addEventListener("click", () => {
      const sel = this._index?.get(this._selected);
      const port = (sel.details || []).find(([k]) => k === "Port")?.[1];
      openForm("add", {
        name: sel.name, ip: sel.ip || "", mac: sel.mac || "", dev_type: sel.dev_type && sel.dev_type !== "unknown" ? sel.dev_type : "server",
        port: port || "", scan: "quick",
      });
    });
    root.querySelector("[data-devedit]")?.addEventListener("click", () => {
      const m = this._index?.get(this._selected)?.manual || {};
      openForm("edit", { ...m, dev_type: m.type || "server" });
    });
    root.querySelectorAll("[data-formclose]").forEach((b) =>
      b.addEventListener("click", () => {
        this._form = null;
        this._editing = false;
        this._render();
      })
    );
    root.querySelector("[data-devremove]")?.addEventListener("click", async (ev) => {
      try {
        await this._hass.callWS({ type: "ovcirrus/remove_device", entry_id: entryId, id: ev.currentTarget.dataset.devremove });
      } catch (err) {
        console.warn("ovcirrus: could not remove device", err);
      }
      this._form = null;
      this._editing = false;
      this._selected = null;
      await this._fetch();
    });
    root.querySelector("[data-devform]")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const v = (id) => root.getElementById(id).value.trim();
      const msg = {
        type: "ovcirrus/save_device", entry_id: entryId, name: v("ovc-d-name"), ip: v("ovc-d-ip") || null,
        mac: v("ovc-d-mac") || null, dev_type: v("ovc-d-type"), switch: v("ovc-d-switch") || null,
        port: v("ovc-d-port") || null, scan: v("ovc-d-scan"), notes: v("ovc-d-notes") || null,
      };
      if (this._form.mode === "edit" && this._form.values.id) msg.id = this._form.values.id;
      try {
        const res = await this._hass.callWS(msg);
        this._form = null;
        this._editing = false;
        this._selected = `manual-${res?.device?.id || msg.id}`;
        if (msg.scan !== "none" && msg.ip) this._scanning = { ip: msg.ip, mode: msg.scan };
        await this._fetch();
        if (this._scanning) setTimeout(() => this._fetch(), msg.scan === "full" ? 30000 : 6000);
        setTimeout(() => ((this._scanning = null), this._fetch()), msg.scan === "full" ? 240000 : 15000);
      } catch (err) {
        this._formError = err?.message || String(err);
        this._render();
      }
    });
    root.querySelectorAll("[data-colmin]").forEach((b) =>
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._toggleColMin(Number(b.dataset.colmin));
      })
    );
    root.querySelector("[data-startedit]")?.addEventListener("click", () => {
      this._editing = true;
      this._render();
    });
    root.querySelector("[data-cancel]")?.addEventListener("click", () => {
      this._editing = false;
      this._render();
    });
    const save = async (mac, name, devType, parent) => {
      try {
        await this._hass.callWS({ type: "ovcirrus/set_override", entry_id: entryId, mac, name, dev_type: devType || null });
        const cur = this._index?.get(this._selected)?.parent_set || null;
        if (parent !== undefined && (parent || null) !== cur)
          await this._hass.callWS({ type: "ovcirrus/set_parent", entry_id: entryId, mac, parent: parent || null });
      } catch (err) {
        console.warn("ovcirrus override failed", err);
      }
      this._editing = false;
      await this._fetch();
    };
    const form = root.querySelector("form.edit[data-edit]"); // rename form only, not the device form
    form?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      save(form.dataset.edit, root.getElementById("ovc-name").value, root.getElementById("ovc-type").value, root.getElementById("ovc-parent")?.value);
    });
    root.querySelector("[data-reset]")?.addEventListener("click", () => save(form.dataset.edit, null, null, ""));
    root.querySelector("[data-reload]")?.addEventListener("click", async (ev) => {
      ev.currentTarget.disabled = true;
      ev.currentTarget.textContent = "Reloading…";
      // Drop any cached copy of the card's files, then reload: the reloaded page links the new version.
      // The cache clean-up is best effort and capped, so the reload always happens.
      const purge = (async () => {
        if (!window.caches) return;
        for (const name of await caches.keys()) {
          const cache = await caches.open(name);
          for (const req of await cache.keys()) {
            if (req.url.includes("/ovcirrus_static/")) await cache.delete(req);
          }
        }
      })().catch(() => {});
      await Promise.race([purge, new Promise((r) => setTimeout(r, 1500))]);
      window.location.reload();
    });
    root.querySelector("[data-viewmenu]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this._viewOpen = !this._viewOpen;
      this._viewSaved = false;
      this._render();
    });
    root.querySelector(".viewmenu")?.addEventListener("click", (ev) => ev.stopPropagation());
    if (!this._closeView) {
      // Close the menu on any click outside it, or Escape.
      this._closeView = (ev) => {
        if (!this._viewOpen) return;
        if (ev.type === "keydown" && ev.key !== "Escape") return;
        if (ev.type === "click" && ev.composedPath().some((el) => el.classList?.contains("viewwrap"))) return;
        this._viewOpen = false;
        this._render();
      };
      window.addEventListener("click", this._closeView);
      window.addEventListener("keydown", this._closeView);
    }
    const forgetLocal = () => {
      try {
        [TEXT_KEY, FS_KEY, CS_KEY, DS_KEY, CS_OLD_KEY, DS_OLD_KEY].forEach((k) => localStorage.removeItem(k));
      } catch (e) {
        // storage blocked: nothing stored to forget
      }
      this._local = { font: false, client: false, device: false };
    };
    root.querySelector("[data-viewsave]")?.addEventListener("click", async () => {
      const view = { text: this._tp || TEXT_DEFAULT, clients: this._cs || CS_DEFAULT, devices: this._ds || DS_DEFAULT };
      try {
        await this._hass.callWS({ type: "ovcirrus/save_view", entry_id: entryId, ...view });
        forgetLocal(); // this browser now follows the saved default too
        this._serverView = view;
        this._viewSaved = true;
      } catch (err) {
        console.warn("ovcirrus: could not save view", err);
      }
      this._render();
    });
    const backupCount = (sm) =>
      [
        [sm.manual_devices, "manual device"], [sm.named_devices, "renamed device"], [sm.moved_devices, "moved device"],
        [sm.port_names, "port name"], [sm.images, "image"],
      ]
        .filter(([n]) => n)
        .map(([n, w]) => `${n} ${w}${n === 1 ? "" : "s"}`)
        .join(", ") || "no map changes";
    root.querySelector("[data-backup]")?.addEventListener("click", async () => {
      this._backupBusy = true;
      this._backupMsg = { text: "Preparing backup…" };
      this._render();
      try {
        const backup = await this._hass.callWS({ type: "ovcirrus/backup", entry_id: entryId });
        const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
        const a = document.createElement("a");
        const name = String(backup.entry?.title || "ovcirrus").replace(/[^\w.-]+/g, "-").toLowerCase();
        a.href = URL.createObjectURL(blob);
        a.download = `ovcirrus-backup-${name}-${backup.created?.slice(0, 10) || "now"}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
        const skipped = backup.images_skipped?.length ? ` ${backup.images_skipped.length} large image(s) left out.` : "";
        this._backupMsg = { text: `Backup downloaded: ${backupCount(backup.summary || {})}.${skipped}` };
      } catch (err) {
        this._backupMsg = { text: `Backup failed: ${err?.message || err}`, error: true };
      }
      this._backupBusy = false;
      this._render();
    });
    root.querySelector("[data-restore]")?.addEventListener("click", () => root.querySelector("[data-restorefile]")?.click());
    root.querySelector("[data-restorefile]")?.addEventListener("change", async (ev) => {
      const file = ev.target.files?.[0];
      if (!file) return;
      let backup;
      try {
        backup = JSON.parse(await file.text());
        if (backup?.format !== "ovcirrus-backup") throw new Error("not an OmniVista Cirrus backup");
      } catch (err) {
        this._backupMsg = { text: `Can't read ${file.name}: ${err?.message || err}`, error: true };
        this._render();
        return;
      }
      const when = backup.created ? new Date(backup.created).toLocaleString() : "an unknown date";
      const ok = window.confirm(
        `Restore the backup from ${when} (version ${backup.integration_version || "?"})?\n\n` +
          `It contains ${backupCount(backup.summary || {})}.\n\n` +
          "This replaces the current settings, manual devices, names and layout. Your credentials stay as they are. " +
          "The integration reloads afterwards."
      );
      if (!ok) return;
      this._backupBusy = true;
      this._backupMsg = { text: "Restoring…" };
      this._render();
      try {
        const res = await this._hass.callWS({ type: "ovcirrus/restore", entry_id: entryId, backup });
        const notes = res.notes?.length ? ` ${res.notes.join(" ")}` : "";
        this._backupMsg = { text: `Restored ${backupCount(res.summary || {})}. Reloading the integration…${notes}` };
        forgetLocal(); // follow the restored saved view
        this._localOffsets = {};
        [3000, 8000].forEach((t) => setTimeout(() => this._fetch(), t));
      } catch (err) {
        this._backupMsg = { text: `Restore failed: ${err?.message || err}`, error: true };
      }
      this._backupBusy = false;
      this._render();
    });
    // your own port list (every device)
    const myPort = async (port, label) => {
      try {
        await this._hass.callWS({ type: "ovcirrus/label_port", entry_id: entryId, port, label, all_devices: true });
        this._myPortMsg = label ? { text: `Port ${port} saved. Scans from now on check it.` } : { text: `Port ${port} removed.` };
      } catch (err) {
        this._myPortMsg = { text: `Could not save: ${err?.message || err}`, error: true };
      }
      this._editing = false;
      await this._fetch();
      this._render();
    };
    const myForm = root.querySelector("[data-myportform]");
    myForm?.addEventListener("focusin", () => (this._editing = true)); // pause refresh re-renders while typing
    myForm?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const port = Number(root.getElementById("ovc-myport").value);
      const label = root.getElementById("ovc-myportname").value.trim();
      if (port >= 1 && port <= 65535 && label) myPort(port, label);
    });
    root.querySelectorAll("[data-myportdel]").forEach((b) => b.addEventListener("click", () => myPort(Number(b.dataset.myportdel), null)));
    root.querySelector("[data-viewreset]")?.addEventListener("click", () => {
      forgetLocal();
      const sv = this._serverView || {};
      const cfg = this._config;
      this._tp = viewText(sv) || configText(cfg);
      this._cs = sizeFrom(sv.clients, sv.client, CS_MIN, CS_MAX) || this._cfgClient();
      this._ds = sizeFrom(sv.devices, sv.device, DS_MIN, DS_MAX) || this._cfgDevice();
      this._viewSaved = false;
      this._render();
    });
    root.querySelectorAll("[data-csize]").forEach((b) =>
      b.addEventListener("click", () => {
        const step = b.dataset.csize === "+" ? CS_STEP : -CS_STEP;
        this._cs = clampSize((this._cs || CS_DEFAULT) + step, CS_MIN, CS_MAX);
        this._local = { ...this._local, client: true };
        this._viewSaved = false;
        try {
          localStorage.setItem(CS_KEY, String(this._cs));
          localStorage.removeItem(CS_OLD_KEY);
        } catch (e) {
          // storage blocked: the size still applies until the page reloads
        }
        this._render();
      })
    );
    root.querySelectorAll("[data-dsize]").forEach((b) =>
      b.addEventListener("click", () => {
        const step = b.dataset.dsize === "+" ? DS_STEP : -DS_STEP;
        this._ds = clampSize((this._ds || DS_DEFAULT) + step, DS_MIN, DS_MAX);
        this._local = { ...this._local, device: true };
        this._viewSaved = false;
        try {
          localStorage.setItem(DS_KEY, String(this._ds));
          localStorage.removeItem(DS_OLD_KEY);
        } catch (e) {
          // storage blocked: the size still applies until the page reloads
        }
        this._render();
      })
    );
    root.querySelectorAll("[data-font]").forEach((b) =>
      b.addEventListener("click", () => {
        const step = b.dataset.font === "+" ? 1 : -1;
        this._tp = clampText((this._tp || TEXT_DEFAULT) + step);
        this._local = { ...this._local, font: true };
        this._viewSaved = false;
        try {
          localStorage.setItem(TEXT_KEY, String(this._tp));
          localStorage.removeItem(FS_KEY);
        } catch (e) {
          // storage blocked: the size still applies until the page reloads
        }
        this._render();
      })
    );
    root.querySelector("[data-linkgraphs]")?.addEventListener("change", (ev) => {
      this._linkGraphs = ev.target.checked;
      try {
        localStorage.setItem(LINK_GRAPHS_KEY, this._linkGraphs ? "1" : "0");
      } catch (e) {
        // storage blocked: applies until the page reloads
      }
      this._render();
    });
    const keep = (key, value) => {
      try {
        localStorage.setItem(key, value);
      } catch (e) {
        // storage blocked: applies until the page reloads
      }
    };
    root.querySelectorAll("[data-rrange]").forEach((b) =>
      b.addEventListener("click", () => {
        this._rRange = b.dataset.rrange;
        keep(RANGE_KEY, this._rRange);
        this._render();
      })
    );
    root.querySelectorAll("[data-rangeopt]").forEach((b) =>
      b.addEventListener("click", () => {
        const k = b.dataset.rangeopt;
        const on = this._rateRanges.includes(k);
        if (on && this._rateRanges.length === 1) return; // keep at least one
        this._rateRanges = on ? this._rateRanges.filter((x) => x !== k) : [...this._rateRanges, k];
        keep(RANGES_KEY, JSON.stringify(this._rateRanges));
        this._render();
      })
    );
    root.querySelectorAll("[data-mapsort]").forEach((b) =>
      b.addEventListener("click", () => {
        this._mapSort = b.dataset.mapsort === "port" ? "port" : "name";
        keep(MAP_SORT_KEY, this._mapSort);
        this._render();
      })
    );
    root.querySelectorAll("[data-layoutmode]").forEach((b) =>
      b.addEventListener("click", () => {
        this._layout = b.dataset.layoutmode === "columns" ? "columns" : "tree";
        if (this._layout === "columns") this._editLayout = false; // nothing to drag in the columns layout
        this._zoom = null; // fit the new shape
        keep(LAYOUT_KEY, this._layout);
        this._render();
      })
    );
    root.querySelectorAll("[data-runit]").forEach((b) =>
      b.addEventListener("click", () => {
        this._rateUnit = RATE_UNIT = b.dataset.runit;
        keep(RATE_UNIT_KEY, this._rateUnit);
        this._render();
      })
    );
    root.querySelectorAll("tr[data-rport]").forEach((r) =>
      r.addEventListener("click", () => {
        this._rPort = r.dataset.rport;
        this._render();
      })
    );
    {
      const wrap = root.querySelector(".uchartwrap");
      if (wrap) this._bindChart(wrap, ratePoints(wrap.dataset.range, wrap.dataset.port));
      this._fetchRates();
    }
    root.querySelectorAll("[data-zoom]").forEach((b) =>
      b.addEventListener("click", () => {
        if (this._drillOn) {
          const pz = this._phoneZoom ?? this._fitZoom ?? 1;
          this._phoneZoom = b.dataset.zoom === "fit" ? null : Math.min(2, Math.max(0.3, pz * (b.dataset.zoom === "+" ? 1.2 : 1 / 1.2)));
          return this._render();
        }
        const z = this._zoom ?? this._fitZoom ?? 1;
        if (b.dataset.zoom === "fit") this._zoom = null;
        else this._zoom = Math.min(2, Math.max(0.2, z * (b.dataset.zoom === "+" ? 1.2 : 1 / 1.2)));
        try {
          localStorage.setItem(ZOOM_KEY, this._zoom == null ? "fit" : this._zoom.toFixed(3));
        } catch (e) {
          // storage blocked: the zoom still applies until the page reloads
        }
        this._render();
      })
    );
    root.querySelectorAll("[data-vmore]").forEach((b) =>
      b.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const key = b.dataset.vmore;
        if (this._vmore.has(key)) this._vmore.delete(key);
        else this._vmore.add(key);
        this._render();
      })
    );
    root.querySelectorAll("[data-vlan]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = b.dataset.vlan;
        this._vlan = !id || String(this._vlan) === id ? null : id;
        this._render();
      })
    );
    root.querySelectorAll("[data-tab]").forEach((b) =>
      b.addEventListener("click", () => {
        this._setTab(b.dataset.tab);
        this._viewOpen = false;
        this._render();
      })
    );
    root.querySelectorAll("[data-unp]").forEach((b) =>
      b.addEventListener("click", () => {
        const name = b.dataset.unp;
        this._unp = !name || this._unp === name ? null : name;
        this._render();
      })
    );
    root.querySelector("[data-unpall]")?.addEventListener("click", () => {
      this._unpAll = !this._unpAll;
      this._render();
    });
    root.querySelectorAll("[data-net]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = b.dataset.net;
        if (this._netClosed.has(id)) this._netClosed.delete(id);
        else this._netClosed.add(id);
        this._render();
      })
    );
    root.querySelectorAll("[data-goto]").forEach((a) =>
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        this._goto(a.dataset.goto);
      })
    );
    root.querySelector("[data-showfree]")?.addEventListener("change", (ev) => {
      this._showFree = ev.target.checked;
      this._render();
    });
    root.querySelector("[data-acked]")?.addEventListener("change", (ev) => {
      this._showAcked = ev.target.checked;
      this._render();
    });
    root.querySelectorAll("tr.alertrow[data-alert]").forEach((tr) =>
      tr.addEventListener("click", (ev) => {
        if (ev.target.closest("button, a, input, label")) return;
        this._toggleAlert(tr.dataset.alert);
      })
    );
    root.querySelectorAll("g.port[data-swport]").forEach((el) =>
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._swPort = { id: this._selected, n: el.dataset.swport };
        this._render();
      })
    );
    root.querySelectorAll("[data-hmetric]").forEach((b) =>
      b.addEventListener("click", () => { this._histMetric = b.dataset.hmetric; this._render(); })
    );
    root.querySelectorAll("[data-portsort]").forEach((b) =>
      b.addEventListener("click", () => { this._portSort = b.dataset.portsort; this._render(); })
    );
    root.querySelectorAll("[data-hrange]").forEach((b) =>
      b.addEventListener("click", () => { this._histRange = b.dataset.hrange; this._render(); })
    );
    root.querySelectorAll("[data-cfilter]").forEach((b) =>
      b.addEventListener("click", () => { this._conFilter = b.dataset.cfilter; this._render(); })
    );
    root.querySelectorAll("th[data-csort]").forEach((th) =>
      th.addEventListener("click", () => {
        const k = th.dataset.csort, cur = this._conSort || { key: "quality", dir: 1 };
        this._conSort = { key: k, dir: cur.key === k ? -cur.dir : 1 };
        this._render();
      })
    );
    const connSearch = root.querySelector(".connsearch");
    const applyConnSearch = () => {
      const q = (this._conQ || "").trim().toLowerCase();
      root.querySelectorAll("tr.connrow").forEach((tr) => (tr.hidden = !!q && !tr.dataset.q.includes(q)));
    };
    connSearch?.addEventListener("input", () => { this._conQ = connSearch.value; applyConnSearch(); });
    applyConnSearch();
    root.querySelectorAll("tr.connrow[data-cmac]").forEach((tr) =>
      tr.addEventListener("click", () => {
        if (tr.dataset.cmac && this._macOnMap(tr.dataset.cmac)) return this._goto(tr.dataset.cmac);
        this._setTab("map");
        this._selected = tr.dataset.cid;
        this._render();
      })
    );
    root.querySelectorAll("[data-ack]").forEach((b) =>
      b.addEventListener("click", () => this._ackAlerts([b.dataset.ack]))
    );
    root.querySelector("[data-ackshown]")?.addEventListener("click", () => {
      const ids = [...root.querySelectorAll(".listview tr[data-alert][data-open='1']")]
        .filter((tr) => !tr.hidden)
        .map((tr) => tr.dataset.alert);
      if (ids.length && confirm(`Acknowledge ${ids.length} alert${ids.length > 1 ? "s" : ""}? Cirrus alerts are acknowledged in Cirrus; insights are dismissed for a day.`)) this._ackAlerts(ids);
    });
    root.querySelector("[data-regopen]")?.addEventListener("click", () => this._openRegister());
    root.querySelector("[data-regclose]")?.addEventListener("click", () => {
      this._reg = null;
      this._render();
    });
    root.querySelector("[data-register]")?.addEventListener("click", () => {
      const sel = this._index?.get(this._selected);
      if (!sel) return;
      this._selected = null;
      this._openRegister({ name: sel.name || "", mac: sel.mac || "", current_ip: sel.ip || "" });
    });
    root.querySelectorAll("[data-reg]").forEach((el) =>
      el.addEventListener(el.tagName === "SELECT" ? "change" : "input", () => {
        if (!this._reg) return;
        this._reg.form[el.dataset.reg] = el.value;
        this._reg.preview = null; // stale once anything changes
        if (el.dataset.reg === "mac") {
          const cur = this._regLookupIp(el.value);
          if (cur && cur !== this._reg.form.current_ip) {
            this._regUseCurrent(cur);
            const pos = el.selectionStart;
            this._render();
            const box = this.shadowRoot.querySelector('[data-reg="mac"]');
            box?.focus();
            box?.setSelectionRange(pos, pos);
          }
        } else if (el.dataset.reg === "network_id") {
          this._reg.form.ip = this._regDefaultIp();
          this._render();
        } else if (el.tagName === "SELECT") this._render();
      })
    );
    root.querySelector("[data-regsweep]")?.addEventListener("click", () => this._regSweep());
    root.querySelector("[data-unpbuiltin]")?.addEventListener("change", (ev) => {
      this._unpBuiltin = ev.target.checked;
      this._render();
    });
    const fwShow = () => this._render();
    root.querySelectorAll("[data-fwcell]").forEach((b) =>
      b.addEventListener("click", () => {
        const [src, dst] = b.dataset.fwcell.split("|");
        const same = this._fwSrc === src && this._fwDst === dst;
        this._fwSrc = same ? "" : src;
        this._fwDst = same ? "" : dst;
        fwShow();
      })
    );
    root.querySelectorAll("[data-fwzone]").forEach((b) =>
      b.addEventListener("click", () => {
        this._fwSrc = b.dataset.fwzone || "";
        this._fwDst = "";
        fwShow();
      })
    );
    root.querySelector("[data-fwsrc]")?.addEventListener("change", (ev) => {
      this._fwSrc = ev.target.value;
      this._render();
    });
    root.querySelector("[data-fwdst]")?.addEventListener("change", (ev) => {
      this._fwDst = ev.target.value;
      this._render();
    });
    root.querySelector("[data-fwcustom]")?.addEventListener("change", (ev) => {
      this._fwCustom = ev.target.checked;
      this._render();
    });
    root.querySelector("[data-fwclear]")?.addEventListener("click", () => {
      this._fwSrc = this._fwDst = this._fwText = "";
      this._fwCustom = false;
      this._render();
    });
    root.querySelector("[data-fwtext]")?.addEventListener("input", (ev) => {
      this._fwText = ev.target.value;
      this._render();
    });
    this._wireDesigner(root);
    root.querySelector("[data-regform]")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      this._regPreview();
    });
    root.querySelectorAll(".lspark[data-port]").forEach((el) => {
      el.title = "";
      el.addEventListener("pointerenter", () => this._showSpark(el));
      el.addEventListener("pointerleave", () => this._hideSpark());
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._openPortChart(el.dataset.port);
      });
    });
    root.querySelectorAll("[data-sev]").forEach((b) =>
      b.addEventListener("click", () => {
        this._alertSev = b.dataset.sev;
        this._render();
      })
    );
    root.querySelectorAll("input[data-filter]").forEach((inp) =>
      inp.addEventListener("input", () => {
        if (inp.dataset.filter === "ip") this._ipFilter = inp.value;
        else this._alertFilter = inp.value;
        this._applyListFilter(inp.dataset.filter);
      })
    );
    if (this._tab !== "map") this._applyListFilter(this._tab);
    root.querySelector("select.site")?.addEventListener("change", (ev) => {
      this._siteIdx = Number(ev.target.value);
      this._selected = null;
      this._render();
    });
  }
}

const STYLE = `
  .node.compact .txt { display:none; }
  .colmin { position:absolute; z-index:4; width:24px; height:20px; padding:0; border:1px solid var(--divider-color,#ccc);
    border-radius:6px; background:var(--card-background-color,#fff); color:var(--secondary-text-color); cursor:pointer;
    font-size:12px; line-height:18px; opacity:.55; }
  .colmin:hover, .colmin.on { opacity:1; color:var(--primary-color); border-color:var(--primary-color); }
  :host { display:block; }
  ha-card { overflow:hidden; position:relative; }
  :host([fill]) { height:100%; }
  :host([fill]) ha-card { height:100%; display:flex; flex-direction:column; border-radius:0; border:none; box-shadow:none; }
  :host([fill]) .viewport { flex:1 1 auto; min-height:0; }
  .header { display:flex; align-items:center; gap:12px; padding:12px 16px; flex-wrap:wrap;
    border-bottom:1px solid var(--divider-color); }
  .title { font-size:1.1em; font-weight:500; }
  .sitename, select.site { color:var(--secondary-text-color); font:inherit; }
  select.site { background:transparent; border:1px solid var(--divider-color); border-radius:6px; padding:2px 6px; color:var(--primary-text-color); }
  .stats { display:flex; gap:12px; margin-left:auto; color:var(--secondary-text-color); }
  .stat { display:flex; align-items:center; gap:4px; } .stat ha-icon { --mdc-icon-size:18px; }
  .zoom { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
  .viewwrap { position:relative; }
  .viewbtn { display:inline-flex; align-items:center; gap:4px; height:28px; padding:0 10px; border-radius:8px; cursor:pointer; font:inherit;
    font-size:12.5px; border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color); }
  .viewbtn ha-icon { --mdc-icon-size:16px; }
  .viewbtn.on { border-color:var(--primary-color); color:var(--primary-color); }
  .viewmenu { position:absolute; right:0; top:calc(100% + 6px); z-index:6; width:290px; padding:10px 12px; border-radius:12px;
    background:var(--card-background-color); border:1px solid var(--divider-color); box-shadow:0 8px 24px rgba(0,0,0,.18);
    display:grid; gap:8px; color:var(--primary-text-color); font-size:13px; max-height:calc(100vh - 140px); overflow-y:auto; }
  .myport { display:grid; grid-template-columns:minmax(44px,auto) 1fr auto; gap:8px; align-items:baseline; }
  .myport b { font-variant-numeric:tabular-nums; }
  .myport span { overflow-wrap:anywhere; }
  .myportadd { display:grid; grid-template-columns:72px 1fr auto; gap:6px; align-items:center; }
  .myportadd input { font:inherit; min-width:0; padding:5px 6px; border-radius:6px; border:1px solid var(--divider-color);
    background:var(--card-background-color); color:var(--primary-text-color); }
  .myportadd .act { margin-top:0; }
  .vrow { display:flex; align-items:center; justify-content:space-between; gap:10px; }
  .vlab { display:grid; font-weight:600; }
  .vlab small { font-weight:400; font-size:11px; color:var(--secondary-text-color); }
  .vctl { display:inline-flex; align-items:center; gap:6px; }
  .vctl b { min-width:42px; text-align:center; font-variant-numeric:tabular-nums; font-weight:600; }
  .vctl button { width:28px; height:28px; border-radius:7px; cursor:pointer; font:inherit; font-size:16px; line-height:1;
    border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color); }
  .vctl button:hover, .viewbtn:hover { border-color:var(--primary-color); }
  .vfoot { display:grid; gap:6px; border-top:1px solid var(--divider-color); padding-top:8px; }
  .vfoot .act { margin-top:0; }
  .vfoot.backup { margin-top:8px; }
  .vbtns { display:flex; gap:6px; flex-wrap:wrap; }
  .vfoot .muted.err { color:var(--error-color,#db4437); }
  .zoom .grp { display:inline-flex; align-items:center; gap:2px; padding:2px 3px 2px 6px; border:1px solid var(--divider-color);
    border-radius:8px; color:var(--secondary-text-color); }
  .zoom .grp:first-child { padding-left:3px; }
  .zoom .grp ha-icon { --mdc-icon-size:16px; margin-right:2px; }
  .zoom .grp button { margin-left:0; border-color:transparent; }
  .zoom .grp button:hover { border-color:var(--divider-color); }
  .layout { display:flex; align-items:center; gap:4px; }
  .canvas.grid { background-image:radial-gradient(circle, color-mix(in srgb, var(--secondary-text-color) 45%, transparent) 1px, transparent 1.3px);
    background-size:var(--grid) var(--grid); background-position:0 0; }
  .layout .hint { font-size:12px; color:var(--secondary-text-color); margin-right:4px; }
  .layout button { border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color);
    border-radius:6px; height:26px; padding:0 10px; cursor:pointer; font:inherit; font-size:12px; }
  .layout button.on { background:var(--primary-color); border-color:var(--primary-color); color:var(--text-primary-color,#fff); }
  .node.draggable { cursor:grab; touch-action:none; user-select:none; outline:1px dashed color-mix(in srgb, var(--primary-color) 55%, transparent);
    outline-offset:2px; }
  .node.dragging { cursor:grabbing; z-index:5; box-shadow:0 6px 18px rgba(0,0,0,.18); background:var(--card-background-color); }
  .zoom .sep { width:8px; }
  .zoom .ctl { display:inline-flex; align-items:center; color:var(--secondary-text-color); margin-right:2px; }
  .zoom .ctl ha-icon { --mdc-icon-size:18px; }
  .zoom button { border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color);
    border-radius:6px; min-width:30px; height:26px; cursor:pointer; margin-left:2px; }
  .warn { background:var(--warning-color,#ffa600); color:#000; font-size:12px; padding:2px 16px; }
  .warn.stale { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; padding:6px 16px; font-size:13px; }
  .reload { font:inherit; font-size:12px; font-weight:600; padding:4px 14px; border-radius:6px; cursor:pointer;
    border:1px solid rgba(0,0,0,.35); background:#fff; color:#000; }
  .reload:hover { background:#f2f2f2; }
  .reload:focus-visible { outline:2px solid #000; outline-offset:2px; }
  .reload[disabled] { opacity:.7; cursor:progress; }
  .viewport { overflow:auto; position:relative; background:var(--primary-background-color); }
  .empty { padding:24px; color:var(--secondary-text-color); }
  .canvas { position:relative; transform-origin:0 0; }
  .canvas > svg { position:absolute; left:0; top:0; overflow:visible; }
  .ring svg.mini { position:relative; }
  .edge { fill:none; stroke:var(--secondary-text-color); stroke-width:1.2; opacity:.7; }
  .edge.down { stroke:var(--error-color,#db4437); opacity:1; }
  .edge.dashed { stroke-dasharray:5 4; }
  .elabel { position:absolute; z-index:1; display:flex; align-items:center; gap:3px; white-space:nowrap; height:calc(17px * var(--fs, 1));
    width:max-content; max-width:none; box-sizing:border-box; /* never shrink to the space left on the right */
    font-size:calc(10.5px * var(--fs, 1)); color:var(--secondary-text-color); background:var(--card-background-color);
    border:1px solid var(--divider-color); padding:0 4px; border-radius:5px; pointer-events:auto; }
  .elabel b { font-weight:600; color:var(--primary-text-color); }
  .elabel.dim { opacity:.25; }
  .elabel i.sw { display:inline-block; width:8px; height:3px; border-radius:2px; }
  .vc { display:inline-block; font-size:calc(9.5px * var(--fs, 1)); line-height:calc(13px * var(--fs, 1)); padding:0 4px; border-radius:7px; font-variant-numeric:tabular-nums;
    border:1px solid var(--c); color:var(--c); background:transparent; cursor:default; }
  .vc.u { background:var(--c); color:#fff; }
  .vc.on { outline:2px solid var(--c); outline-offset:1px; }
  .vc.more { border-color:var(--divider-color); color:var(--secondary-text-color); }
  button.vc.more { font:inherit; font-size:calc(9.5px * var(--fs, 1)); line-height:calc(13px * var(--fs, 1)); cursor:pointer; background:var(--card-background-color); }
  button.vc.more:hover { border-color:var(--primary-color); color:var(--primary-color); }
  button.vc.more:focus-visible { outline:2px solid var(--primary-color); outline-offset:1px; }
  .elabel.open { z-index:3; }
  .edge.member { stroke:var(--c); opacity:.85; stroke-width:1.4; }
  .edge.member.dashed { stroke-dasharray:6 4; }
  .fandot { fill:var(--secondary-text-color); }
  .edge.hl { stroke:var(--c) !important; stroke-width:3.2 !important; opacity:1 !important; }
  .edge.dim { opacity:.15 !important; }
  .conn { margin:4px 0 10px; }
  .psec { font-weight:600; font-size:13px; margin:6px 0; }
  .ctiles { display:grid; grid-template-columns:repeat(3, 1fr); gap:6px; }
  .ctile { border:1px solid var(--divider-color); border-radius:8px; padding:5px 8px; display:flex; flex-direction:column; gap:1px; min-width:0; }
  .ctile span { font-size:10.5px; color:var(--secondary-text-color); }
  .ctile b { font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .ctile small { font-size:10.5px; color:var(--secondary-text-color); white-space:nowrap; }
  .hchips { display:flex; gap:4px; align-items:center; margin:8px 0 4px; flex-wrap:wrap; }
  .hchips .gap { flex:1; }
  .hchart { width:100%; height:auto; display:block; }
  .hchart text { font-size:9px; fill:var(--secondary-text-color); }
  .hchart path { fill:none; stroke-width:1.6; }
  .hchart .hax { stroke:var(--divider-color); }
  .hl-dn { stroke:var(--primary-color); background:var(--primary-color); }
  .hl-up { stroke:#e5a50a; background:#e5a50a; }
  .hl-nf { stroke:var(--secondary-text-color); background:var(--secondary-text-color); stroke-dasharray:3 3; }
  .hkey { display:flex; gap:12px; font-size:11px; color:var(--secondary-text-color); }
  .hkey .key { display:inline-block; width:10px; height:3px; margin-right:4px; vertical-align:middle; }
  .hempty { padding:14px 0; font-size:12px; }
  .connview { padding:10px 12px; }
  .connbar { display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin-bottom:8px; }
  .connsearch { margin-left:auto; min-width:220px; padding:4px 8px; border:1px solid var(--divider-color); border-radius:6px; background:transparent; color:inherit; }
  .conntable th.sortable { cursor:pointer; user-select:none; white-space:nowrap; }
  .conntable th.sorted { color:var(--primary-color); }
  .conntable tr.connrow { cursor:pointer; }
  .conntable tr.connrow:hover { background:color-mix(in srgb, var(--primary-color) 7%, transparent); }
  .conntable td .muted { font-size:11px; }
  .connnote { margin-top:8px; font-size:11.5px; }
  svg.switch g.port.hasstats { cursor:pointer; }
  svg.switch g.port.hasstats:hover .jack { stroke:var(--primary-color); }
  svg.switch g.port.psel .jack { stroke:var(--primary-color); stroke-width:2.2; fill:color-mix(in srgb, var(--primary-color) 25%, transparent); }
  path.hit { fill:none; stroke:transparent; stroke-width:14; pointer-events:stroke; cursor:pointer; }
  path.hit.on { stroke:var(--primary-color); stroke-opacity:.35; stroke-width:5; }
  .lhover { position:absolute; z-index:6; min-width:250px; max-width:340px; padding:10px 12px; border-radius:10px; pointer-events:none;
    background:var(--card-background-color,#fff); border:1px solid var(--divider-color); box-shadow:0 6px 24px rgba(0,0,0,.18); font-size:12.5px; }
  .lhhead { display:flex; align-items:center; gap:8px; }
  .lhsub { color:var(--secondary-text-color); font-size:11.5px; margin:3px 0 6px; }
  .lhover table td { padding:2px 0; white-space:nowrap; }
  .lhover table td:first-child { color:var(--secondary-text-color); padding-right:12px; }
  .qbadge { font-size:10.5px; font-weight:700; padding:1px 7px; border-radius:9px; white-space:nowrap; }
  .qbadge.good { background:color-mix(in srgb, var(--success-color,#43a047) 18%, transparent); color:var(--success-color,#43a047); }
  .qbadge.warn { background:color-mix(in srgb, var(--warning-color,#ffa600) 22%, transparent); color:var(--warning-color,#c77700); }
  .qbadge.bad { background:color-mix(in srgb, var(--error-color,#db4437) 18%, transparent); color:var(--error-color,#db4437); }
  .node.dim { opacity:.3; }
  .node.vmatch .ring { box-shadow:0 0 0 3px color-mix(in srgb, var(--primary-color) 35%, transparent); }
  .vlans { display:flex; flex-wrap:wrap; gap:6px; align-items:center; padding:8px 16px; border-bottom:1px solid var(--divider-color); }
  .vlabel { font-size:11px; letter-spacing:.06em; text-transform:uppercase; color:var(--secondary-text-color); margin-right:2px; }
  .vchip { display:inline-flex; align-items:center; gap:5px; font:inherit; font-size:11.5px; padding:3px 8px 3px 6px; border-radius:12px;
    cursor:pointer; border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color);
    font-variant-numeric:tabular-nums; }
  .vchip i { width:9px; height:9px; border-radius:50%; background:var(--c); }
  .vchip span { color:var(--secondary-text-color); max-width:160px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .vchip.on { border-color:var(--c); box-shadow:0 0 0 1px var(--c) inset; }
  .vchip.down { opacity:.55; }
  .vchip.clear { padding:3px 10px; }
  .vchip.static { cursor:default; }
  .vkeyfloat { position:absolute; z-index:3; transform-origin:0 0; }
  .vkey { position:relative; box-sizing:border-box; display:flex; flex-direction:column; gap:4px; padding:10px; z-index:2;
    border:1px solid var(--divider-color); border-radius:10px; background:var(--card-background-color, var(--ha-card-background)); font-size:calc(12px * var(--fs, 1)); }
  .vkey .vkhead { font-weight:600; margin:0 0 4px 2px; }
  .vkey .vkrow { justify-content:flex-start; width:100%; box-sizing:border-box; font-size:calc(11.5px * var(--fs, 1)); }
  .vkey .vkrow b { min-width:2.6em; text-align:left; }
  .vkey .vkrow span { max-width:none; flex:1; text-align:left; }
  .vkey .vkrow.clear { justify-content:center; }
  .vkey .vklegend { display:flex; gap:12px; margin:6px 0 0 2px; color:var(--secondary-text-color); font-size:calc(10.5px * var(--fs, 1)); }
  .vkey .vklegend i { display:inline-block; width:18px; height:0; margin-right:5px; vertical-align:middle; border-top:2px solid var(--secondary-text-color); }
  .vkey .vklegend i.dash { border-top-style:dashed; }
  .unps .muted { font-size:12px; color:var(--secondary-text-color); }
  .tabs { display:inline-flex; gap:2px; padding:2px; border:1px solid var(--divider-color); border-radius:8px; }
  .tab { display:inline-flex; align-items:center; gap:4px; font:inherit; font-size:12.5px; padding:3px 9px; border-radius:6px; border:0;
    background:transparent; color:var(--secondary-text-color); cursor:pointer; }
  .tab ha-icon { --mdc-icon-size:16px; }
  .tab.on { background:color-mix(in srgb, var(--primary-color) 14%, transparent); color:var(--primary-text-color); font-weight:600; }
  .tab:focus-visible { outline:2px solid var(--primary-color); outline-offset:1px; }
  .count { min-width:16px; padding:0 5px; border-radius:8px; font-size:11px; line-height:16px; text-align:center;
    background:var(--secondary-background-color, #eee); color:var(--primary-text-color); font-variant-numeric:tabular-nums; }
  .count.bad { background:var(--error-color, #db4437); color:#fff; }
  .count.warnc { background:var(--warning-color, #ffa600); color:#000; }
  .viewport.listview { overflow:auto; padding:0 0 16px; }
  .listbar { position:sticky; top:0; z-index:2; display:flex; flex-wrap:wrap; align-items:center; gap:8px; padding:8px 16px;
    background:var(--card-background-color); border-bottom:1px solid var(--divider-color); }
  .listbar .filter { font:inherit; font-size:13px; min-width:220px; padding:5px 8px; border-radius:6px; border:1px solid var(--divider-color);
    background:var(--card-background-color); color:var(--primary-text-color); }
  .listbar .act { margin-top:0; }
  .listbar .ackerr { color:var(--error-color, #db4437); font-size:12px; }
  .listview .ackbtn { display:inline-flex; align-items:center; justify-content:center; width:28px; height:28px; padding:0; border-radius:6px;
    border:1px solid var(--divider-color); background:none; color:var(--secondary-text-color); cursor:pointer; --mdc-icon-size:18px; }
  .listview .ackbtn:hover:not([disabled]) { color:var(--primary-color); border-color:var(--primary-color); }
  .listview .ackbtn[disabled] { opacity:.4; cursor:default; }
  .listview tr.alertrow { cursor:pointer; }
  .listview tr.alertrow:hover td, .listview tr.alertrow.open td { background:var(--secondary-background-color, rgba(127,127,127,.08)); }
  .listview tr.alertdetail > td { background:var(--secondary-background-color, rgba(127,127,127,.06)); padding:8px 10px 12px; }
  .alertdet { display:flex; flex-wrap:wrap; gap:10px; white-space:normal; }
  .alertdet .adbox { flex:1 1 220px; min-width:0; border:1px solid var(--divider-color); border-radius:8px; padding:8px 10px; background:var(--card-background-color); }
  .alertdet .adbox.wide { flex-basis:100%; }
  .alertdet h4 { margin:0 0 6px; font-size:.95em; }
  .alertdet .adkv { display:grid; grid-template-columns:max-content 1fr; gap:2px 12px; margin-bottom:6px; overflow-wrap:anywhere; }
  .alertdet .adkv .k { color:var(--secondary-text-color); }
  .alertdet .adhist { width:100%; border-collapse:collapse; }
  .alertdet .adhist td { padding:2px 6px 2px 0; border-top:1px solid var(--divider-color); vertical-align:top; }
  .alertdet .adhist tr.cur td { font-weight:600; }
  .alertdet .adhist tr.acked td { opacity:.6; }
  .alertdet .adraw summary { cursor:pointer; color:var(--secondary-text-color); margin-top:4px; }
  .listview .ackd { color:var(--secondary-text-color); --mdc-icon-size:16px; }
  .listbar .muted, .listview .muted { color:var(--secondary-text-color); font-size:12px; }
  .check { display:inline-flex; align-items:center; gap:5px; font-size:13px; cursor:pointer; }
  .check .muted { color:var(--secondary-text-color); font-size:12px; }
  .regpanel { margin:10px 16px; padding:12px 14px; border:1px solid var(--primary-color); border-radius:10px; background:var(--card-background-color); font-size:13px; }
  .reghead { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:8px; }
  .reghead .act { margin:0 0 0 auto; }
  .reghead .muted, .regpanel .muted { color:var(--secondary-text-color); font-size:12px; }
  .regform { display:grid; grid-template-columns:repeat(auto-fit, minmax(190px, 1fr)); gap:8px 12px; align-items:end; }
  .regform label { display:grid; gap:3px; font-size:12px; color:var(--secondary-text-color); }
  .regform input, .regform select { font:inherit; font-size:13px; padding:6px 7px; border-radius:6px; border:1px solid var(--divider-color);
    background:var(--card-background-color); color:var(--primary-text-color); min-width:0; }
  .regform .row .act { margin:0; }
  .regsweep { grid-column:1 / -1; display:flex; gap:10px; align-items:center; flex-wrap:wrap; font-size:12px; }
  .regsweep .act { margin:0; }
  .regwarn { color:var(--warning-color,#ffa600); }
  .destargets, .desrules { grid-column:1 / -1; }
  .destargets { display:flex; flex-wrap:wrap; gap:4px 14px; align-items:center; }
  .destargets .sublabel { width:100%; }
  .regform .destargets label.check { display:inline-flex; flex-direction:row; align-items:center; gap:5px; color:var(--primary-text-color); font-size:13px; }
  .destable { width:100%; table-layout:fixed; }
  .destable select { width:100%; }
  .destable tr.desimplicit td { color:var(--secondary-text-color); font-style:italic; }
  .destable td.desprec { font-variant-numeric:tabular-nums; white-space:nowrap; }
  .regform label.check.desdeny, label.check.desdeny { display:flex; flex-direction:row; align-items:center; gap:6px; margin:6px 0; color:var(--primary-text-color); font-size:13px; }
  .desrules table { margin:4px 0 6px; }
  .desrules td { vertical-align:top; }
  .desrules select, .desrules input { max-width:100%; }
  .desinline { display:flex; gap:6px; margin-top:4px; flex-wrap:wrap; }
  .dessg { display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin:4px 0; }
  .dessg > input { width:12em; }
  .dessg .zchip .act { padding:0 4px; min-width:0; }
  .desinline input { flex:1 1 110px; min-width:0; }
  .desbtns { white-space:nowrap; }
  .desbtns .act { margin:0 2px 0 0; padding:2px 7px; min-width:0; }
  .desrules .row { display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
  .desfind { display:flex; gap:8px; align-items:center; flex-wrap:wrap; flex:1 1 260px; }
  .desfind input { flex:0 1 260px; }
  .deshits { display:flex; gap:4px; flex-wrap:wrap; }
  .dessum { display:grid; gap:2px; font-size:12.5px; }
  .fwnote { padding:6px 16px; font-size:12.5px; }
  .fwbody { padding:0 16px 8px; }
  .fwtable td, .fwtable th { vertical-align:top; }
  .fwtable td.num, .fwtable th.num { text-align:right; }
  .fwtable tr.off td { opacity:.5; text-decoration:line-through; }
  .fwtable tr.builtin td { color:var(--secondary-text-color); }
  .fwscroll { overflow-x:auto; margin:4px 0 8px; }
  .fwmatrix { border-collapse:collapse; font-size:12.5px; }
  .fwmatrix th, .fwmatrix td { border:1px solid var(--divider-color); padding:0; text-align:center; }
  .fwmatrix th { padding:6px 8px; font-weight:600; background:var(--secondary-background-color, transparent); white-space:nowrap; }
  .fwmatrix th.corner { font-weight:400; color:var(--secondary-text-color); }
  .fwcell button { all:unset; display:block; box-sizing:border-box; width:100%; min-width:84px; padding:6px 8px; cursor:pointer; }
  .fwcell small { display:block; font-size:11px; opacity:.8; }
  .fwcell.allow { background:color-mix(in srgb, #30a46c 18%, transparent); }
  .fwcell.block { background:color-mix(in srgb, var(--error-color,#db4437) 16%, transparent); }
  .fwcell.ret { background:color-mix(in srgb, var(--warning-color,#ffa600) 18%, transparent); }
  .fwcell.none { color:var(--secondary-text-color); }
  .fwcell.sel { outline:2px solid var(--primary-color); outline-offset:-2px; }
  .fwcell.dim { opacity:.35; }
  .fwfilter { display:flex; flex-wrap:wrap; align-items:end; gap:8px 10px; margin:10px 0 4px; padding:8px 10px; border:1px solid var(--divider-color); border-radius:8px; font-size:12.5px; }
  .fwfilter label:not(.check) { display:grid; gap:2px; font-size:12px; color:var(--secondary-text-color); }
  .fwfilter select, .fwfilter .filter { font:inherit; font-size:13px; padding:5px 7px; border-radius:6px; border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color); }
  .fwfilter .filter { min-width:200px; flex:1; }
  .fwfilter .arrow { padding-bottom:6px; color:var(--secondary-text-color); }
  .fwfilter .act { margin:0; }
  .fwfilter .check { padding-bottom:6px; }
  .fwzones { display:grid; gap:3px; font-size:12.5px; margin:4px 0 6px; }
  .pill.fw.allow { border-color:#30a46c; color:#30a46c; }
  .pill.fw.block, .pill.fw.reject, .pill.fw.drop { border-color:var(--error-color,#db4437); color:var(--error-color,#db4437); }
  .zchip { font:inherit; font-size:11px; padding:0 7px; line-height:17px; border-radius:9px; border:1px solid var(--primary-color); color:var(--primary-color); background:none; cursor:pointer; }
  .zchip.on { background:var(--primary-color); color:var(--text-primary-color,#fff); }
  .regresult { margin-top:12px; display:grid; gap:8px; }
  .regmsgs { padding:8px 10px; border-radius:8px; font-size:12.5px; }
  .regmsgs ul, .regnotes { margin:4px 0 0; padding-left:18px; }
  .regmsgs.bad { background:color-mix(in srgb, var(--error-color,#db4437) 12%, transparent); color:var(--primary-text-color); }
  .regmsgs.warn { background:color-mix(in srgb, var(--warning-color,#ffa600) 16%, transparent); color:var(--primary-text-color); }
  .regsteps { margin:0; padding-left:20px; display:grid; gap:8px; }
  .regsteps li { padding-left:2px; }
  .rshead { display:flex; flex-wrap:wrap; align-items:center; gap:6px; --mdc-icon-size:16px; }
  .rshead .pill { font-size:11px; }
  .regsteps details summary { cursor:pointer; color:var(--primary-color); font-size:12px; margin-top:2px; }
  .regsteps pre { margin:4px 0 0; padding:8px; border-radius:6px; background:var(--secondary-background-color, rgba(127,127,127,.1));
    font-size:11.5px; white-space:pre-wrap; word-break:break-all; }
  .regnotes { color:var(--secondary-text-color); font-size:12px; }
  .net { border-bottom:1px solid var(--divider-color); }
  .nethead { display:flex; flex-wrap:wrap; align-items:center; gap:8px; width:100%; padding:10px 16px; font:inherit; font-size:13.5px;
    text-align:left; border:0; background:transparent; color:var(--primary-text-color); cursor:pointer; }
  .nethead.static { cursor:default; }
  .nethead ha-icon { --mdc-icon-size:18px; color:var(--secondary-text-color); }
  .netstats { display:inline-flex; flex-wrap:wrap; align-items:center; gap:10px; margin-left:auto; font-size:12.5px; }
  .usage { display:inline-block; width:90px; height:7px; border-radius:4px; background:var(--secondary-background-color, #eee); overflow:hidden; }
  .usage span { display:block; height:100%; background:var(--primary-color); }
  .usage span.warnc { background:var(--warning-color, #ffa600); } .usage span.bad { background:var(--error-color, #db4437); }
  .mono { font-family:var(--code-font-family, ui-monospace, monospace); font-size:12.5px; }
  .iptable { width:100%; border-collapse:collapse; font-size:13px; table-layout:fixed; }
  .iptable td { overflow-wrap:anywhere; } .iptable td.mono { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .iptable th { text-align:left; font-weight:600; font-size:11.5px; color:var(--secondary-text-color); padding:4px 8px;
    border-bottom:1px solid var(--divider-color); }
  .iptable th:first-child, .iptable td:first-child { padding-left:16px; }
  .iptable td { padding:5px 8px; border-bottom:1px solid color-mix(in srgb, var(--divider-color) 50%, transparent); vertical-align:top; }
  .iptable tr.st-free td { color:var(--secondary-text-color); }
  .iptable tr.conflict td { background:color-mix(in srgb, var(--error-color, #db4437) 8%, transparent); }
  .iptable tr.acked td { opacity:.6; }
  .iptable a { color:var(--primary-color); text-decoration:none; } .iptable a:hover { text-decoration:underline; }
  .pill { display:inline-block; font-size:11px; line-height:17px; padding:0 7px; border-radius:9px; border:1px solid var(--divider-color);
    text-transform:capitalize; white-space:nowrap; }
  .pill.reserved { border-color:var(--primary-color); color:var(--primary-color); }
  .pill.dhcp { border-color:#30a46c; color:#30a46c; }
  .pill.gateway { border-color:#8e4ec6; color:#8e4ec6; }
  .pill.free { border-style:dashed; color:var(--secondary-text-color); }
  .pill.sev.critical, .pill.sev.major { background:var(--error-color, #db4437); border-color:transparent; color:#fff; }
  .pill.sev.minor, .pill.sev.warning { background:var(--warning-color, #ffa600); border-color:transparent; color:#000; }
  .vchip.sev.critical, .vchip.sev.major { --c:var(--error-color, #db4437); } .vchip.sev.minor, .vchip.sev.warning { --c:var(--warning-color, #ffa600); }
  .vchip.sev.all, .vchip.sev.info { --c:var(--secondary-text-color); }
  i.on { display:inline-block; width:7px; height:7px; border-radius:50%; margin-left:6px; vertical-align:middle; }
  i.on.yes { background:#30a46c; } i.on.no { background:var(--disabled-text-color, #bbb); }
  .bad { color:var(--error-color, #db4437); }
  .vchip:focus-visible { outline:2px solid var(--primary-color); outline-offset:2px; }
  .port.invlan .jack { stroke:var(--c); stroke-width:1.8; }
  .group { position:absolute; border-radius:12px; background:var(--card-background-color);
    border:1px solid var(--divider-color); box-shadow:0 1px 3px rgba(0,0,0,.08); }
  .glabel { position:absolute; z-index:1; top:11px; left:14px; max-width:calc(100% - 28px); display:flex; align-items:center; gap:5px;
    font-size:calc(12px * var(--fs, 1)); line-height:calc(16px * var(--fs, 1)); color:var(--primary-color); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
    background:var(--card-background-color); padding-right:4px; /* sits above connector lines entering the box */ }
  .glabel ha-icon { --mdc-icon-size:16px; }
  .band { position:absolute; font-size:calc(11px * var(--fs, 1)); font-weight:600; letter-spacing:.03em; text-transform:uppercase;
    color:var(--secondary-text-color); white-space:nowrap; line-height:1.2; }
  .band span { font-weight:400; }
  .bandsep { position:absolute; width:0; border-left:2px dotted color-mix(in srgb, var(--secondary-text-color) 55%, transparent); }
  .node { position:absolute; z-index:1; width:${CHIP_W}px; height:${CHIP_H}px; display:flex; align-items:center; gap:10px;
    box-sizing:border-box; padding:4px 6px; border-radius:28px; cursor:pointer; }
  .node:hover, .node.selected { background:var(--secondary-background-color); }
  .node.internet, .node.gateway, .node.switch, .node.ap, .node.bridge, .node.endpoint { }
  .ring { position:relative; flex:0 0 auto; width:42px; height:42px; border-radius:50%; display:flex; align-items:center;
    justify-content:center; border:2px solid var(--disabled-text-color,#999); background:var(--card-background-color);
    color:var(--primary-text-color); }
  .ring.online { border-color:var(--success-color,#43a047); }
  .ring.offline { border-color:var(--error-color,#db4437); }
  .ring ha-icon { --mdc-icon-size:22px; }
  .ring svg.mini { width:30px; height:30px; }
  .node.client .ring { width:var(--rs); height:var(--rs); }
  .node.client .ring ha-icon { --mdc-icon-size:calc(var(--rs) * 0.52); }
  .node.client .ring img.logo { width:calc(var(--rs) * 0.38); height:calc(var(--rs) * 0.38); right:-5px; bottom:-5px; }
  .node.client .new { font-size:calc(var(--rs) * 0.2); }
  .ring.g-switch { border-radius:10px; width:46px; }
  .ring.g-switch svg.mini { width:40px; height:20px; }
  .sw-body { fill:var(--ovc-device-body,#2f363d); stroke:var(--ovc-device-edge,#1b2025); stroke-width:1; }
  .sw-ear { fill:var(--ovc-device-edge,#1b2025); }
  .sw-model { fill:#e8edf1; font:600 5.6px var(--ovc-font-data, ui-monospace, monospace); }
  .sw-poe { fill:#9fb0bd; font:500 5px var(--ovc-font-data, ui-monospace, monospace); }
  .jack { fill:#12161a; stroke:#4b555e; stroke-width:.6; }
  .jack.sfp, .jack.qsfp { fill:#0c0f12; stroke:#7b8791; }
  .port.linked .jack { stroke:var(--primary-color); stroke-width:1.1; }
  .port:hover .jack { stroke:#ffffff; }
  .led { fill:#59626b; }
  .led.up { fill:var(--success-color,#43a047); }
  .led.down { fill:#3d454c; }
  .led.off { fill:var(--warning-color,#ffa600); }
  .led.unknown { fill:#59626b; opacity:.5; }
  .led-dot { fill:var(--success-color,#43a047); }
  .ap-shell { fill:var(--ovc-device-plastic,#f4f6f8); stroke:var(--ovc-device-plastic-edge,#b9c2ca); stroke-width:1.5; }
  .ap-ring { fill:none; stroke:var(--ovc-device-plastic-edge,#b9c2ca); stroke-width:1; }
  .ap-ant { fill:var(--ovc-device-plastic-edge,#b9c2ca); }
  .ap-fin { stroke:var(--ovc-device-plastic-edge,#b9c2ca); stroke-width:1; }
  .ap-model { fill:var(--secondary-text-color); font:500 6px var(--ovc-font-data, ui-monospace, monospace); text-anchor:middle; }
  .led-status { fill:var(--disabled-text-color,#999); }
  .led-status.online { fill:var(--success-color,#43a047); }
  .led-status.offline { fill:var(--error-color,#db4437); }
  .pgraphic { margin:4px 0 8px; display:block; min-width:0; text-align:center; }
  .pgraphic svg { display:block; margin:0 auto; max-width:100%; }
  .ring img.photo-mini { width:34px; height:34px; object-fit:contain; }
  .ring.g-switch img.photo-mini { width:42px; height:30px; }
  .ring.g-ap { background:var(--card-background-color); }
  .pgraphic img.photo { display:block; margin:0 auto; max-width:100%; max-height:170px; object-fit:contain; }
  .pgraphic.ap img.photo { max-height:150px; }
  .sublabel { font-size:12px; font-weight:600; color:var(--secondary-text-color); text-align:left; margin:8px 0 4px; letter-spacing:.03em; text-transform:uppercase; }
  .pgraphic svg.dev.switch { width:100%; height:auto; }
  .pgraphic svg.dev.ap { width:120px; height:auto; }
  .pgraphic svg.dev.gw { width:160px; height:auto; }
  .legend { display:flex; flex-wrap:wrap; gap:10px; font-size:11px; color:var(--secondary-text-color); margin-bottom:8px; }
  .legend span { display:inline-flex; align-items:center; gap:4px; }
  .legend i { display:inline-block; width:10px; height:5px; border-radius:2px; }
  .legend i.led.up { background:var(--success-color,#43a047); }
  .legend i.led.down { background:#3d454c; }
  .legend i.led.off { background:var(--warning-color,#ffa600); }
  .legend i.swatch.linked { width:10px; height:8px; border:1.5px solid var(--primary-color); background:#12161a; }
  table.ports { margin-bottom:10px; }
  table.ports th { text-align:left; font-weight:600; font-size:.85em; opacity:.7; }
  table.ports tr.psub td { font-weight:600; font-size:.8em; text-transform:uppercase; letter-spacing:.04em; opacity:.65; padding-top:8px; font-family:inherit; }
  table.ports td:first-child { font-family:var(--ovc-font-data, ui-monospace, monospace); }
  .ring.hasphoto { background:#fff; }
  .ring img.cphoto { width:70%; height:70%; object-fit:contain; display:block; }
  .pgraphic.photo img.photo { max-height:200px; border-radius:8px; }
  .photorow { margin-top:8px; }
  .muted.err { color:var(--error-color,#db4437); }
  .ring img.logo { position:absolute; right:-5px; bottom:-5px; width:16px; height:16px; object-fit:contain; padding:1.5px;
    border-radius:50%; background:#fff; border:1px solid var(--divider-color); box-sizing:border-box; }
  .new { position:absolute; left:-8px; top:-7px; background:var(--warning-color,#ffa600); color:#000; font-size:8.5px; font-weight:700;
    letter-spacing:.04em; padding:1px 4px; border-radius:6px; }
  .new.inline { position:static; margin-right:6px; }
  .newstat { color:var(--warning-color,#ffa600); font-weight:600; }
  .section { margin-top:10px; }
  .role { font-size:14px; font-weight:600; margin-bottom:4px; }
  .muted { color:var(--secondary-text-color); font-size:12.5px; line-height:1.4; }
  table.svc td:first-child { font-family:var(--ovc-font-data, ui-monospace, monospace); }
  table.svc a { color:var(--primary-color); }
  .act { margin-top:8px; font:inherit; font-size:12px; padding:5px 10px; border-radius:6px; cursor:pointer;
    border:1px solid var(--primary-color); background:var(--primary-color); color:var(--text-primary-color,#fff); }
  .act.ghost { background:transparent; color:var(--primary-color); }
  .act[disabled] { opacity:.6; cursor:progress; }
  form.edit { margin-top:10px; display:grid; gap:6px; font-size:12px; }
  .row { display:flex; flex-wrap:wrap; gap:6px; align-items:center; }
  .linkbtn { display:inline-block; margin-top:2px; border:none; background:none; padding:0; font:inherit; font-size:11px;
    color:var(--primary-color); cursor:pointer; text-decoration:underline; }
  .tag { display:inline-block; font-size:10px; padding:0 5px; border-radius:6px; border:1px solid var(--divider-color);
    color:var(--secondary-text-color); margin-left:4px; }
  .tag.unk { border-color:var(--warning-color,#ffa600); color:var(--warning-color,#ffa600); background:none; padding:0 5px; }
  tr.unk td:first-child { color:var(--warning-color,#ffa600); font-weight:600; }
  form.portname { display:grid; gap:5px; margin-top:6px; }
  form.portname input[type=text], form.portname input:not([type]) { font:inherit; padding:4px 6px; border-radius:6px;
    border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color); }
  .chk { display:flex; gap:6px; align-items:center; font-size:11px; color:var(--secondary-text-color); }
  .formerr { color:var(--error-color,#db4437); font-size:12px; }
  .act.danger { border-color:var(--error-color,#db4437); color:var(--error-color,#db4437); }
  form.edit label { display:grid; gap:2px; color:var(--secondary-text-color); }
  form.edit input, form.edit select { font:inherit; padding:5px 6px; border-radius:6px; border:1px solid var(--divider-color);
    background:var(--card-background-color); color:var(--primary-text-color); }
  form.edit .row { display:flex; flex-wrap:wrap; gap:6px; }
  .node.big { border-radius:999px; gap:14px; }
  /* Square device icons get a rounded-rectangle highlight whose corners follow the icon (radius + padding). */
  .node.square { border-radius:calc(var(--rs) * 0.24 + 7px); }
  .node.square:not(.big) { border-radius:16px; }
  .node.big .ring { width:var(--rs); height:var(--rs); border-width:3px; }
  .node.big .ring ha-icon { --mdc-icon-size:calc(var(--rs) * 0.52); }
  .node.big .ring svg.mini { width:calc(var(--rs) * 0.72); height:calc(var(--rs) * 0.72); }
  .node.big .ring img.photo-mini { width:calc(var(--rs) * 0.8); height:calc(var(--rs) * 0.8); }
  .node.big .ring.g-switch { width:calc(var(--rs) * 1.1); border-radius:calc(var(--rs) * 0.24); }
  .node.big .ring.g-switch svg.mini { width:calc(var(--rs) * 0.95); height:calc(var(--rs) * 0.48); }
  .node.big .ring.g-switch img.photo-mini { width:calc(var(--rs) * 1); height:calc(var(--rs) * 0.7); }
  .node.big .badge { font-size:calc(var(--bs) * 0.5); min-width:var(--bs); height:var(--bs); line-height:var(--bs);
    border-radius:calc(var(--bs) / 2); right:calc(var(--bs) * -0.3); top:calc(var(--bs) * -0.3);
    padding:0 calc(var(--bs) * 0.18); font-weight:600; box-shadow:0 1px 3px rgba(0,0,0,.25); }
  .node.big .ring img.logo { width:calc(var(--bs) * 0.8); height:calc(var(--bs) * 0.8); right:-6px; bottom:-6px; }
  .node.big .new { font-size:11px; padding:2px 6px; left:-10px; top:-9px; }
  .badge { position:absolute; right:-6px; top:-6px; background:var(--primary-color); color:var(--text-primary-color,#fff);
    font-size:10px; min-width:16px; height:16px; line-height:16px; border-radius:8px; text-align:center; padding:0 3px; }
  .txt { min-width:0; flex:1; }
  .name { font-size:calc(13px * var(--fs, 1)); font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; color:var(--primary-text-color); }
  .sub { font-size:calc(11px * var(--fs, 1)); color:var(--secondary-text-color); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .toggle { flex:0 0 auto; width:20px; height:20px; padding:0; border:1px solid var(--secondary-text-color); border-radius:4px;
    background:var(--card-background-color); color:var(--primary-text-color); cursor:pointer; line-height:16px; }
  .panel.wide { width:460px; }
  .panel.xwide { width:740px; }
  .elabel .peer { color:var(--primary-text-color); font-weight:500; }
  .elabel .rate { font-variant-numeric:tabular-nums; color:var(--secondary-text-color); }
  .rate.warn, td.num.warn { color:var(--warning-color,#ffa600); font-weight:600; }
  .rate.high, td.num.high { color:var(--error-color,#db4437); font-weight:600; }
  .rate.down { color:var(--error-color,#db4437); }
  .alertdot { position:absolute; left:-4px; top:-4px; min-width:16px; height:16px; line-height:16px; border-radius:8px; text-align:center;
    font-size:11px; font-weight:700; color:#fff; background:var(--warning-color,#ffa600); box-shadow:0 0 0 2px var(--card-background-color); }
  .alertdot.error { background:var(--error-color,#db4437); }
  .node.big .alertdot { min-width:calc(var(--bs) * 0.9); height:calc(var(--bs) * 0.9); line-height:calc(var(--bs) * 0.9);
    border-radius:calc(var(--bs) * 0.45); font-size:calc(var(--bs) * 0.55); left:2px; top:2px; }
  .pill.insight { background:color-mix(in srgb, var(--primary-color) 16%, transparent); color:var(--primary-color); font-size:10px; vertical-align:1px; }
  .insline { display:flex; gap:6px; align-items:flex-start; margin:8px 0 2px; padding:6px 8px; border-radius:8px; font-size:12px;
    background:color-mix(in srgb, var(--warning-color, #f59e0b) 12%, transparent); }
  .insline.major { background:color-mix(in srgb, var(--error-color, #ef4444) 12%, transparent); }
  .insline.info { background:color-mix(in srgb, var(--primary-color) 10%, transparent); }
  .insline ha-icon { --mdc-icon-size:16px; flex:none; }
  .insline span { color:var(--secondary-text-color); }
  .ualerts { display:grid; gap:4px; margin:4px 0 8px; }
  .ualert { display:flex; align-items:center; gap:6px; font-size:12px; padding:5px 8px; border-radius:6px;
    background:color-mix(in srgb, var(--warning-color,#ffa600) 15%, transparent); }
  .ualert.error { background:color-mix(in srgb, var(--error-color,#db4437) 15%, transparent); }
  .ualert.info { background:color-mix(in srgb, var(--primary-color) 12%, transparent); }
  .ualert ha-icon { --mdc-icon-size:16px; }
  table.uports th { text-align:left; font-weight:600; font-size:11px; color:var(--secondary-text-color); padding:2px 4px; }
  table.uports td { padding:3px 4px; }
  table.uports td.num, table.uports th.num { text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap; }
  table.uports tr.off td { color:var(--secondary-text-color); }
  .jack.wan { stroke:var(--primary-color); stroke-width:1.4; }
  .sw-title { fill:#e8edf1; font:700 11px var(--ovc-font-data, ui-monospace, monospace); }
  .sw-poe2 { fill:#9fb0bd; font-weight:600; }
  .sw-pn { fill:#c3ced6; font:700 10px var(--ovc-font-data, ui-monospace, monospace); text-anchor:middle; }
  .sw-pn.down, .sw-pn.unknown { fill:#7d8992; }
  .sw-pn.off { fill:#c9a24a; }
  .gw-model { fill:#e8edf1; font:700 12px var(--ovc-font-data, ui-monospace, monospace); }
  .gw-pn { fill:#e8edf1; font:600 13px var(--ovc-font-data, ui-monospace, monospace); text-anchor:middle; }
  .gw-pl { fill:#c3ced6; font:700 12px var(--ovc-font-data, ui-monospace, monospace); text-anchor:middle; }
  .gw-ps { fill:#7fd19a; font:700 12px var(--ovc-font-data, ui-monospace, monospace); text-anchor:middle; }
  .gw-ps.off { fill:#8a96a0; }
  .pgraphic svg.dev.gw.ports { width:100%; height:auto; }
  :host { --ovc-dn:#2a78d6; --ovc-up:#eb6834; --ovc-grid:color-mix(in srgb, var(--primary-text-color) 9%, transparent); }
  :host([dark]) { --ovc-dn:#3987e5; --ovc-up:#d95926; }
  .uchead { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin:2px 0 4px; }
  .uchead .muted { font-size:11px; }
  .rchips { margin-left:auto; display:inline-flex; gap:4px; }
  .rchip { font:inherit; font-size:11px; padding:2px 8px; border-radius:10px; cursor:pointer; border:1px solid var(--divider-color);
    background:var(--card-background-color); color:var(--primary-text-color); }
  .rchip.on { border-color:var(--primary-color); color:var(--primary-color); font-weight:600; }
  .ulegend { display:flex; gap:14px; flex-wrap:wrap; font-size:11.5px; color:var(--secondary-text-color); margin-bottom:2px; }
  .ulegend b { color:var(--primary-text-color); font-weight:600; font-variant-numeric:tabular-nums; margin-left:2px; }
  i.key { display:inline-block; width:12px; height:2px; border-radius:1px; vertical-align:middle; margin-right:5px; }
  i.key.dn { background:var(--ovc-dn); } i.key.up { background:var(--ovc-up); }
  .uchartwrap { position:relative; }
  svg.uchart { display:block; width:100%; height:auto; touch-action:none; }
  svg.uchart .grid { stroke:var(--ovc-grid); stroke-width:1; }
  svg.uchart .ytick { fill:var(--secondary-text-color); font-size:9.5px; text-anchor:end; font-variant-numeric:tabular-nums; }
  svg.uchart .xtick { fill:var(--secondary-text-color); font-size:9.5px; text-anchor:middle; }
  svg.uchart .yunit { fill:var(--secondary-text-color); font-size:9.5px; text-anchor:start; }
  svg.uchart .area.dn { fill:var(--ovc-dn); opacity:.12; }
  svg.uchart .line { fill:none; stroke-width:2; stroke-linejoin:round; stroke-linecap:round; }
  svg.uchart .line.dn { stroke:var(--ovc-dn); } svg.uchart .line.up { stroke:var(--ovc-up); }
  svg.uchart .peak { fill:var(--ovc-dn); stroke:var(--card-background-color); stroke-width:2; }
  svg.uchart .peaklabel { fill:var(--primary-text-color); font-size:10px; font-weight:600; paint-order:stroke; stroke:var(--card-background-color); stroke-width:3px; }
  svg.uchart .cross { stroke:var(--secondary-text-color); stroke-width:1; }
  svg.uchart .hdot { stroke:var(--card-background-color); stroke-width:2; } svg.uchart .hdot.dn { fill:var(--ovc-dn); } svg.uchart .hdot.up { fill:var(--ovc-up); }
  svg.uchart .hit { fill:transparent; cursor:crosshair; }
  .utip { position:absolute; top:4px; display:grid; gap:2px; padding:5px 8px; border-radius:6px; font-size:11px; pointer-events:none;
    background:var(--card-background-color); border:1px solid var(--divider-color); box-shadow:0 2px 6px rgba(0,0,0,.12); white-space:nowrap; }
  .utip[hidden] { display:none; }
  .uchart-empty { font-size:12px; color:var(--secondary-text-color); padding:24px 4px; text-align:center; border:1px dashed var(--divider-color); border-radius:8px; }
  svg.spark { display:block; } svg.spark .spark-line { fill:none; stroke:var(--ovc-dn); stroke-width:1.4; stroke-linejoin:round; }
  svg.spark .spark-area { fill:var(--ovc-dn); opacity:.14; } svg.spark .spark-base { stroke:var(--ovc-grid); }
  .lspark { display:inline-block; vertical-align:middle; margin-left:4px; cursor:pointer; border-radius:3px; }
  .lspark:hover { outline:1px solid var(--primary-color); outline-offset:1px; }
  .sparkpop { position:fixed; z-index:20; width:380px; max-width:calc(100vw - 16px); box-sizing:border-box; padding:10px 12px 8px;
    background:var(--card-background-color, #fff); color:var(--primary-text-color); border:1px solid var(--divider-color);
    border-radius:10px; box-shadow:0 6px 24px rgba(0,0,0,.18); pointer-events:none; font-size:13px; }
  .sparkpop[hidden] { display:none; }
  .sparkpop .pophint { margin-top:4px; font-size:11px; color:var(--secondary-text-color); }
  table.uports tr[data-rport] { cursor:pointer; }
  table.uports tr.sel td { background:color-mix(in srgb, var(--primary-color) 9%, transparent); }
  table.uports td.trend { padding:2px 4px; width:48px; }
  table.uports td:nth-child(3), table.uports td:nth-child(1) { white-space:nowrap; }
  .vsec { font-size:11px; font-weight:600; text-transform:uppercase; letter-spacing:.04em; color:var(--secondary-text-color); margin:6px 0 -2px; }
  .vrow.vstack { flex-direction:column; align-items:stretch; gap:6px; }
  .vchips { display:flex; flex-wrap:wrap; gap:4px; }
  .rchip[disabled] { opacity:.4; cursor:not-allowed; }
  .vtoggle { cursor:pointer; } .vtoggle input { width:18px; height:18px; accent-color:var(--primary-color); }
  .panel { overflow-anchor:none; position:absolute; right:12px; top:58px; width:360px; max-width:calc(100% - 24px); max-height:70%; overflow:auto;
    background:var(--card-background-color); border:1px solid var(--divider-color); border-radius:12px;
    box-shadow:0 4px 16px rgba(0,0,0,.2); padding:12px 14px; z-index:2; font-size:14px; }
  .panel .ptitle b { font-size:16px; }
  .panel table { font-size:13.5px; }
  .panel td { padding:5px 6px; }
  .panel td:first-child { color:var(--secondary-text-color); }
  .panel .act { font-size:13.5px; padding:6px 12px; }
  .panel table.svc td:first-child { color:var(--primary-text-color); font-weight:600; }
  .panel .muted.err { color:var(--error-color,#db4437); font-weight:600; }
  .ptitle { display:flex; align-items:center; gap:8px; margin-bottom:6px; }
  .ptitle b { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .close { border:none; background:none; font-size:20px; cursor:pointer; color:var(--secondary-text-color); }
  table { width:100%; border-collapse:collapse; font-size:12px; }
  td { padding:3px 4px; border-top:1px solid var(--divider-color); vertical-align:top; word-break:break-word; }
  td:first-child { color:var(--secondary-text-color); width:34%; max-width:150px; overflow-wrap:anywhere; word-break:normal; }
  td + td { overflow-wrap:anywhere; word-break:normal; }
  /* phone layout */
  .phmenubtn { margin-left:auto; display:inline-flex; align-items:center; justify-content:center; width:36px; height:36px; padding:0;
    border:1px solid var(--divider-color); border-radius:8px; background:var(--card-background-color); color:var(--primary-text-color); }
  .phmenubtn.on { border-color:var(--primary-color); color:var(--primary-color); }
  .phtools { display:flex; flex-wrap:wrap; align-items:center; gap:10px; width:100%; }
  .phtools[hidden] { display:none !important; }
  .phtools .stats { margin-left:0; }
  .crumbs { display:flex; align-items:center; gap:2px; padding:4px 8px; overflow-x:auto; white-space:nowrap; border-bottom:1px solid var(--divider-color); }
  .crumb { border:0; background:none; color:var(--primary-color); font:inherit; font-size:14px; padding:8px 6px; border-radius:6px; cursor:pointer; }
  .crumb.cur { color:var(--primary-text-color); font-weight:600; display:inline-flex; align-items:center; gap:4px; }
  .crumb.cur.on { background:color-mix(in srgb, var(--primary-color) 12%, transparent); }
  .crumb ha-icon { --mdc-icon-size:16px; color:var(--secondary-text-color); }
  .crsep { color:var(--secondary-text-color); }
  .toggle.drill { font-size:17px; line-height:17px; font-weight:600; }
  :host([phone]) .header { padding:8px 10px; gap:8px; }
  :host([phone]) .viewport { touch-action:pan-x pan-y; }
  /* phone: tabs, VLAN and UNP chips stay on one line each and scroll sideways, so the map keeps the screen */
  :host([phone]) .tabs { max-width:100%; overflow-x:auto; scrollbar-width:none; }
  :host([phone]) .vlans { flex-wrap:nowrap; overflow-x:auto; padding:6px 10px; scrollbar-width:none; }
  :host([phone]) .vlans > * { flex:0 0 auto; }
  :host([phone]) .panel, :host([phone]) .panel.wide, :host([phone]) .panel.xwide { position:fixed; left:0; right:0; bottom:0; top:auto;
    width:auto; max-width:none; max-height:72vh; border-radius:14px 14px 0 0; padding-top:20px; z-index:20; box-shadow:0 -4px 24px rgba(0,0,0,.28); }
  :host([phone]) .panel::before { content:""; position:absolute; top:7px; left:50%; width:40px; height:4px; margin-left:-20px; border-radius:2px;
    background:var(--divider-color); }
  :host([phone]) .panel .ptitle { touch-action:none; }
`;

// ---------- sidebar panel: the map full screen in the main pane ----------
class OvCirrusNetworkPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
  }

  set hass(hass) {
    this._hass = hass;
    this._build();
    if (this._card) this._card.hass = hass;
    if (this._menu) this._menu.hass = hass;
  }

  set narrow(narrow) {
    this._narrow = narrow;
    if (this._menu) this._menu.narrow = narrow;
  }

  set panel(panel) {
    this._panel = panel;
    if (this._titleEl) this._titleEl.textContent = panel?.config?.title || "Network";
  }

  set route(_route) {}

  _build() {
    if (this._card || !this._hass) return;
    this.shadowRoot.innerHTML = `<style>
      :host { display:flex; flex-direction:column; height:100%; background:var(--primary-background-color); }
      .toolbar { display:flex; align-items:center; gap:4px; height:var(--header-height, 56px); padding:0 12px 0 4px;
        box-sizing:border-box; flex:0 0 auto; background:var(--app-header-background-color, var(--primary-color));
        color:var(--app-header-text-color, var(--text-primary-color, #fff));
        border-bottom:var(--app-header-border-bottom, none); font-size:20px; font-weight:400; }
      .title { margin-left:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .body { flex:1 1 auto; min-height:0; }
      ovcirrus-network-map { height:100%; }
    </style>
    <div class="toolbar"><ha-menu-button></ha-menu-button><div class="title"></div></div>
    <div class="body"></div>`;
    this._menu = this.shadowRoot.querySelector("ha-menu-button");
    this._menu.hass = this._hass;
    this._menu.narrow = this._narrow;
    this._titleEl = this.shadowRoot.querySelector(".title");
    this._titleEl.textContent = this._panel?.config?.title || "Network";
    this._card = document.createElement("ovcirrus-network-map");
    this._card.setConfig({ ...(this._panel?.config?.card || {}), height: "fill", title: false });
    this.shadowRoot.querySelector(".body").appendChild(this._card);
    this._card.hass = this._hass;
  }
}

if (!customElements.get("ovcirrus-network-panel")) {
  customElements.define("ovcirrus-network-panel", OvCirrusNetworkPanel);
}

console.info(`%c OVCIRRUS-NETWORK-MAP %c v${CARD_VERSION} `, "background:#0e6f8f;color:#fff;border-radius:3px 0 0 3px", "background:#ddd;color:#000;border-radius:0 3px 3px 0");

if (!customElements.get("ovcirrus-network-map")) {
  customElements.define("ovcirrus-network-map", OvCirrusNetworkMap);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "ovcirrus-network-map",
    name: "OmniVista Cirrus network map",
    description: "Auto-drawn network topology from Cirrus LLDP, clients and switch MAC tables.",
    preview: false,
  });
}
