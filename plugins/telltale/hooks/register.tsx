// hooks module. SDD §1.4, §3. The only place in this plugin that touches `$`.
// Allowed `$` calls (00-共同規則 / SDD §1.4): $.ui.resolve, $.ui.invalidate,
// $.clock.now, $.clock.every, $.store.get, $.store.set, $.command.register,
// $.agent.list, $.env.get, $.ui.open, $.session.id, $.store.keys, $.store.delete.

import type { On, PluginOptions, Register } from "claude-code";
import { clearDismissable, effectiveEdge, runTelltale, type AgentsView, type TelltaleState } from "./command";
import { BAND_ROWS_MAX, layout, MIN_COLUMNS, nextStage, rowsForStage, type Stage, type Stages } from "./layout";
import type { BandPanel, BandProps } from "./hit";
import type { Panel } from "./panel";
import { onRow } from "./panels/agents";
import {
  applySpinner,
  applyTaskNotification,
  applyTurnComplete,
  applyTurnStart,
  applyTurnStep,
  type Cells,
  type PendingSpawn,
} from "./observe";

// The band's props are owned by hit.ts (pure); re-exported here so tests and band.tsx share one shape.
export type { BandPanel, BandProps };
import { PANELS } from "./panels/index";

// SDD §3: a poll result whose JSON encoding exceeds this is dropped, not stored.
const DATA_MAX_BYTES = 64 * 1024;

// Ticket 29 (SDD §2.8 "換邊 auto 退路"): has the Pane's `ui.render` actually
// reached this hooks module this session? A real module-level variable (not
// a `registerHooks` closure local like `headless`/`sid`) because
// `buildBandProps` — a top-level function `claude plugin validate --strict`
// requires for the reason documented on its own declaration below — reads it
// directly to compute the agents panel's effective `buttons.edge`, and a
// top-level function can't close over `registerHooks`' locals. Reset to
// `false` at the top of every interactive `session.start` (a fresh session
// hasn't seen its own Pane render yet, whatever the previous session left it
// at) — never read or written by a headless session.
let paneSeen = false;

// Ticket 26 / SDD §2.8: another session's agents cells are stale (not
// resumable) once its most recent cell update is this old; swept at the
// next interactive session.start rather than on a timer of their own.
export const STALE_SESSION_MS = 24 * 60 * 60 * 1000;

type ToggleMessage = { kind: "toggle"; id: string };
type StageMessage = { kind: "stage"; id: string };
type RowMessage = { kind: "row"; id: string; hit: string };

const isToggle = (data: unknown): data is ToggleMessage =>
  typeof data === "object" &&
  data !== null &&
  (data as { kind?: unknown }).kind === "toggle" &&
  typeof (data as { id?: unknown }).id === "string";

const isStageMessage = (data: unknown): data is StageMessage =>
  typeof data === "object" &&
  data !== null &&
  (data as { kind?: unknown }).kind === "stage" &&
  typeof (data as { id?: unknown }).id === "string";

const isRowMessage = (data: unknown): data is RowMessage =>
  typeof data === "object" &&
  data !== null &&
  (data as { kind?: unknown }).kind === "row" &&
  typeof (data as { id?: unknown }).id === "string" &&
  typeof (data as { hit?: unknown }).hit === "string";

// Ticket 24 (SDD §2.8): the title-row buttons' own three message kinds —
// same store keys `/telltale agents style|size` and `agents clear` already
// write (票 11's "按鍵與指令寫同一個鍵" rule), just reached by a click.
type StyleMessage = { kind: "style"; id: string; value: "v1" | "v2" | "v4" };
type SizeMessage = { kind: "size"; id: string; value: Stage };
type ClearMessage = { kind: "clear"; id: string };
// Ticket 27 (SDD §2.8 "換邊三態"): the title-row `[R B RB]` group's own message.
type EdgeMessage = { kind: "edge"; id: string; value: "right" | "bottom" | "both" };

const isStyleMessage = (data: unknown): data is StyleMessage =>
  typeof data === "object" &&
  data !== null &&
  (data as { kind?: unknown }).kind === "style" &&
  typeof (data as { id?: unknown }).id === "string" &&
  typeof (data as { value?: unknown }).value === "string";

const isSizeMessage = (data: unknown): data is SizeMessage =>
  typeof data === "object" &&
  data !== null &&
  (data as { kind?: unknown }).kind === "size" &&
  typeof (data as { id?: unknown }).id === "string" &&
  typeof (data as { value?: unknown }).value === "string";

const isClearMessage = (data: unknown): data is ClearMessage =>
  typeof data === "object" &&
  data !== null &&
  (data as { kind?: unknown }).kind === "clear" &&
  typeof (data as { id?: unknown }).id === "string";

