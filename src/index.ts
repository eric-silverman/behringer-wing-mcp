#!/usr/bin/env node
/**
 * behringer-wing-mcp - MCP server for the Behringer WING digital console.
 *
 * Env vars:
 *   WING_HOST        (required) console IP or hostname, e.g. 192.168.7.7
 *   WING_PORT        (optional) OSC UDP port, default 2223
 *   WING_TIMEOUT_MS  (optional) request timeout, default 1500
 *   WING_READ_ONLY   (optional) true/1/yes/on disables write tools
 *
 * Design choice: on-demand get/set only, no OSC subscription. The WING allows
 * a single subscription client at a time; holding it would interfere with
 * Companion, tally apps, and other integrations sharing the console.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { OscClient } from "./osc.js";
import { Wing, argSummary, WRITE_DID_NOT_STICK_HINT } from "./wing.js";
import type { BusSendSourceKind, EqBand, StripKind } from "./wing.js";
import { describeDefinition, loadSchema } from "./schema.js";
import { PlanStore, applyEntries, buildEntries, findDrift, formatPlan, parseSetupLines, undoLines } from "./plan.js";
import {
  SCOPES,
  type Scope,
  type Snapshot,
  capture,
  diffValues,
  formatDiff,
  listSnapshots,
  loadSnapshot,
  namesFrom,
  safeName,
  saveSnapshot,
  scopeNodes,
  snapshotDir,
} from "./snapshot.js";
import { type TraceKind, traceStrip } from "./trace.js";
import { GLOSSARY, riderPrompt } from "./guide.js";

const VERSION = "0.2.0";

const host = process.env.WING_HOST;
if (!host) {
  console.error("WING_HOST env var is required (the console's IP address or hostname)");
  process.exit(1);
}

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    console.error(`${name} must be an integer between ${min} and ${max}; got ${raw}`);
    process.exit(1);
  }

  return value;
}

function readBoolEnv(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

const osc = new OscClient({
  host,
  port: readIntEnv("WING_PORT", 2223, 1, 65535),
  timeoutMs: readIntEnv("WING_TIMEOUT_MS", 1500, 100, 60000),
});
const wing = new Wing(osc);
const readOnly = readBoolEnv("WING_READ_ONLY");

const server = new McpServer({ name: "behringer-wing-mcp", version: VERSION });

const stripKind = z
  .enum(["ch", "aux", "bus", "main", "mtx", "dca"])
  .describe("Strip type: ch (input 1-40), aux (1-8), bus (1-16), main (1-4), mtx (matrix 1-8), dca (1-16)");
const busSendSourceKind = z.enum(["ch", "aux", "bus"]).describe("Source strip type for a bus send: ch, aux, or bus.");

function requestedKinds(kinds?: StripKind[]): StripKind[] | undefined {
  return kinds && kinds.length > 0 ? kinds : undefined;
}

function errText(err: unknown) {
  return { content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }], isError: true };
}

async function assertWritable() {
  if (readOnly) {
    throw new Error(
      "This MCP server is in read-only mode (WING_READ_ONLY). Mute, fader, and other changes are blocked until that setting is turned off."
    );
  }
  await wing.assertOscWritable();
}

const WRITE_AFTER_FIND =
  "REQUIRED before every write when the operator names a strip: call find_strip_by_name first and use the returned kind/index. " +
  "Never reuse channel numbers from earlier in the chat. The name on the mixer surface (/$name) can differ from the stored /name " +
  "(example: surface VIOLAO may be stored as SPDS L). If several matches share the top score, ask which strip before writing.";

server.tool(
  "set_fader",
  `Set a channel/bus/DCA fader level in dB. Use -144 for silence (-oo). Range -144 to +10. ${WRITE_AFTER_FIND}`,
  { kind: stripKind, index: z.number().int().min(1), db: z.number().min(-144).max(10) },
  async ({ kind, index, db }) => {
    try {
      await assertWritable();
      const v = await wing.setFader(kind as StripKind, index, db);
      return { content: [{ type: "text", text: `${kind}/${index} fader is now ${v}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "adjust_fader",
  `Raise or lower a fader by a relative amount in dB (example: -3 lowers by 3 dB). ${WRITE_AFTER_FIND}`,
  { kind: stripKind, index: z.number().int().min(1), delta_db: z.number() },
  async ({ kind, index, delta_db }) => {
    try {
      await assertWritable();
      const result = await wing.adjustFader(kind as StripKind, index, delta_db);
      return {
        content: [
          {
            type: "text",
            text: `${kind}/${index} fader ${Number(result.previous.toFixed(1))} dB -> ${result.confirmed}`,
          },
        ],
      };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "set_mute",
  `Mute or unmute a channel, bus, main, matrix, or DCA. ${WRITE_AFTER_FIND}`,
  { kind: stripKind, index: z.number().int().min(1), muted: z.boolean() },
  async ({ kind, index, muted }) => {
    try {
      await assertWritable();
      const v = await wing.setMute(kind as StripKind, index, muted);
      return { content: [{ type: "text", text: `${kind}/${index} is now ${v}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "set_pan",
  `Set pan position of a strip. -100 = full left, 0 = center, +100 = full right. ${WRITE_AFTER_FIND}`,
  { kind: stripKind, index: z.number().int().min(1), pan: z.number().min(-100).max(100) },
  async ({ kind, index, pan }) => {
    try {
      await assertWritable();
      const v = await wing.setPan(kind as StripKind, index, pan);
      return { content: [{ type: "text", text: `${kind}/${index} pan -> ${v}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "set_name",
  `Set the stored scribble-strip /name (not the surface /$name). ${WRITE_AFTER_FIND}`,
  { kind: stripKind, index: z.number().int().min(1), name: z.string().max(16) },
  async ({ kind, index, name }) => {
    try {
      await assertWritable();
      const v = await wing.setName(kind as StripKind, index, name);
      return { content: [{ type: "text", text: `${kind}/${index} name -> ${v}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "get_strip_status",
  "Read the surface name, stored name, fader, mute, and pan for one strip.",
  { kind: stripKind, index: z.number().int().min(1) },
  async ({ kind, index }) => {
    try {
      const status = await wing.stripStatus(kind as StripKind, index);
      return { content: [{ type: "text", text: `${kind}/${index}: ${JSON.stringify(status)}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "find_strip_by_name",
  "Find strips by the name shown on the mixer surface, and by the stored name if different. " +
    "Always use this immediately before mute/fader/pan/name writes when the operator says a name " +
    "(VS, Caixa, SPDS, Violao, Guitar, etc.). Do not trust channel numbers remembered from earlier turns. " +
    "Returns name (surface), optional storedName, kind, index, and score. " +
    "If ambiguous is true or several matches share the top score, ask the operator which strip before writing.",
  {
    query: z.string().min(1),
    kinds: z.array(stripKind).optional().describe("Optional strip kinds to search. Defaults to all kinds."),
    max_results: z.number().int().min(1).max(25).optional(),
  },
  async ({ query, kinds, max_results }) => {
    try {
      const matches = await wing.findStripsByName(query, requestedKinds(kinds as StripKind[] | undefined), max_results ?? 10);
      const topScore = matches[0]?.score;
      const ambiguous = topScore !== undefined && matches.filter((match) => match.score === topScore).length > 1;
      return { content: [{ type: "text", text: JSON.stringify({ query, ambiguous, matches }) }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "list_strips",
  "List strip IDs with the names shown on the mixer surface (and storedName when it differs). " +
    "Use for overview only. For a named change, still call find_strip_by_name right before writing. " +
    "Set include_status to also read fader, mute, and pan.",
  {
    kinds: z.array(stripKind).optional().describe("Optional strip kinds to list. Defaults to all kinds."),
    include_status: z.boolean().optional(),
  },
  async ({ kinds, include_status }) => {
    try {
      const strips = await wing.listStrips(requestedKinds(kinds as StripKind[] | undefined), include_status ?? false);
      return { content: [{ type: "text", text: JSON.stringify(strips) }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "set_bus_send",
  "Set the send level from a channel, aux, or bus source to a bus destination in dB. Optionally enable or disable the send.",
  {
    source_kind: busSendSourceKind,
    source_index: z.number().int().min(1),
    bus: z.number().int().min(1).max(16),
    db: z.number().min(-144).max(10),
    enabled: z.boolean().optional(),
  },
  async ({ source_kind, source_index, bus, db, enabled }) => {
    try {
      await assertWritable();
      const result = await wing.setBusSend(source_kind as BusSendSourceKind, source_index, bus, db, enabled);
      const enabledText = result.enabled === undefined ? "" : `, enabled -> ${result.enabled}`;
      return { content: [{ type: "text", text: `${source_kind}/${source_index} send to bus/${bus} level -> ${result.level} dB${enabledText}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

const eqBand = z.enum(["low", "1", "2", "3", "4", "high"]);

server.tool(
  "get_eq_status",
  "Read EQ on/off, model, mix, and STD band gain/freq/Q. Non-STD models return mdl only and point at osc_get.",
  { kind: stripKind, index: z.number().int().min(1) },
  async ({ kind, index }) => {
    try {
      const status = await wing.getEqStatus(kind as StripKind, index);
      return { content: [{ type: "text", text: `${kind}/${index} eq: ${JSON.stringify(status)}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "get_gate_status",
  "Read gate on/off and GATE-model threshold/envelope. Channels only. Non-GATE models return mdl and point at osc_get.",
  { kind: stripKind, index: z.number().int().min(1) },
  async ({ kind, index }) => {
    try {
      const status = await wing.getGateStatus(kind as StripKind, index);
      return { content: [{ type: "text", text: `${kind}/${index} gate: ${JSON.stringify(status)}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "get_dyn_status",
  "Read compressor on/off and COMP/EXP threshold/ratio/gain/mix/auto when available.",
  { kind: stripKind, index: z.number().int().min(1) },
  async ({ kind, index }) => {
    try {
      const status = await wing.getDynStatus(kind as StripKind, index);
      return { content: [{ type: "text", text: `${kind}/${index} dyn: ${JSON.stringify(status)}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "get_flt_status",
  "Read channel filter HPF/LPF switches and frequencies, plus TILT level when mdl is TILT. Channels only.",
  { kind: stripKind, index: z.number().int().min(1) },
  async ({ kind, index }) => {
    try {
      const status = await wing.getFltStatus(kind as StripKind, index);
      return { content: [{ type: "text", text: `${kind}/${index} flt: ${JSON.stringify(status)}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "set_eq",
  `Set EQ on/off, mix, or one STD band (gain/freq/Q). Band writes require mdl STD. ${WRITE_AFTER_FIND}`,
  {
    kind: stripKind,
    index: z.number().int().min(1),
    on: z.boolean().optional(),
    mix: z.number().optional(),
    band: eqBand.optional(),
    gain_db: z.number().optional(),
    freq_hz: z.number().optional(),
    q: z.number().optional(),
  },
  async ({ kind, index, on, mix, band, gain_db, freq_hz, q }) => {
    try {
      await assertWritable();
      const result = await wing.setEq(kind as StripKind, index, {
        on,
        mix,
        band: band as EqBand | undefined,
        gain_db,
        freq_hz,
        q,
      });
      return { content: [{ type: "text", text: `${kind}/${index} eq -> ${JSON.stringify(result)}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "set_gate",
  `Set gate on/off or GATE-model thr/range/att/hld/rel. Channels only. ${WRITE_AFTER_FIND}`,
  {
    kind: stripKind,
    index: z.number().int().min(1),
    on: z.boolean().optional(),
    thr_db: z.number().optional(),
    range_db: z.number().optional(),
    att_ms: z.number().optional(),
    hld_ms: z.number().optional(),
    rel_ms: z.number().optional(),
  },
  async ({ kind, index, on, thr_db, range_db, att_ms, hld_ms, rel_ms }) => {
    try {
      await assertWritable();
      const result = await wing.setGate(kind as StripKind, index, { on, thr_db, range_db, att_ms, hld_ms, rel_ms });
      return { content: [{ type: "text", text: `${kind}/${index} gate -> ${JSON.stringify(result)}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "set_dyn",
  `Set compressor on/off or COMP/EXP thr/ratio/gain/mix/auto. ${WRITE_AFTER_FIND}`,
  {
    kind: stripKind,
    index: z.number().int().min(1),
    on: z.boolean().optional(),
    thr_db: z.number().optional(),
    ratio: z.string().optional(),
    gain_db: z.number().optional(),
    mix: z.number().optional(),
    auto: z.boolean().optional(),
  },
  async ({ kind, index, on, thr_db, ratio, gain_db, mix, auto }) => {
    try {
      await assertWritable();
      const result = await wing.setDyn(kind as StripKind, index, { on, thr_db, ratio, gain_db, mix, auto });
      return { content: [{ type: "text", text: `${kind}/${index} dyn -> ${JSON.stringify(result)}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "set_flt",
  `Set channel HPF/LPF and TILT. tilt_db requires mdl TILT. Channels only. ${WRITE_AFTER_FIND}`,
  {
    kind: stripKind,
    index: z.number().int().min(1),
    lc: z.boolean().optional(),
    lcf_hz: z.number().optional(),
    hc: z.boolean().optional(),
    hcf_hz: z.number().optional(),
    tilt_db: z.number().optional(),
  },
  async ({ kind, index, lc, lcf_hz, hc, hcf_hz, tilt_db }) => {
    try {
      await assertWritable();
      const result = await wing.setFlt(kind as StripKind, index, { lc, lcf_hz, hc, hcf_hz, tilt_db });
      return { content: [{ type: "text", text: `${kind}/${index} flt -> ${JSON.stringify(result)}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "osc_get",
  "Read any raw OSC address from the WING (for example, /ch/3/eq/on). Use this for parameters not covered by typed tools.",
  { address: z.string().startsWith("/") },
  async ({ address }) => {
    try {
      const msg = await osc.get(address);
      return { content: [{ type: "text", text: `${address} = ${argSummary(msg)}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "osc_set",
  "Write any raw OSC address on the WING. Value is sent as float/int/string based on its form; use force_type to override. CAUTION: this can change anything on a live console.",
  {
    address: z.string().startsWith("/"),
    value: z.union([z.number(), z.string()]),
    force_type: z.enum(["i", "f", "s"]).optional(),
  },
  async ({ address, value, force_type }) => {
    try {
      await assertWritable();
      const msg = await osc.setAndConfirm(address, value, force_type);
      return { content: [{ type: "text", text: `${address} -> ${argSummary(msg)}` }] };
    } catch (err) {
      return errText(err);
    }
  }
);

// ---------------------------------------------------------------------------
// Setup workflow: schema browsing, preview/apply with read-back, snapshots,
// signal trace. Writes go through a stored plan so the operator can review.
// ---------------------------------------------------------------------------

const schema = loadSchema();
const plans = new PlanStore();

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}

server.tool(
  "parameters_list",
  "Browse the WING parameter tree. Give a node path (for example /ch/1, /ch/1/eq, /io/in/A/1, /bus/3/send) to see its " +
    "children with type, range or choices. Use this to find the exact path before writing setup lines. Pass / for the top level.",
  {
    path: z.string().startsWith("/"),
    depth: z.number().int().min(1).max(3).optional().describe("How many levels to expand (default 1)."),
  },
  async ({ path, depth }) => {
    try {
      const root = path.length > 1 ? path.replace(/\/$/, "") : "/";
      const def = schema.lookup(root);
      if (root !== "/" && !def) throw new Error(`${root} is not in the WING parameter list`);
      if (def && def.type !== "node") return text(`${root}: ${describeDefinition(def)}`);
      const lines: string[] = [];
      const walk = (node: string, level: number) => {
        for (const name of schema.children(node)) {
          const child = node === "/" ? `/${name}` : `${node}/${name}`;
          const d = schema.lookup(child)!;
          lines.push(`${"  ".repeat(level)}${name}: ${describeDefinition(d)}`);
          if (d.type === "node" && level + 1 < (depth ?? 1)) walk(child, level + 1);
        }
      };
      walk(root, 0);
      const limit = 400;
      const out = lines.length > limit ? [...lines.slice(0, limit), `... ${lines.length - limit} more; use a deeper path`] : lines;
      return text(`${root}\n${out.join("\n")}`);
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "setup_preview",
  "Plan a batch of desk changes without writing anything. One change per line: `<path> = <value>` (for example " +
    '`/ch/1/name = "Kick In"`, `/ch/1/in/conn/grp = A`, `/ch/{1..8}/send/3/mode = PRE`, `/ch/2/fdr = -oo`). ' +
    "Every path and value is checked against the WING parameter list and the current value is read from the desk. " +
    "Returns a plan id and each change as current -> target. Show the plan to the operator and call setup_apply only after they agree. " +
    "Read the wing://glossary resource for syntax and common paths.",
  {
    lines: z.string().min(1).describe("Setup lines, newline-separated."),
    title: z.string().max(80).optional(),
    allow_unknown: z
      .boolean()
      .optional()
      .describe("Allow paths that are not in the parameter list (leaves of non-default plugin models). They are sent as text."),
  },
  async ({ lines, title, allow_unknown }) => {
    try {
      const parsed = parseSetupLines(lines);
      if (parsed.length === 0) throw new Error("no setup lines found");
      if (parsed.length > 1000) throw new Error(`${parsed.length} changes in one plan; split it into smaller plans (max 1000)`);
      const { entries, errors } = await buildEntries(osc, schema, parsed, { allowUnknown: allow_unknown });
      if (errors.length > 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No plan created: ${errors.length} line(s) have problems.\n` + errors.map((e) => `line ${e.line} ${e.path}: ${e.error}`).join("\n"),
            },
          ],
          isError: true,
        };
      }
      const plan = plans.add(entries, { title });
      return text(`${formatPlan(plan)}\n\nNothing was written. Call setup_apply with plan_id="${plan.id}" after the operator agrees.`);
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "setup_apply",
  "Apply a plan from setup_preview (or desk_restore_preview). Only call this after the operator has seen the preview and agreed. " +
    "First re-reads every path: if anything changed on the desk since the preview, it stops and lists the drift unless force is true. " +
    "Then writes each change in order, reads it back, and reports ok / mismatch / error per path. Returns an undo plan id.",
  {
    plan_id: z.string(),
    force: z.boolean().optional().describe("Apply even if the desk changed since the preview."),
  },
  async ({ plan_id, force }) => {
    try {
      await assertWritable();
      const plan = plans.get(plan_id);
      if (plan.applied) throw new Error(`${plan_id} was already applied. Preview again to make a fresh plan.`);
      const drift = await findDrift(osc, plan);
      if (drift.length > 0 && !force) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Not applied: ${drift.length} value(s) changed on the desk since the preview.\n` +
                drift.map((d) => `${d.path}: previewed ${d.previewed}, now ${d.now}`).join("\n") +
                "\nPreview again, or apply with force=true if the operator agrees.",
            },
          ],
          isError: true,
        };
      }
      const results = await applyEntries(osc, plan.entries);
      plan.applied = true;
      const counts = { ok: 0, unchanged: 0, mismatch: 0, error: 0 };
      for (const r of results) counts[r.status]++;
      const undo = undoLines(plan, results);
      let undoNote = "";
      if (undo.length > 0) {
        const built = await buildEntries(osc, schema, undo, { allowUnknown: true });
        const undoPlan = plans.add(built.entries, { title: `undo ${plan.id}`, undoes: plan.id });
        undoNote = `\nUndo plan: ${undoPlan.id} (${undoPlan.entries.filter((e) => e.changed).length} change(s)). Apply it with setup_apply to put the previous values back.`;
      }
      const problems = results.filter((r) => r.status === "mismatch" || r.status === "error");
      const body = problems.map((r) =>
        r.status === "error" ? `ERROR ${r.path} -> ${r.target}: ${r.error}` : `MISMATCH ${r.path}: wanted ${r.target}, desk reads ${r.readBack}`
      );
      return {
        content: [
          {
            type: "text" as const,
            text:
              `${plan.id} applied: ${counts.ok} ok, ${counts.unchanged} already at target, ${counts.mismatch} mismatch, ${counts.error} error.` +
              (body.length ? `\n${body.join("\n")}` : "") +
              (counts.mismatch > 0 ? `\n${WRITE_DID_NOT_STICK_HINT}` : "") +
              undoNote,
          },
        ],
        isError: problems.length > 0,
      };
    } catch (err) {
      return errText(err);
    }
  }
);

const scopeEnum = z.enum(SCOPES);
const nodeList = z
  .array(z.string().startsWith("/"))
  .optional()
  .describe("Specific node paths instead of scopes, for example [\"/ch/1\", \"/bus/3\", \"/io/in/A\"].");

function resolveNodes(scopes?: Scope[], nodes?: string[]): string[] {
  if (nodes && nodes.length > 0) return nodes.map((n) => n.replace(/\/$/, ""));
  return (scopes && scopes.length > 0 ? scopes : (["strips", "io"] as Scope[])).flatMap(scopeNodes);
}

server.tool(
  "desk_snapshot",
  "Capture the desk's current settings (strips and I/O by default) and save them as a named snapshot file on this computer. " +
    "Take one before any setup work and after it. Snapshots are not console scenes.",
  {
    name: z.string().min(1).max(80),
    scopes: z.array(scopeEnum).optional().describe("strips (ch/aux/bus/main/mtx/dca), io (input sockets and output patching), fx. Default strips + io."),
    nodes: nodeList,
    overwrite: z.boolean().optional(),
  },
  async ({ name, scopes, nodes, overwrite }) => {
    try {
      if (!overwrite && listSnapshots().some((s) => safeName(s.name) === safeName(name))) {
        throw new Error(`A snapshot named "${name}" exists. Pick another name or set overwrite=true.`);
      }
      const targetNodes = resolveNodes(scopes as Scope[] | undefined, nodes);
      const report = await capture(osc, schema, targetNodes);
      const snap: Snapshot = {
        name,
        takenAt: new Date().toISOString(),
        host,
        nodes: targetNodes.filter((n) => !report.failedNodes.includes(n)),
        values: Object.fromEntries(report.values),
      };
      const file = saveSnapshot(snap);
      const notes = [
        report.fallbackNodes.length ? `Read leaf by leaf (no node data): ${report.fallbackNodes.join(", ")}` : "",
        report.failedNodes.length ? `Did not answer, skipped: ${report.failedNodes.join(", ")}` : "",
      ].filter(Boolean);
      return text(`Saved snapshot "${name}": ${report.values.size} values from ${snap.nodes.length} nodes -> ${file}${notes.length ? `\n${notes.join("\n")}` : ""}`);
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool("desk_snapshot_list", "List saved snapshots, newest first.", {}, async () => {
  try {
    const list = listSnapshots();
    if (list.length === 0) return text(`No snapshots yet in ${snapshotDir()}.`);
    return text(list.map((s) => `${s.name}  ${s.takenAt}  ${s.values} values / ${s.nodes} nodes`).join("\n"));
  } catch (err) {
    return errText(err);
  }
});

server.tool(
  "desk_compare",
  "Compare two saved snapshots, or a snapshot against the live desk (leave b out). Lists every value that differs, grouped by strip.",
  {
    a: z.string().describe("Snapshot name."),
    b: z.string().optional().describe("Second snapshot name. Omit to compare against the live desk."),
    nodes: nodeList,
  },
  async ({ a, b, nodes }) => {
    try {
      const snapA = loadSnapshot(a);
      const scope = nodes && nodes.length ? nodes.map((n) => n.replace(/\/$/, "")) : snapA.nodes;
      const inScope = (path: string) => scope.some((n) => path === n || path.startsWith(`${n}/`));
      const valuesA = Object.fromEntries(Object.entries(snapA.values).filter(([p]) => inScope(p)));
      let valuesB: Record<string, string>;
      let labelB: string;
      if (b) {
        valuesB = Object.fromEntries(Object.entries(loadSnapshot(b).values).filter(([p]) => inScope(p)));
        labelB = `"${b}"`;
      } else {
        valuesB = Object.fromEntries((await capture(osc, schema, scope)).values);
        labelB = "the live desk";
      }
      const diffs = diffValues(valuesA, valuesB);
      return text(formatDiff(diffs, { a: `"${a}"`, b: labelB }, namesFrom(valuesB, valuesA)));
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "desk_restore_preview",
  "Build a plan that puts the live desk back to a saved snapshot (only values that differ). Nothing is written; " +
    "show the plan to the operator and use setup_apply to run it.",
  { name: z.string(), nodes: nodeList },
  async ({ name, nodes }) => {
    try {
      const snap = loadSnapshot(name);
      const scope = nodes && nodes.length ? nodes.map((n) => n.replace(/\/$/, "")) : snap.nodes;
      const inScope = (path: string) => scope.some((n) => path === n || path.startsWith(`${n}/`));
      const live = (await capture(osc, schema, scope)).values;
      const lines = diffValues(
        Object.fromEntries(Object.entries(snap.values).filter(([p]) => inScope(p))),
        live
      )
        .filter((d) => d.a !== undefined && d.b !== undefined)
        .map((d, i) => ({ line: i + 1, path: d.path, value: schema.lookup(d.path)?.type === "string" ? JSON.stringify(d.a) : d.a! }));
      if (lines.length === 0) return text(`The desk already matches "${name}" for these nodes.`);
      const { entries, errors } = await buildEntries(osc, schema, lines, { allowUnknown: true });
      const plan = plans.add(entries, { title: `restore ${name}` });
      const errNote = errors.length ? `\n${errors.length} value(s) left out:\n${errors.map((e) => `${e.path}: ${e.error}`).join("\n")}` : "";
      return text(`${formatPlan(plan)}${errNote}\n\nNothing was written. Call setup_apply with plan_id="${plan.id}" after the operator agrees.`);
    } catch (err) {
      return errText(err);
    }
  }
);

server.tool(
  "signal_trace",
  "Follow one strip's signal. For ch/aux: source socket (name, gain, phantom), alt source, processing on/off, pan, sends to mains and " +
    "buses, and outputs patched from the same socket. For bus/main/mtx: which channels feed it, where it goes, and which outputs carry it. Read-only.",
  {
    kind: z.enum(["ch", "aux", "bus", "main", "mtx"]),
    index: z.number().int().min(1),
  },
  async ({ kind, index }) => {
    try {
      return text(JSON.stringify(await traceStrip(osc, schema, kind as TraceKind, index), null, 1));
    } catch (err) {
      return errText(err);
    }
  }
);

server.resource("glossary", "wing://glossary", { mimeType: "text/markdown", description: "WING setup syntax, paths, recipes and safety rules." }, async (uri) => ({
  contents: [{ uri: uri.href, mimeType: "text/markdown", text: GLOSSARY }],
}));

server.prompt(
  "setup_from_rider",
  "Set up the WING from a band's input list / tech rider, with a snapshot, a reviewed preview, and read-back.",
  { rider: z.string().describe("The rider or input list text."), notes: z.string().optional().describe("Anything the operator wants to add.") },
  ({ rider, notes }) => ({
    messages: [{ role: "user", content: { type: "text", text: riderPrompt(rider, notes) } }],
  })
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`behringer-wing-mcp connected. Target console: ${host}:${osc.port}${readOnly ? " (read-only)" : ""}`);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    osc.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error(err);
  osc.close();
  process.exit(1);
});
