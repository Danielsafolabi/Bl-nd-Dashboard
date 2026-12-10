import { useCallback, useEffect, useMemo, useState } from "react";
import BarChart from "@cloudscape-design/components/bar-chart";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import ExpandableSection from "@cloudscape-design/components/expandable-section";
import Flashbar, { FlashbarProps } from "@cloudscape-design/components/flashbar";
import Header from "@cloudscape-design/components/header";
import KeyValuePairs from "@cloudscape-design/components/key-value-pairs";
import Select, { SelectProps } from "@cloudscape-design/components/select";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator, { StatusIndicatorProps } from "@cloudscape-design/components/status-indicator";
import Table from "@cloudscape-design/components/table";
import { AlertRow, AuthError, BridgeStatus, Device, EventRow, Privacy, State, StatsBucket, ago, api, clock } from "./api";

//Polling time so this Everything is calculated in 2 second intervals
const POLL_MS = 2000;

const STATE_UI: Record<State, { type: StatusIndicatorProps.Type; label: string }> = {
  IDLE: { type: "success", label: "Idle" },
  FALLING: { type: "warning", label: "Falling" },
  LAYING: { type: "warning", label: "Person On the floor" },
  ALERT: { type: "error", label: "ALERT: fall detected" },
};

// Colours for the room cards' state pill (design A). Text colours pass 4.5:1 contrast.
const PILL: Record<State | "OFFLINE" | "NONE", { bg: string; fg: string; label: string }> = {
  IDLE: { bg: "#DCFCE7", fg: "#166534", label: STATE_UI.IDLE.label },
  FALLING: { bg: "#FEF3C7", fg: "#92400E", label: STATE_UI.FALLING.label },
  LAYING: { bg: "#FFEDD5", fg: "#9A3412", label: STATE_UI.LAYING.label },
  ALERT: { bg: "#E11D48", fg: "#FFFFFF", label: "FALL ALERT" },
  OFFLINE: { bg: "#E2E8F0", fg: "#334155", label: "Offline" },
  NONE: { bg: "#E2E8F0", fg: "#334155", label: "No data yet" },
};

const DOT: Record<State, string> = { IDLE: "#16A34A", FALLING: "#F59E0B", LAYING: "#F97316", ALERT: "#E11D48" };

// Link to the debug-bridge ESP32 (server started with BLIND_BRIDGE; see server/app/bridge.py).
function BridgeBadge({ bridge, offlineAfter }: { bridge: BridgeStatus; offlineAfter: number }) {
  const via = bridge.mode === "ble" ? "Bluetooth" : `USB (${bridge.port})`;
  const fresh = bridge.last_frame_at != null && Date.now() / 1000 - bridge.last_frame_at <= offlineAfter;
  let type: StatusIndicatorProps.Type = "pending";
  let text = "Starting";
  if (bridge.link === "connected") {
    type = fresh ? "success" : "warning";
    text = fresh ? `Connected via ${via}` : `Connected via ${via}, but no states from the Kria`;
  } else if (bridge.link === "searching") {
    type = "loading";
    text = `Searching (${via})`;
  } else if (bridge.link === "error") {
    type = "error";
    text = `Not connected (${via})`;
  }
  return (
    <SpaceBetween size="xxs">
      <StatusIndicator type={type}>{text}</StatusIndicator>
      {bridge.link !== "connected" && bridge.detail && <Box variant="small">{bridge.detail}</Box>}
      <Box variant="small">Feeds device <Box variant="code" display="inline">{bridge.device_id}</Box></Box>
    </SpaceBetween>
  );
}

function StateBadge({ state }: { state: State | null }) {
  if (!state) return <StatusIndicator type="pending">No data yet</StatusIndicator>;
  const ui = STATE_UI[state];
  return <StatusIndicator type={ui.type}>{ui.label}</StatusIndicator>;
}

function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

