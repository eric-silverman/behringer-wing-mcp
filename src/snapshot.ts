/**
 * Desk snapshots: capture the settable values under a set of nodes as the
 * console's text, save them as JSON on disk, and compare two of them (or one
 * against the live desk).
 *
 * Capture uses WING node data (one request per strip returns every settable
 * leaf under it). If a node does not answer, it falls back to reading the
 * schema's leaves one by one.
 *
 * These are files on the computer running this server, not scenes in the
 * console's show library.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseNodeData } from "./nodedump.js";
import type { DeskIO } from "./plan.js";
import { type Schema, replyText } from "./schema.js";

export const SCOPES = ["strips", "io", "fx"] as const;
export type Scope = (typeof SCOPES)[number];

const IO_IN_GROUPS = ["LCL", "AUX", "A", "B", "C", "SC", "USB", "CRD", "MOD", "PLAY", "AES", "USR", "OSC"];
const IO_OUT_GROUPS = ["LCL", "AUX", "A", "B", "C", "SC", "USB", "CRD", "MOD", "REC", "AES"];

const range = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}/${i + 1}`);

export function scopeNodes(scope: Scope): string[] {
  switch (scope) {
    case "strips":
      return [...range("/ch", 40), ...range("/aux", 8), ...range("/bus", 16), ...range("/main", 4), ...range("/mtx", 8), ...range("/dca", 16)];
    case "io":
      return [...IO_IN_GROUPS.map((g) => `/io/in/${g}`), ...IO_OUT_GROUPS.map((g) => `/io/out/${g}`)];
    case "fx":
      return range("/fx", 16);
  }
}

export interface Snapshot {
  name: string;
  takenAt: string;
  host?: string;
  nodes: string[];
  values: Record<string, string>;
}

export interface CaptureReport {
  values: Map<string, string>;
  fallbackNodes: string[];
  failedNodes: string[];
}

export async function captureNode(desk: DeskIO, schema: Schema, node: string): Promise<{ values: Map<string, string>; fallback: boolean }> {
  try {
    const data = await desk.getNodeData(node);
    const values = parseNodeData(node, data);
    if (values.size > 0) return { values, fallback: false };
  } catch {
    // fall through to leaf reads
  }
  const values = new Map<string, string>();
  const leaves = schema.settableLeaves(node);
  if (leaves.length === 0) throw new Error(`${node} did not answer node data and has no known leaves`);
  for (const def of leaves) {
    try {
      values.set(def.path, replyText(await desk.get(def.path)));
    } catch {
      // A leaf that does not answer (for example a model-specific one) is left out.
    }
  }
  if (values.size === 0) throw new Error(`${node} did not answer`);
  return { values, fallback: true };
}

export async function capture(desk: DeskIO, schema: Schema, nodes: string[]): Promise<CaptureReport> {
  const report: CaptureReport = { values: new Map(), fallbackNodes: [], failedNodes: [] };
  for (const node of nodes) {
    try {
      const { values, fallback } = await captureNode(desk, schema, node);
      for (const [k, v] of values) report.values.set(k, v);
      if (fallback) report.fallbackNodes.push(node);
    } catch {
      report.failedNodes.push(node);
    }
  }
  return report;
}

export function snapshotDir(): string {
  return process.env.WING_SNAPSHOT_DIR || join(homedir(), ".behringer-wing-mcp", "snapshots");
}

export function safeName(name: string): string {
  const s = name.trim().replace(/[^A-Za-z0-9 _.-]+/g, "-").replace(/\s+/g, " ").slice(0, 80);
  if (!s || s === "." || s === "..") throw new Error("snapshot name must contain letters or digits");
  return s;
}

export function saveSnapshot(snap: Snapshot, dir = snapshotDir()): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${safeName(snap.name)}.json`);
  writeFileSync(file, JSON.stringify(snap, null, 1));
  return file;
}

export function loadSnapshot(name: string, dir = snapshotDir()): Snapshot {
  const file = join(dir, `${safeName(name)}.json`);
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Snapshot;
  } catch {
    throw new Error(`No snapshot named "${name}" in ${dir}. Use desk_snapshot_list.`);
  }
}

export function listSnapshots(dir = snapshotDir()): { name: string; takenAt: string; nodes: number; values: number }[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  return files
    .map((f) => {
      try {
        const s = JSON.parse(readFileSync(join(dir, f), "utf8")) as Snapshot;
        return { name: s.name, takenAt: s.takenAt, nodes: s.nodes.length, values: Object.keys(s.values).length };
      } catch {
        return undefined;
      }
    })
    .filter((s): s is NonNullable<typeof s> => s !== undefined)
    .sort((a, b) => b.takenAt.localeCompare(a.takenAt));
}

export interface Difference {
  path: string;
  a?: string;
  b?: string;
}

/** Values that differ, in a's order then b's extras. Numeric text compares by value. */
export function diffValues(a: Record<string, string> | Map<string, string>, b: Record<string, string> | Map<string, string>): Difference[] {
  const A = a instanceof Map ? a : new Map(Object.entries(a));
  const B = b instanceof Map ? b : new Map(Object.entries(b));
  const out: Difference[] = [];
  const same = (x: string, y: string) => {
    if (x === y) return true;
    const nx = Number(x);
    const ny = Number(y);
    return x.trim() !== "" && y.trim() !== "" && Number.isFinite(nx) && Number.isFinite(ny) && nx === ny;
  };
  for (const [path, av] of A) {
    const bv = B.get(path);
    if (bv === undefined) out.push({ path, a: av });
    else if (!same(av, bv)) out.push({ path, a: av, b: bv });
  }
  for (const [path, bv] of B) if (!A.has(path)) out.push({ path, b: bv });
  return out;
}

/** The strip or io node a path belongs to, e.g. /ch/3 or /io/in/A/5. */
export function ownerNode(path: string): string {
  const parts = path.split("/");
  if (parts[1] === "io") return parts.slice(0, 5).join("/");
  return parts.slice(0, 3).join("/");
}

export function formatDiff(diffs: Difference[], labels: { a: string; b: string }, names: Map<string, string>, limit = 300): string {
  if (diffs.length === 0) return `No differences between ${labels.a} and ${labels.b}.`;
  const lines: string[] = [`${diffs.length} difference(s) between ${labels.a} (A) and ${labels.b} (B):`];
  let lastOwner = "";
  for (const d of diffs.slice(0, limit)) {
    const owner = ownerNode(d.path);
    if (owner !== lastOwner) {
      const name = names.get(owner);
      lines.push(`${owner}${name ? ` "${name}"` : ""}`);
      lastOwner = owner;
    }
    const rel = d.path.slice(owner.length + 1);
    const show = (v: string | undefined) => (v === undefined ? "(absent)" : v === "" ? "(empty)" : v);
    lines.push(`  ${rel}: ${show(d.a)} -> ${show(d.b)}`);
  }
  if (diffs.length > limit) lines.push(`... ${diffs.length - limit} more not shown. Narrow with the nodes option.`);
  return lines.join("\n");
}

/** Strip and io names, for labelling a diff. */
export function namesFrom(...sources: (Record<string, string> | Map<string, string>)[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const src of sources) {
    const entries = src instanceof Map ? src.entries() : Object.entries(src);
    for (const [path, value] of entries) {
      if (path.endsWith("/name") && value.trim() && !names.has(ownerNode(path))) names.set(ownerNode(path), value.trim());
    }
  }
  return names;
}