const isEdgeMessage = (data: unknown): data is EdgeMessage =>
  typeof data === "object" &&
  data !== null &&
  (data as { kind?: unknown }).kind === "edge" &&
  typeof (data as { id?: unknown }).id === "string" &&
  ((data as { value?: unknown }).value === "right" ||
    (data as { value?: unknown }).value === "bottom" ||
    (data as { value?: unknown }).value === "both");

const stagesOf = (p: Panel): Stages | undefined => p.stages;

// Ticket 23: whether any active panel is currently erroring — read before
// `layout()` runs so it can force the status row on even when nothing got
// dropped for height (SDD §1.2). A top-level function for the same
// `claude plugin validate --strict` reason `buildBandProps` already
// documents below (it only follows `$` into a function named at the top of
// this file).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function anyPanelErroring(active: readonly Panel[], $: any, liveKey: (base: string) => string): Promise<boolean> {
  const errors = await Promise.all(
    active.map(async (p) => {
      const key = p.id === "agents" ? liveKey("error.agents") : `error.${p.id}`;
      return ((await $.store.get(key)) as string | undefined) ?? "";
    }),
  );
  return errors.some((error) => error !== "");
}

// Ticket 27 (SDD §2.8 "換邊三態"): the Pane's open/close side effect of
// setting `edge.agents` — called from both `command.run` (via `agents edge
// <v>`'s `writes`) and `ui.message { kind: "edge" }`, so it has to be a
// top-level function (the same reason `buildBandProps` below is one): `claude
// plugin validate --strict` only follows `$` into a function named at the
// top of this file, not into a closure reachable from two different hook
// bodies. `bottom` never has a Pane to draw into; `right`/`both` both do.
// Ticket 29: `value` widens to include "auto" — `/telltale agents edge auto`
// writes it through the same `writes` path as right/bottom/both (below), and
// "auto" belongs in the `else` branch same as right/both (it still wants the
// Pane open; the AbovePrompt fallback is what covers a host that never
// actually renders it).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function applyEdge($: any, value: "auto" | "right" | "bottom" | "both"): Promise<void> {
  if (value === "bottom") {
    await $.ui.close({ id: "telltale" });
  } else {
    await $.ui.open({ id: "telltale", title: "telltale" });
  }
}