function hhmm(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export default function Dashboard({ onAuthLost }: { onAuthLost: () => void }) {
  const [devices, setDevices] = useState<Device[]>([]);
  const [alerts, setAlerts] = useState<AlertRow[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [recent, setRecent] = useState<EventRow[]>([]);
  const [stats, setStats] = useState<StatsBucket[]>([]);
  const [privacy, setPrivacy] = useState<Privacy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deviceFilter, setDeviceFilter] = useState<SelectProps.Option>({ value: "", label: "All devices" });
  const [bridge, setBridge] = useState<BridgeStatus>({ enabled: false });
  const [offlineAfter, setOfflineAfter] = useState(5);
  const [, setTick] = useState(0); // re-render so "x s ago" stays fresh

  const load = useCallback(async () => {
    try {
      const filtered = deviceFilter.value || undefined;
      const [d, a, e, s, all] = await Promise.all([
        api.devices(), api.alerts(), api.events(filtered), api.stats(24),
        filtered ? api.events() : Promise.resolve(null),   // "Recent activity" always shows every room
      ]);
      setDevices(d.devices);
      setOfflineAfter(d.offline_after_s);
      setAlerts(a.alerts);
      setEvents(e.events);
      setRecent((all ?? e).events.slice(0, 6));
      setStats(s.buckets);
      setError(null);
    } catch (err) {
      if (err instanceof AuthError) onAuthLost();
      else setError("Can't reach the server. Retrying...");
    }
    // Separate from the main load: an older server without /api/bridge must not break the page.
    api.bridge().then(setBridge).catch(() => setBridge({ enabled: false }));
  }, [deviceFilter, onAuthLost]);

  useEffect(() => {
    load();
    const id = setInterval(() => { load(); setTick((t) => t + 1); }, POLL_MS);
    return () => clearInterval(id);
  }, [load]);

  useEffect(() => { api.privacy().then(setPrivacy).catch(() => {}); }, []);

  const ack = async (id: string) => { await api.ack(id); load(); };

  // Oldest first: the person who has waited longest is at the top.
  const openAlerts = alerts.filter((a) => a.acked_at == null).sort((a, b) => a.ts - b.ts);
  // A room can have several open alerts (repeat falls), so count rooms separately from alerts.
  const roomsNeedingHelp = new Set(openAlerts.map((a) => a.device_id)).size;
  const helpText = roomsNeedingHelp === 1
    ? `${openAlerts[0]?.device_name} needs help${openAlerts.length > 1 ? ` (${openAlerts.length} alerts)` : ""}`
    : `${roomsNeedingHelp} rooms need help`;
  const now = Date.now() / 1000;

  // Offline rooms and connection problems stay as Cloudscape warnings, under the alert area.
  const warnings: FlashbarProps.MessageDefinition[] = [
    ...devices.filter((d) => !d.online).map((d): FlashbarProps.MessageDefinition => ({
      id: `offline-${d.id}`,
      type: "warning",
      header: `${d.name} is offline`,
      content: `${d.last_seen == null ? "Never connected" : `Last signal ${ago(d.last_seen)}`}. Falls in this room are NOT being reported until it reconnects.`,
    })),
    ...(error ? [{ id: "err", type: "warning" as const, content: error }] : []),
  ];

  const chartX = useMemo(
    () => stats.map((b) => new Date(b.hour_start * 1000).toLocaleTimeString([], { hour: "2-digit" })),
    [stats],
  );

  const deviceOptions: SelectProps.Option[] = [
    { value: "", label: "All devices" },
    ...devices.map((d) => ({ value: d.id, label: d.name })),
  ];

  const online = devices.filter((d) => d.online).length;
  const possibleFalls = stats.reduce((n, b) => n + b.falls, 0);
  const answered = alerts.filter((a) => a.acked_at != null);
  const avgResponse = answered.length
    ? duration(answered.reduce((n, a) => n + (a.acked_at! - a.ts), 0) / answered.length)
    : "–";

  const bannerText = openAlerts.length === 1
    ? `FALL ALERT · ${openAlerts[0].device_name}`
    : `FALL ALERT · ${helpText}`;

  return (
    <>
      {openAlerts.length > 0 && (
        <div className="bl-banner bl-flash" role="alert">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 3 2 20h20L12 3z" /><path d="M12 10v4" /><path d="M12 17.5v.5" />
          </svg>
          <strong className="bl-display" style={{ fontSize: 22, letterSpacing: ".02em" }}>{bannerText}</strong>
          <span style={{ fontSize: 15 }}>Acknowledge below once someone is on the way.</span>
        </div>
      )}

      <main className="bl-main">
        {warnings.length > 0 && <Flashbar items={warnings} stackItems={warnings.length > 3} />}

        {/* ---- Open alerts (the thing to look at) next to quieter system status ---- */}
        <div className="bl-row">
          <section className={`bl-hero ${openAlerts.length ? "alert bl-flash" : "calm"}`} aria-live="polite">
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 24 }}>
              <div className="bl-big bl-display">{openAlerts.length}</div>
              <div style={{ flex: "1 1 220px", display: "flex", flexDirection: "column", gap: 6 }}>
                <span style={{ fontSize: 15, fontWeight: 700, letterSpacing: ".1em" }}>OPEN ALERTS</span>
                <strong style={{ fontSize: 22, lineHeight: 1.25 }}>
                  {openAlerts.length === 0 ? "All clear"
                    : helpText}
                </strong>
                <span style={{ fontSize: 15, opacity: 0.92 }}>
                  {openAlerts.length === 0 ? "No one needs help right now"
                    : openAlerts.length === 1 ? `Person on the floor, alert raised ${duration(now - openAlerts[0].ts)} ago`
                    : "Longest waiting first"}
                </span>
              </div>
              {openAlerts.length === 1 && (
                <button className="bl-ack" onClick={() => ack(openAlerts[0].id)}>Acknowledge</button>
              )}
              {openAlerts.length === 0 && (
                <svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="#047857" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label="All clear">
                  <circle cx="12" cy="12" r="9" /><path d="m8 12.5 2.8 2.8L16.5 9.5" />
                </svg>
              )}
            </div>
            {openAlerts.length > 1 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {openAlerts.map((a) => (
                  <div className="bl-alert-row" key={a.id}>
                    <strong style={{ fontSize: 17, flexGrow: 1 }}>{a.device_name}</strong>
                    <span style={{ fontSize: 15 }}>raised {duration(now - a.ts)} ago</span>
                    <button className="bl-ack" onClick={() => ack(a.id)}>Acknowledge</button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="bl-card bl-status">
            <h2 className="bl-eyebrow">System status</h2>
            <div className="bl-stat"><span>Devices online</span><span>{online}/{devices.length}</span></div>
            {bridge.enabled && (
              <div className="bl-stat"><span>ESP32 bridge</span><BridgeBadge bridge={bridge} offlineAfter={offlineAfter} /></div>
            )}
            <div className="bl-stat"><span>Possible falls · 24 h</span><span>{possibleFalls}</span></div>
            <div className="bl-stat"><span>Avg. response time</span><span>{avgResponse}</span></div>
          </section>
        </div>

        {/* ---- Rooms + side panel ---- */}
        <div className="bl-row" style={{ alignItems: "flex-start" }}>
          <section style={{ flex: "999 1 560px", minWidth: 0, display: "flex", flexDirection: "column", gap: 14 }}>
            <h2 className="bl-display" style={{ margin: 0, fontSize: 20 }}>Rooms</h2>
            {devices.length === 0 && (
              <div className="bl-card bl-muted">No devices registered. Use <code>manage.py add-device</code>.</div>
            )}
            <div className="bl-rooms">
              {devices.map((d) => {
                const pill = !d.online ? PILL.OFFLINE : d.current_state ? PILL[d.current_state] : PILL.NONE;
                return (
                  <div key={d.id} className={`bl-room ${d.open_alert ? "alert bl-ring" : ""}`}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <strong style={{ fontSize: 17 }}>{d.name}</strong>
                      <span style={{ fontSize: 12, color: "#64748B" }}>{d.id}</span>
                    </div>
                    <span className="bl-pill" style={{ background: pill.bg, color: pill.fg }}>● {pill.label}</span>
                    <div className="bl-muted">
                      {d.open_alert
                        ? "Open alert, not acknowledged yet"
                        : d.online ? `Last update ${ago(d.last_seen)}` : d.last_seen == null ? "Never connected" : `Last signal ${ago(d.last_seen)}`}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <aside style={{ flex: "1 1 320px", display: "flex", flexDirection: "column", gap: 16 }}>
            <section className="bl-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <h2 className="bl-display" style={{ margin: 0, fontSize: 18 }}>Recent activity</h2>
              {recent.length === 0 && <span className="bl-muted">Nothing yet</span>}
              {recent.map((e) => (
                <div key={e.id} style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 14 }}>
                  <span className="bl-dot" style={{ background: DOT[e.state] }} />
                  <span style={{ flexGrow: 1 }}>{e.device_name}: {PILL[e.state].label}</span>
                  <span style={{ color: "#64748B", fontSize: 12, whiteSpace: "nowrap", flexShrink: 0 }}>{hhmm(e.ts)}</span>
                </div>
              ))}
            </section>

            <section className="bl-card" style={{ background: "#ECFEFF", borderColor: "#A5F3FC", display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", gap: 12 }}>
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#0E7490" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
                  <path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3z" /><path d="m9 12 2 2 4-4" />
                </svg>
                <div style={{ fontSize: 14, color: "#155E75" }}>
                  <strong style={{ display: "block", fontSize: 15, marginBottom: 4 }}>Privacy by design</strong>
                  No camera images are stored or sent. Only room, state and time
                  {privacy ? `, kept for ${privacy.retention_days} days.` : "."}
                </div>
              </div>
              {privacy && (
                <ExpandableSection headerText="What exactly is stored">
                  <SpaceBetween size="s">
                    <KeyValuePairs
                      columns={1}
                      items={[
                        { label: "Data kept per event", value: privacy.camera_derived_fields.join(", ") },
                        { label: "Only payload accepted from a device", value: `${privacy.accepted_device_payload.join(", ")} (max ${privacy.max_device_frame_bytes} bytes)` },
                        { label: "Enforced by", value: privacy.enforced_by },
                      ]}
                    />
                    {privacy.schema.map((t) => (
                      <Box key={t.collection} variant="code">{t.collection} {"{"} {t.fields.join(", ")} {"}"}</Box>
                    ))}
                  </SpaceBetween>
                </ExpandableSection>
              )}
            </section>
          </aside>
        </div>

        {/* ---- Details below the fold (Cloudscape) ---- */}
        <Container header={<Header description="Per hour, last 24 hours. A possible fall that ends with the person getting up is not an alert.">Falls and alerts</Header>}>
          <BarChart
            series={[
              { title: "Possible falls (entered FALLING)", type: "bar", data: stats.map((b, i) => ({ x: chartX[i], y: b.falls })) },
              { title: "Confirmed alerts", type: "bar", data: stats.map((b, i) => ({ x: chartX[i], y: b.alerts })) },
            ]}
            xScaleType="categorical"
            xTitle="Hour"
            yTitle="Count"
            height={220}
            hideFilter
            empty={<Box textAlign="center" color="inherit">No data yet</Box>}
          />
        </Container>

        <Table
          header={<Header counter={`(${alerts.length})`}>Alert history</Header>}
          items={alerts}
          trackBy="id"
          variant="container"
          empty={<Box textAlign="center" color="inherit">No alerts</Box>}
          columnDefinitions={[
            { id: "ts", header: "Raised", cell: (a) => `${clock(a.ts)} (${ago(a.ts)})` },
            { id: "device", header: "Device", cell: (a) => a.device_name },
            {
              id: "status", header: "Status",
              cell: (a) => a.acked_at
                ? <StatusIndicator type="success">Acknowledged by {a.acked_by} after {duration(a.acked_at - a.ts)}</StatusIndicator>
                : <StatusIndicator type="error">Open</StatusIndicator>,
            },
            { id: "action", header: "", cell: (a) => a.acked_at ? null : <Button variant="inline-link" onClick={() => ack(a.id)}>Acknowledge</Button> },
          ]}
        />

        <Table
          header={
            <Header
              counter={`(${events.length})`}
              description="State changes only. Repeated frames are counted as a heartbeat and not stored."
              actions={<Select selectedOption={deviceFilter} options={deviceOptions} onChange={({ detail }) => setDeviceFilter(detail.selectedOption)} />}
            >
              State history
            </Header>
          }
          items={events}
          trackBy="id"
          variant="container"
          empty={<Box textAlign="center" color="inherit">No state changes yet</Box>}
          columnDefinitions={[
            { id: "ts", header: "Time", cell: (e) => clock(e.ts) },
            { id: "device", header: "Device", cell: (e) => e.device_name },
            { id: "from", header: "Previous state", cell: (e) => e.prev_state ? <StateBadge state={e.prev_state} /> : <Box color="text-status-inactive">(first report)</Box> },
            { id: "state", header: "New state", cell: (e) => <StateBadge state={e.state} /> },
          ]}
        />
      </main>
    </>
  );
}
