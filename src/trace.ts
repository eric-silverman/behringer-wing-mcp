/**
 * signal_trace: follow one strip from where its signal comes from to where it
 * goes, using node data so each strip is one request.
 *
 * Input channels (ch, aux): source socket and preamp, alt source, channel
 * state, sends to mains and buses, and other outputs patched from the same
 * socket (splits / direct outs).
 *
 * Buses, mains and matrices: which channels feed them, where they go, and
 * which physical outputs carry them.
 */
import { captureNode } from "./snapshot.js";
import type { DeskIO } from "./plan.js";
import type { Schema } from "./schema.js";

export type TraceKind = "ch" | "aux" | "bus" | "main" | "mtx";

const OUT_GROUPS = ["LCL", "AUX", "A", "B", "C", "SC", "USB", "CRD", "MOD", "REC", "AES"];
const SOURCE_GROUP_FOR: Record<string, string> = { bus: "BUS", main: "MAIN", mtx: "MTX" };
const LIMITS: Record<TraceKind, number> = { ch: 40, aux: 8, bus: 16, main: 4, mtx: 8 };

async function nodeValues(desk: DeskIO, schema: Schema, node: string): Promise<Map<string, string>> {
  return (await captureNode(desk, schema, node)).values;
}

/** Read one leaf as text; undefined if it does not answer. */
async function text(desk: DeskIO, path: string): Promise<string | undefined> {
  try {
    const msg = await desk.get(path);
    const s = msg.args.find((a) => a.type === "s");
    return s ? String(s.value) : msg.args[0] !== undefined ? String(msg.args[0].value) : undefined;
  } catch {
    return undefined;
  }
}

async function outputs(desk: DeskIO, schema: Schema): Promise<{ out: string; grp: string; in: string }[]> {
  const rows: { out: string; grp: string; in: string }[] = [];
  for (const group of OUT_GROUPS) {
    let values: Map<string, string>;
    try {
      values = await nodeValues(desk, schema, `/io/out/${group}`);
    } catch {
      continue;
    }
    for (const [path, grp] of values) {
      if (!path.endsWith("/grp") || grp === "OFF") continue;
      const base = path.slice(0, -"/grp".length);
      rows.push({ out: base.replace("/io/out/", ""), grp, in: values.get(`${base}/in`) ?? "?" });
    }
  }
  return rows;
}

function on(v: string | undefined): boolean {
  return v === "1" || v?.toUpperCase() === "ON";
}

export async function traceStrip(desk: DeskIO, schema: Schema, kind: TraceKind, index: number): Promise<Record<string, unknown>> {
  if (!Number.isInteger(index) || index < 1 || index > LIMITS[kind]) throw new Error(`${kind} index must be 1-${LIMITS[kind]}`);
  const node = `/${kind}/${index}`;
  const v = await nodeValues(desk, schema, node);
  const get = (rel: string) => v.get(`${node}/${rel}`);
  const surfaceName = await text(desk, `${node}/$name`);
  const result: Record<string, unknown> = {
    strip: node,
    name: surfaceName?.trim() || get("name") || "",
    mute: get("mute"),
    fader: get("fdr"),
  };

  const mains: Record<string, string>[] = [];
  for (let m = 1; m <= 4; m++) {
    if (on(get(`main/${m}/on`))) mains.push({ main: `main/${m}`, lvl: get(`main/${m}/lvl`) ?? "?", pre: get(`main/${m}/pre`) ?? "?" });
  }

  if (kind === "ch" || kind === "aux") {
    const grp = get("in/conn/grp") ?? "?";
    const inNo = get("in/conn/in") ?? "?";
    const source: Record<string, unknown> = { group: grp, input: inNo };
    if (grp !== "OFF" && grp !== "?" && !["BUS", "MAIN", "MTX"].includes(grp)) {
      try {
        const sv = await nodeValues(desk, schema, `/io/in/${grp}/${inNo}`);
        const s = (k: string) => sv.get(`/io/in/${grp}/${inNo}/${k}`);
        Object.assign(source, { name: s("name"), gain_db: s("g"), phantom: s("vph"), mute: s("mute"), mode: s("mode") });
      } catch {
        source.note = "could not read the source socket";
      }
    }
    result.source = source;
    if (on(get("in/set/altsrc"))) result.alt_source_active = { group: get("in/conn/altgrp"), input: get("in/conn/altin") };
    else if (get("in/conn/altgrp") && get("in/conn/altgrp") !== "OFF") result.alt_source_standby = { group: get("in/conn/altgrp"), input: get("in/conn/altin") };
    result.processing = {
      trim: get("in/set/trim"),
      invert: get("in/set/inv"),
      lowcut: on(get("flt/lc")) ? get("flt/lcf") : "off",
      highcut: on(get("flt/hc")) ? get("flt/hcf") : "off",
      gate: on(get("gate/on")) ? get("gate/mdl") ?? "on" : "off",
      eq: on(get("eq/on")) ? get("eq/mdl") ?? "on" : "off",
      dyn: on(get("dyn/on")) ? get("dyn/mdl") ?? "on" : "off",
    };
    result.pan = get("pan");
    result.to_mains = mains;
    const sends: Record<string, string>[] = [];
    for (let b = 1; b <= 16; b++) {
      if (on(get(`send/${b}/on`))) sends.push({ bus: `bus/${b}`, lvl: get(`send/${b}/lvl`) ?? "?", mode: get(`send/${b}/mode`) ?? "?" });
    }
    result.bus_sends = sends;
    if (get("tags")) result.tags = get("tags");

    const outs = await outputs(desk, schema);
    result.same_socket_outputs = outs.filter((o) => o.grp === grp && o.in === inNo).map((o) => o.out);
    return result;
  }

  // bus / main / mtx
  result.to_mains = mains;
  if (kind === "bus") {
    const sends: Record<string, string>[] = [];
    for (let m = 1; m <= 8; m++) {
      if (on(get(`send/${m}/on`))) sends.push({ mtx: `mtx/${m}`, lvl: get(`send/${m}/lvl`) ?? "?" });
    }
    result.to_matrices = sends;
  }

  if (kind === "bus" || kind === "main") {
    const feeders: Record<string, string>[] = [];
    for (const src of [...Array.from({ length: 40 }, (_, i) => `/ch/${i + 1}`), ...Array.from({ length: 8 }, (_, i) => `/aux/${i + 1}`)]) {
      let sv: Map<string, string>;
      try {
        sv = await nodeValues(desk, schema, src);
      } catch {
        continue;
      }
      const leaf = kind === "bus" ? `send/${index}` : `main/${index}`;
      if (!on(sv.get(`${src}/${leaf}/on`))) continue;
      feeders.push({
        from: src.slice(1),
        name: sv.get(`${src}/name`) ?? "",
        lvl: sv.get(`${src}/${leaf}/lvl`) ?? "?",
        ...(kind === "bus" ? { mode: sv.get(`${src}/${leaf}/mode`) ?? "?" } : { pre: sv.get(`${src}/${leaf}/pre`) ?? "?" }),
        muted: sv.get(`${src}/mute`) ?? "?",
      });
    }
    result.fed_by = feeders;
  }

  const group = SOURCE_GROUP_FOR[kind]!;
  const outs = await outputs(desk, schema);
  result.outputs_from_group = outs.filter((o) => o.grp === group).map((o) => `${o.out} <- ${group} ${o.in}`);
  result.outputs_note =
    `Every output whose source group is ${group}, with the group's signal number. ` +
    `Stereo strips use two signal numbers; check which ones belong to ${kind} ${index} on the routing screen before relying on this.`;
  return result;
}