// Ticket 16: shared by both `ui.render` sites (AbovePrompt and Pane) —
// the same `props` algorithm regardless of which surface ends up drawing
// it, only `maxRows`/`viewport.columns` differ per call site. A top-level
// function declaration, not a closure inside `registerHooks`: `claude
// plugin validate --strict` only follows `$` into a function named at the
// top of this file (see `registerHooks`'s own comment on the same rule),
// so `active` is threaded in as a parameter instead of being read from a
// closure.
// `$`'s exact type is whatever the caller's own hook parameter infers to
// (AbovePrompt's and Pane's differ only in fields this function never
// touches, plus there's no `tsc` step in this repo's checks — see
// 00-共同規則); left as `any` rather than re-deriving a shared alias.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
// Ticket 27 (SDD §2.8 "換邊三態"): `only` narrows which panels this pass
// lays out and draws — `"agents"` for the Pane at `edge.agents === "both"`,
// `"others"` for AbovePrompt at the same value; `undefined` (every other
// edge value) keeps the old whole-`active` behavior. Filtered before
// `wants`/`anyPanelErroring` too, so a panel that isn't drawn here doesn't
// consume row budget or force the status row on for an error the other site
// is already showing.
async function buildBandProps(
  active: readonly Panel[],
  $: any,
  maxRows: number,
  viewportColumns: number | undefined,
  placement: "dock" | "inline",
  liveKey: (base: string) => string,
  only?: "agents" | "others",
  cap: number = BAND_ROWS_MAX,
): Promise<BandProps> {
  const drawn = only === "agents" ? active.filter((p) => p.id === "agents") : only === "others" ? active.filter((p) => p.id !== "agents") : active;
  const byId = new Map(drawn.map((p) => [p.id, p] as const));
  const panelsState = ((await $.store.get("panels")) as Record<string, boolean> | undefined) ?? {};
  const wants = await Promise.all(
    drawn
      .filter((p) => panelsState[p.id] ?? p.defaultOn)
      .map(async (p) => {
        if (!stagesOf(p)) return { id: p.id, minRows: p.minRows, wantRows: p.wantRows };
        const stage = ((await $.store.get(`size.${p.id}`)) as Stage | undefined) ?? p.defaultStage ?? "compact";
        const { minRows, wantRows } = rowsForStage(stage, cap);
        return { id: p.id, minRows, wantRows };
      }),
  );

  const status = await anyPanelErroring(drawn, $, liveKey);
  const { slots, dropped, total, status: statusRow } = layout(wants, maxRows, { status, cap });
  const columnsForView = Math.max(MIN_COLUMNS, viewportColumns ?? 80);
  const now = await $.clock.now();

  const bandPanels = await Promise.all(
    slots.map(async (slot) => {
      const p = byId.get(slot.id)!;
      const error = ((await $.store.get(p.id === "agents" ? liveKey("error.agents") : `error.${p.id}`)) as string | undefined) ?? "";

      // Ticket 17 (票 16 遺留接線 item 2): the agents panel's poll result
      // lives at the `agents.cells` key, not `data.agents` like every other
      // panel (register.tsx's own tick loop writes it there — see below) —
      // so its `view()` is fed straight from that key instead of the
      // shared `data.<id>` cache. Ticket 26: session-keyed via `liveKey`.
      if (p.id === "agents") {
        const cells = ((await $.store.get(liveKey("agents.cells"))) as Record<string, import("./cells").Cell> | undefined) ?? {};
        // Ticket 24 / SDD §2.8 "樣式預設依 placement": a stored v1/v2/v4
        // wins outright; unset or the literal "auto" falls back to what
        // the placement implies (DESIGN §4: dock -> v2, inline -> v1).
        const storedStyle = (await $.store.get("style.agents")) as "auto" | "v1" | "v2" | "v4" | undefined;
        const style = storedStyle !== undefined && storedStyle !== "auto" ? storedStyle : placement === "dock" ? "v2" : "v1";
        const size = ((await $.store.get(`size.${p.id}`)) as Stage | undefined) ?? p.defaultStage ?? "compact";
        // Ticket 27: the title row's `[R B RB]` group's active button.
        // Ticket 29: the *effective* value (module-level `paneSeen`), not
        // the raw stored one — `auto`/unset shows `bottom` until the Pane
        // has actually rendered, `right` after.
        const storedEdge = (await $.store.get("edge.agents")) as "auto" | "right" | "bottom" | "both" | undefined;
        const edge = effectiveEdge(storedEdge, paneSeen);
        // Ticket 31 (SDD §2.8): the click state onRow wrote (register.tsx's
        // `ui.message` "row" branch, ticket 17) has to reach the Client the
        // same way `cells`/`style` do — `null`, not `undefined`, when
        // nothing's stored (the engine rejects an undefined prop).
        const expanded = ((await $.store.get(liveKey("agents.expanded"))) as import("./cells").Expanded | undefined) ?? null;
        const view = p.view(cells, columnsForView, slot.rows) as { kind?: string; cells?: unknown };
        return {
          id: p.id,
          label: p.label,
          rows: slot.rows,
          lines: [],
          ...(view.kind === "cells" ? { cells: view.cells, style, expanded } : {}),
          buttons: { style, size, edge },
          at: null,
          error: error === "" ? null : error,
          stages: Boolean(stagesOf(p)),
        } as unknown as BandPanel;
      }

      const cached = (await $.store.get(`data.${p.id}`)) as { at: number; data: unknown } | undefined;
      const view = p.view(cached?.data, columnsForView, slot.rows) as { lines: BandPanel["lines"] };
      return {
        id: p.id,
        label: p.label,
        rows: slot.rows,
        lines: view.lines,
        at: cached?.at ?? null,
        error: error === "" ? null : error,
        stages: Boolean(stagesOf(p)),
      };
    }),
  );

  return {
            columnsHint: viewportColumns ?? 80,
            total,
            panels: bandPanels,
            dropped,
            now,
            status: statusRow,
          } satisfies BandProps;
}

// Ticket 13 §2.7: hello/clock are dev-only scaffolding, gated behind
// `TELLTALE_DEV=1`. A panel doesn't know this about itself (framework
// policy, not panel data) — see `Panel<D>` in panel.ts, which has no such flag.
const DEV_ONLY_PANEL_IDS = new Set(["hello", "clock"]);

// `claude plugin validate --strict` requires the exported `register`'s own
// declaration to be a literal function that hands `on` straight to a
// function named at the top of this file — not to the result of calling a
// factory (`makeRegister(PANELS)` fails: "register is exported as something
// other than a const function"). So the actual `on(...)` wiring lives in
// this plain top-level function, and both `register` and `makeRegister`
// below just forward into it with a different `panels` list.
const registerHooks = (panels: readonly Panel[], on: On, options: PluginOptions): void => {
  // Ticket 13 §2.7: which panels are live this session — everything until
  // `TELLTALE_DEV=1` is checked in session.start, then narrowed. `$` only
  // exists inside a hook (SDD §2.7's "register 時讀" is imprecise — flagged
  // to the parent), so this starts as the full list and session.start
  // narrows it before anything else runs.
  let active: readonly Panel[] = panels;
  const byId = (): Map<string, Panel> => new Map(active.map((p) => [p.id, p] as const));

  // Ticket 26 / SDD §2.8: `headless` gates every hook down to a no-op
  // (`$.command.register` in session.start aside) once session.start sees
  // `e.isInteractive === false`; `sid` (from `$.session.id()`) keys the
  // three live-data store keys so concurrent sessions never see each
  // other's agents cells (`liveKey` is the one place that does the keying —
  // every read/write of agents.cells/expanded/error.agents goes through it).
  let headless = false;
  let sid = "";
  const liveKey = (base: string): string => `${base}.${sid}`;

  // Ticket 12 §2.6a: spawns seen via turn.step's Agent tool uses, kept in
  // memory (not `$.store` — SDD §2.6) until the agents panel's poll pairs
  // them up against `$.agent.list()`.
  let pendingSpawns: PendingSpawn[] = [];
  const takePending = (): PendingSpawn[] => {
    const out = pendingSpawns;
    pendingSpawns = [];
    return out;
  };

  on("session.start", async ($, e, next) => {
    // Ticket 26 / SDD §2.8: a headless session (Claude Desktop's `-p`/SDK/
    // stream-json runs) shares this plugin's `$.store` file with every
    // interactive terminal session — it must never poll, seed, sweep or
    // open a Pane into that shared state. `isInteractive` missing (an old
    // harness, or `{}`) is treated as interactive, not headless.
    const isInteractive = (e as { isInteractive?: boolean }).isInteractive;
    headless = isInteractive === false;

    await $.command.register({
      name: "telltale",
      description: "Toggle panels, or show what the band is doing",
      argumentHint: "[status|help|on|off|<panel> [on|off]]",
    });

    if (headless) return next(e);

    // Ticket 29: this session hasn't had a Pane render reach it yet, no
    // matter what a previous `registerHooks` call (a different session, or
    // an earlier test's `boot()`) left `paneSeen` at.
    paneSeen = false;

    const dev = await $.env.get("TELLTALE_DEV");
    active = panels.filter((p) => !DEV_ONLY_PANEL_IDS.has(p.id) || dev === "1");

    const existing = (await $.store.get("panels")) as Record<string, boolean> | undefined;
    const panelsState: Record<string, boolean> = { ...existing };
    for (const p of active) {
      if (!(p.id in panelsState)) {
        const seed = options[`panel_${p.id}`];
        panelsState[p.id] = typeof seed === "boolean" ? seed : p.defaultOn;
      }
    }
    await $.store.set("panels", panelsState);

    const hasAgents = active.some((p) => p.id === "agents");
    if (hasAgents) {
      // Ticket 26: this session's own id, read once and kept for the rest
      // of the session — every agents.cells/expanded/error.agents key this
      // hooks module touches from here on goes through `liveKey`.
      sid = await $.session.id();

      // Sweep: drop another session's agents cells once they're stale
      // (empty, or their newest cell update is more than a day old) —
      // still-live sessions (or ones just started, nothing stale yet) are
      // left alone; only this plugin's own `agents.*` keys are ever touched.
      const now = await $.clock.now();
      const keys = await $.store.keys();
      for (const key of keys) {
        if (!key.startsWith("agents.cells.")) continue;
        const other = key.slice("agents.cells.".length);
        if (other === sid) continue;
        const cells = ((await $.store.get(key)) as Record<string, { updatedAt: number }> | undefined) ?? {};
        const updatedAts = Object.values(cells).map((c) => c.updatedAt);
        const stale = updatedAts.length === 0 || Math.max(...updatedAts) < now - STALE_SESSION_MS;
        if (stale) {
          await $.store.delete(key);
          await $.store.delete(`agents.expanded.${other}`);
          await $.store.delete(`error.agents.${other}`);
        }
      }

      // Ticket 21: a new session has no live task to show — cells left by
      // this same session's own previous run are stale, not resumable.
      await $.store.set(liveKey("agents.cells"), {});
    }

    // Ticket 16 (DESIGN §6 item 4 / SDD §2.5): ask the engine to open a Pane
    // for the band once the agents panel is live, so the same `Band` Client
    // can be dock-placed (≥ some width) instead of always sitting above the
    // prompt. The engine — not this plugin — decides which of the two
    // `ui.render` sites below actually draws (Pane docked vs. AbovePrompt).
    if (hasAgents) {
      // Ticket 27 / 29: only an explicit `bottom` skips the open — auto
      // (unset, or the literal "auto") still asks for the Pane even though
      // `paneSeen` is false right now; the AbovePrompt fallback below is
      // what covers a host that never actually renders it.
      const stored = (await $.store.get("edge.agents")) as "auto" | "right" | "bottom" | "both" | undefined;
      if (stored !== "bottom") {
        await $.ui.open({ id: "telltale", title: "telltale" });
      }
    }

    for (const p of active) {
      if (!p.poll) continue;
      // Named after the panel id so fakeEngine's `tick(id)` can find this
      // exact closure again later (SDD §4 test harness; no 8th `$` op needed).
      const runTick = Object.defineProperty(
        async (): Promise<void> => {
          try {
            // Model pairing (§2.6 step 3): an unmatched pending spawn isn't
            // dropped this tick — whatever `poll` leaves in `pendingThisTick`
            // (agents.ts's `applyModelPairing` splices it as it consumes
            // entries) goes back onto the shared queue below.
            const pendingThisTick = p.needsAgents ? takePending() : [];
            const io = p.needsAgents
              ? {
                  now: () => $.clock.now(),
                  agents: () => $.agent.list(),
                  cells: async () => ((await $.store.get(liveKey("agents.cells"))) as Cells | undefined) ?? {},
                  takePending: () => pendingThisTick,
                }
              : { now: () => $.clock.now() };
            const data = await p.poll!(io);
            if (p.needsAgents) pendingSpawns.unshift(...pendingThisTick);
            if (p.id === "agents") {
              // §2.1: the agents panel's poll result IS `agents.cells`, not
              // `data.agents` — no 64 KiB check. Ticket 26: a successful
              // tick clears `error.agents.<sid>` too (the catch below is
              // no longer the only place that key gets written), so one
              // failed tick doesn't leave the status row stuck on forever.
              await $.store.set(liveKey("agents.cells"), data);
              await $.store.set(liveKey("error.agents"), "");
            } else {
              const bytes = new TextEncoder().encode(JSON.stringify(data)).length;
              if (bytes > DATA_MAX_BYTES) {
                await $.store.set(`error.${p.id}`, "data too large");
              } else {
                await $.store.set(`data.${p.id}`, { at: await $.clock.now(), data });
                await $.store.set(`error.${p.id}`, "");
              }
            }
          } catch (err) {
            const errorKey = p.id === "agents" ? liveKey("error.agents") : `error.${p.id}`;
            await $.store.set(errorKey, String(err instanceof Error ? err.message : err));
          }
          $.ui.invalidate("ui.render");
        },
        "name",
        { value: p.id, configurable: true },
      );
      await runTick();
      $.clock.every(p.everyMs ?? 1000, runTick);
    }

    return next(e);
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (headless) return next(e);
    // Only these two surfaces have `Client`; mobile and vscode do not, so leave their drawing alone.
    if (e.surface !== "terminal" && e.surface !== "desktop") return next(e);
    if (e.props.hasSurvey) return next(e);

    // Ticket 27 (SDD §2.8 "換邊三態"): no `agents` panel means no Pane was
    // ever opened, so this site behaves as `bottom` always did — draws
    // everything. With `agents` live, only `bottom`/`both` win outright;
    // auto/unset/right (ticket 29 "換邊 auto 退路", ticket 30 "right 也走退路")
    // all draw everything here until the Pane's own `ui.render` has actually
    // reached this session (`paneSeen`), then yield — the real-machine
    // fallback for a host that opens the Pane but never renders it.
    const hasAgents = active.some((p) => p.id === "agents");
    const stored = hasAgents ? ((await $.store.get("edge.agents")) as "auto" | "right" | "bottom" | "both" | undefined) : "bottom";
    const edge = effectiveEdge(stored, paneSeen);
    if (edge === "right") return next(e);
    const hasOthers = active.some((p) => p.id !== "agents");
    if (edge === "both" && !hasOthers) return next(e);

    const viewportColumns = (e.viewport as { columns?: number } | undefined)?.columns;
    const only = edge === "both" ? "others" : undefined;
    const props = await buildBandProps(active, $, e.props.maxRows as number, viewportColumns, "inline", liveKey, only);

    const { Client } = $.ui.resolve(e);
    return <Client key="band" module="./band.tsx" props={props} />;
  });

  // Ticket 16: the docked-Pane path (SDD §2.5 / DESIGN §6 item 4). The
  // engine gives a Pane's body its own `bodyColumns`, not the terminal
  // width — read from `e.viewport.columns` the same way AbovePrompt does;
  // `claude-code.d.ts`'s `Pane` documents this as what a `ui.render` for
  // `{ component: "Pane" }` receives. No `maxRows` ceiling from the engine
  // here (a Pane isn't sharing rows with the transcript the way AbovePrompt
  // shares them with the prompt), so this uses the same `BAND_ROWS_MAX`
  // ceiling `command.run` already uses when it has no live viewport either.
  on("ui.render", { component: "Pane" }, async ($, e, next) => {
    if (headless) return next(e);
    // Only these two surfaces have `Client`; mobile and vscode do not, so leave their drawing alone.
    if (e.surface !== "terminal" && e.surface !== "desktop") return next(e);
    // Ticket 27: an explicit `bottom` is the one stored value with no Pane
    // to draw into (session.start never opened it), so this site yields.
    // Ticket 29 / 30: any other stored value (including auto/unset/right)
    // means the Pane really is rendering right now — mark `paneSeen` below
    // so the AbovePrompt fallback can yield to it from here on.
    const hasAgents = active.some((p) => p.id === "agents");
    const stored = hasAgents ? ((await $.store.get("edge.agents")) as "auto" | "right" | "bottom" | "both" | undefined) : "right";
    if (stored === "bottom") return next(e);

    if (!paneSeen) {
      paneSeen = true;
      // First sighting only (SDD §2.8): AbovePrompt was drawing the whole
      // band under the "Pane hasn't shown up yet" fallback — tell it to
      // redraw now that it can yield to this Pane.
      $.ui.invalidate("ui.render");
    }
    const edge = effectiveEdge(stored, paneSeen);

    const viewportColumns = (e.viewport as { columns?: number } | undefined)?.columns;
    // Ticket 24: `Pane.placement` (claude-code.d.ts, 2.1.274) — `"dock"` on
    // a wide-enough terminal, `"inline"` when the engine floats it above
    // the prompt instead; drives the placement-derived style default.
    const placement = ((e.props as { placement?: "dock" | "inline" } | undefined)?.placement ?? "dock") as "dock" | "inline";
    const only = edge === "both" ? "agents" : undefined;
    // Ticket 32 (SDD §2.8 "Pane 用滿"): the Pane's own row budget, not
    // `BAND_ROWS_MAX` — the engine tells this site exactly how many rows
    // its body has (`scroll.bodyRows`); missing it (an old harness) falls
    // back to the old ceiling. Used as both `maxRows` and `cap` so a Pane
    // taller than `BAND_ROWS_MAX` actually fills, and `full` panels want
    // the rest of it.
    const bodyRows = ((e.props as { scroll?: { bodyRows?: number } } | undefined)?.scroll?.bodyRows) ?? BAND_ROWS_MAX;
    const props = await buildBandProps(active, $, bodyRows, viewportColumns, placement, liveKey, only, bodyRows);

    const { Client } = $.ui.resolve(e);
    return <Client key="band" module="./band.tsx" props={props} />;
  });

  on("ui.message", async ($, e, next) => {
    if (headless) return next(e);
    const data = (e as { data?: unknown }).data;
    const idx = byId();
    if (isToggle(data) && idx.has(data.id)) {
      const current = ((await $.store.get("panels")) as Record<string, boolean> | undefined) ?? {};
      current[data.id] = !(current[data.id] ?? idx.get(data.id)!.defaultOn);
      await $.store.set("panels", current);
      $.ui.invalidate("ui.render");
    } else if (isStageMessage(data) && idx.has(data.id)) {
      const p = idx.get(data.id)!;
      // A panel without `stages` isn't reachable via titleClickKind's "stage"
      // branch in the real client, but ignore it defensively here too.
      if (stagesOf(p)) {
        const key = `size.${data.id}`;
        const current = ((await $.store.get(key)) as Stage | undefined) ?? p.defaultStage ?? "compact";
        // Named `toStage`, not `next`: that identifier is reserved by the
        // hook's own continuation parameter (`claude plugin validate --strict`
        // rejects shadowing it).
        const toStage = nextStage(current);
        await $.store.set(`size.${data.id}`, toStage);
        $.ui.invalidate("ui.render");
      }
    } else if (isStyleMessage(data)) {
      // Ticket 24: the `[1 2 3]` button group — writes the same key
      // `/telltale agents style` writes, no cycle (always the clicked value).
      await $.store.set("style.agents", data.value);
      $.ui.invalidate("ui.render");
    } else if (isSizeMessage(data) && idx.has(data.id)) {
      // Ticket 24: the `[S C F]` button group — sets the stage directly
      // (unlike `stage`'s cycle above); ignored on a panel without stages.
      const p = idx.get(data.id)!;
      if (stagesOf(p)) {
        await $.store.set(`size.${data.id}`, data.value);
        $.ui.invalidate("ui.render");
      }
    } else if (isEdgeMessage(data) && data.id === "agents") {
      // Ticket 27: the `[R B RB]` button group — same key and same
      // open/close side effect as `/telltale agents edge <v>`.
      await $.store.set("edge.agents", data.value);
      await applyEdge($, data.value);
      $.ui.invalidate("ui.render");
    } else if (isClearMessage(data) && data.id === "agents") {
      // Ticket 24: the `[x]` button — same filter as `/telltale agents clear`.
      const cells = ((await $.store.get(liveKey("agents.cells"))) as Cells | undefined) ?? {};
      await $.store.set(liveKey("agents.cells"), clearDismissable(cells));
      $.ui.invalidate("ui.render");
    } else if (isRowMessage(data) && data.id === "agents") {
      // Ticket 17 (SDD §2.6 "onRow"): a cell click, dispatched to the
      // agents panel's own pure `onRow` — this hook only reads/writes the
      // store keys it touches.
      const cells = ((await $.store.get(liveKey("agents.cells"))) as Cells | undefined) ?? {};
      const now = await $.clock.now();
      const { cells: updated, expanded } = onRow(data.hit, cells, now);
      await $.store.set(liveKey("agents.cells"), updated);
      await $.store.set(liveKey("agents.expanded"), expanded);
      $.ui.invalidate("ui.render");
    }
    return next(e);
  });

  on("command.run", { command: "telltale" }, async ($, e) => {
    if (headless) return { text: "telltale: idle (headless session)" };
    const panelsState = ((await $.store.get("panels")) as Record<string, boolean> | undefined) ?? {};
    const wants = active
      .filter((p) => panelsState[p.id] ?? p.defaultOn)
      .map((p) => ({ id: p.id, minRows: p.minRows, wantRows: p.wantRows }));
    // No live viewport reaches a command.run hook, so the band line reports
    // against the framework's own ceiling (BAND_ROWS_MAX) rather than a
    // terminal size it doesn't have. Ticket 23: same error flag as
    // `buildBandProps` so this reports the same row budget the real render
    // would use.
    const errorStatus = await anyPanelErroring(active, $, liveKey);
    const { slots, dropped, total } = layout(wants, BAND_ROWS_MAX, { status: errorStatus });
    const sizes: Record<string, Stage> = Object.fromEntries(
      await Promise.all(
        active
          .filter((p) => stagesOf(p))
          .map(async (p) => [p.id, ((await $.store.get(`size.${p.id}`)) as Stage | undefined) ?? p.defaultStage ?? "compact"] as const),
      ),
    );
    // Ticket 17: `agents *` sub-commands need the panel's own current
    // style/edge/size/cells — only fetched when the panel is actually
    // registered (SDD §1.6 v0.2 table).
    const agentsPanel = active.find((p) => p.id === "agents");
    const agentsView: AgentsView | undefined = agentsPanel
      ? {
          // Ticket 24: `command.run` has no live viewport/placement to
          // resolve "auto" against, so it just reports the stored value
          // (or "auto" itself when nothing's stored) — matching what
          // `/telltale agents style` with no args should say (SDD §2.8).
          style: ((await $.store.get("style.agents")) as AgentsView["style"] | undefined) ?? "auto",
          // Ticket 29: nothing stored reports as "auto", not "right" —
          // `command.run` has no live `paneSeen` of its own to resolve it
          // against (that's what the two `ui.render` sites and their
          // `buttons.edge` are for).
          edge: ((await $.store.get("edge.agents")) as AgentsView["edge"] | undefined) ?? "auto",
          size: ((await $.store.get("size.agents")) as AgentsView["size"] | undefined) ?? agentsPanel.defaultStage ?? "compact",
          cells: ((await $.store.get(liveKey("agents.cells"))) as Cells | undefined) ?? {},
        }
      : undefined;

    const state: TelltaleState = {
      order: active.map((p) => ({ id: p.id, label: p.label, stages: Boolean(stagesOf(p)), defaultStage: p.defaultStage })),
      panels: panelsState,
      sizes,
      layout: { slots, dropped, total },
      available: BAND_ROWS_MAX,
      agentsView,
    };

    const result = runTelltale((e as { args?: string }).args ?? "", state);
    // A single invalidate for however many of panels/sizes/writes actually
    // changed (ticket 17: don't invalidate twice just because two of them did).
    let changed = false;
    if (result.panels !== state.panels) {
      await $.store.set("panels", result.panels);
      changed = true;
    }
    if (result.sizes !== state.sizes) {
      for (const [id, stage] of Object.entries(result.sizes)) {
        if (state.sizes[id] !== stage) {
          await $.store.set(`size.${id}`, stage);
        }
      }
      changed = true;
    }
    if (result.writes) {
      // command.ts is pure and knows nothing of sessions, so `agents clear`'s
      // write-back names the bare `agents.cells` key (agents-command.test.ts:
      // "writes agents.cells") — this is the one place that translates it to
      // this session's own key before it actually reaches the store.
      for (const [key, value] of Object.entries(result.writes)) {
        await $.store.set(key === "agents.cells" ? liveKey("agents.cells") : key, value);
        // Ticket 27: `agents edge <v>` also has to flip the Pane open/closed.
        if (key === "edge.agents") await applyEdge($, value as "auto" | "right" | "bottom" | "both");
      }
      changed = true;
    }
    if (changed) $.ui.invalidate("ui.render");
    return { text: result.text };
  });

  // Ticket 12: observation-only hooks writing `agents.cells` (SDD §2.6/§2.6a).
  // None of these change what the model or the user sees (I13) — each reads
  // the store, applies a pure `observe.ts` function, writes it back, and
  // (except Spinner, which never invalidates) invalidates the render.

  on("turn.start", async ($, e, next) => {
    if (headless) return next(e);
    const input = e as { turnId: string; text: string };
    const cells = ((await $.store.get(liveKey("agents.cells"))) as Cells | undefined) ?? {};
    await $.store.set(liveKey("agents.cells"), applyTurnStart(cells, input, await $.clock.now()));
    $.ui.invalidate("ui.render");
    return next(e);
  });

  // turn.step is the one streaming event (claude-code.d.ts `StreamingEventName`):
  // `validate --strict` refuses a plain async function here — "turn.step
  // streams, so it takes async function* ($, e, next)". `yield* next(e)`
  // both passes every chunk through unread and evaluates to the whole
  // response once the stream ends, so it plays the same role the ticket's
  // "await next(e) first, use the result" plan does for a non-streaming hook.
  on("turn.step", async function* ($, e, next) {
    if (headless) return yield* next(e);
    // Type pitfall (see 12-觀察hooks.md): `toolUses` lives on next(e)'s
    // RESULT, not on the input `e` — so next(e) is drained first.
    const result = yield* next(e);
    const input = e as { turnId: string; agentId?: string };
    const stepResult = result as { toolUses: readonly { name: string; input: unknown }[] };
    const cells = ((await $.store.get(liveKey("agents.cells"))) as Cells | undefined) ?? {};
    const { cells: updated, pending } = applyTurnStep(
      cells,
      { turnId: input.turnId, agentId: input.agentId, toolUses: stepResult.toolUses },
      await $.clock.now(),
    );
    await $.store.set(liveKey("agents.cells"), updated);
    pendingSpawns.push(...pending);
    $.ui.invalidate("ui.render");
    return result;
  });

  on("turn.complete", async ($, e, next) => {
    if (headless) return next(e);
    const input = e as { turnId: string; agentId?: string };
    const cells = ((await $.store.get(liveKey("agents.cells"))) as Cells | undefined) ?? {};
    await $.store.set(liveKey("agents.cells"), applyTurnComplete(cells, input, await $.clock.now()));
    $.ui.invalidate("ui.render");
    return next(e);
  });

  on("ui.render", { component: "Spinner" }, async ($, e, next) => {
    if (headless) return next(e);
    const input = e as { requestId: string; props: { mode: string } };
    const cells = ((await $.store.get(liveKey("agents.cells"))) as Cells | undefined) ?? {};
    const updated = applySpinner(
      cells,
      { requestId: input.requestId, mode: input.props.mode },
      await $.clock.now(),
    );
    await $.store.set(liveKey("agents.cells"), updated);
    // Spinner is the one hook here that never invalidates (DESIGN's breathe/
    // marquee redraw on their own clocks; a spinner tick alone isn't news).
    return next(e);
  });

  // Type pitfall 2 (see 12-觀察hooks.md): the matcher's `origin` is an
  // object `{ kind }`, not a bare string.
  on("session.receive", { origin: { kind: "task-notification" } }, async ($, e, next) => {
    if (headless) return next(e);
    const input = e as { text: string };
    const cells = ((await $.store.get(liveKey("agents.cells"))) as Cells | undefined) ?? {};
    await $.store.set(liveKey("agents.cells"), applyTaskNotification(cells, input.text, await $.clock.now()));
    $.ui.invalidate("ui.render");
    // What this (or a downstream) hook returns and what next(e) resolves to
    // is the delivery's `{ text }`; pass a rewrite down, keep an unchanged one.
    const passed = (await next(e)) as { text?: string };
    return { text: passed.text ?? input.text };
  });
};

export const makeRegister = (panels: readonly Panel[]): Register => (on, options) =>
  registerHooks(panels, on, options);

export const register: Register = (on, options) => registerHooks(PANELS, on, options);
