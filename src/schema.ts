/**
 * The WING parameter tree as data: every OSC path with its type, range, enum
 * items and read-only flag. Loaded from schema/wing-definitions.jsonl.gz plus
 * the hand-kept schema/overlay.json (both vendored from the Bitfocus Companion
 * WING module, which derives them from libwing; see schema/README.md).
 *
 * Used to validate setup lines before anything is sent to the console, to type
 * each OSC write, and to judge whether a read-back value matches the target.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import type { OscArg, OscMessage } from "./osc.js";

export type DefinitionType = "node" | "linear" | "log" | "fader" | "integer" | "enum" | "floatEnum" | "string";

export interface Definition {
  path: string;
  type: DefinitionType;
  min?: number;
  max?: number;
  /** linear, log: number of positions from min to max inclusive */
  steps?: number;
  items?: (string | number)[];
  labels?: string[];
  maxLength?: number;
  unit?: string;
  readOnly?: boolean;
}

/** The console reports -oo as -144 dB; faders top out at +10 dB. */
export const FADER_MIN = -144;
export const FADER_MAX = 10;
/** A fader set at or below this level drops to -oo on the console. */
export const FADER_FLOOR = -90;

const SCHEMA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "schema");

function expandRanges(pattern: string): string[] {
  const match = /\{(\d+)\.\.(\d+)\}/.exec(pattern);
  if (!match) return [pattern];
  const head = pattern.slice(0, match.index);
  const tail = pattern.slice(match.index + match[0].length);
  const out: string[] = [];
  for (let n = Number(match[1]); n <= Number(match[2]); n++) out.push(...expandRanges(`${head}${n}${tail}`));
  return out;
}

export class Schema {
  readonly definitions = new Map<string, Definition>();
  private childIndex = new Map<string, string[]>();

  constructor(definitions: Iterable<Definition>) {
    for (const def of definitions) this.definitions.set(def.path, def);
    for (const path of this.definitions.keys()) {
      const parent = path.slice(0, path.lastIndexOf("/")) || "/";
      const name = path.slice(path.lastIndexOf("/") + 1);
      const list = this.childIndex.get(parent) ?? [];
      list.push(name);
      this.childIndex.set(parent, list);
    }
  }

  static load(dir = SCHEMA_DIR): Schema {
    const text = gunzipSync(readFileSync(join(dir, "wing-definitions.jsonl.gz"))).toString("utf8");
    const [, ...lines] = text.split("\n").filter((l) => l !== "");
    const defs = new Map<string, Definition>();
    for (const line of lines) {
      const def = JSON.parse(line) as Definition;
      defs.set(def.path, def);
    }
    const overlay = JSON.parse(readFileSync(join(dir, "overlay.json"), "utf8")) as {
      definitions?: (Definition & { source?: string })[];
      writable?: { path: string }[];
      ranges?: { path: string; min?: number; max?: number }[];
    };
    const models = JSON.parse(readFileSync(join(dir, "model-leaves.json"), "utf8")) as { definitions: (Definition & { source?: string })[] };
    for (const entry of [...(overlay.definitions ?? []), ...models.definitions]) {
      const { source: _source, ...def } = entry;
      for (const path of expandRanges(entry.path)) if (!defs.has(path)) defs.set(path, { ...def, path });
    }
    for (const entry of overlay.writable ?? []) {
      for (const path of expandRanges(entry.path)) {
        const def = defs.get(path);
        if (def) {
          const { readOnly: _readOnly, ...writable } = def;
          defs.set(path, writable);
        }
      }
    }
    for (const entry of overlay.ranges ?? []) {
      for (const path of expandRanges(entry.path)) {
        const def = defs.get(path);
        if (def) defs.set(path, { ...def, min: entry.min ?? def.min, max: entry.max ?? def.max });
      }
    }
    return new Schema(defs.values());
  }

  lookup(path: string): Definition | undefined {
    return this.definitions.get(path);
  }

  children(path: string): string[] {
    return this.childIndex.get(path === "" ? "/" : path) ?? [];
  }

  /** True when the path's parent is a known node: the path is likely a leaf of a plugin model the dump leaves out. */
  isModelLeafCandidate(path: string): boolean {
    const parent = path.slice(0, path.lastIndexOf("/"));
    return this.definitions.get(parent)?.type === "node";
  }

  /** Settable leaves under a node, in schema order (no `$` leaves, no read-only). */
  settableLeaves(prefix: string): Definition[] {
    const out: Definition[] = [];
    const walk = (path: string) => {
      for (const name of this.children(path)) {
        if (name.startsWith("$")) continue;
        const child = path === "/" ? `/${name}` : `${path}/${name}`;
        const def = this.definitions.get(child);
        if (!def) continue;
        if (def.type === "node") walk(child);
        else if (!def.readOnly) out.push(def);
      }
    };
    walk(prefix);
    return out;
  }
}

let cached: Schema | undefined;
export function loadSchema(): Schema {
  cached ??= Schema.load();
  return cached;
}

/** A short human description of a definition for parameters_list. */
export function describeDefinition(def: Definition): string {
  const ro = def.readOnly ? " (read-only)" : "";
  const unit = def.unit ? ` ${def.unit}` : "";
  switch (def.type) {
    case "node":
      return "node";
    case "fader":
      return `fader -oo..+10 dB${ro}`;
    case "linear":
    case "log":
      return `${def.type} ${def.min}..${def.max}${unit}${ro}`;
    case "integer":
      return def.min === 0 && def.max === 1 ? `on/off (0|1)${ro}` : `integer ${def.min}..${def.max}${unit}${ro}`;
    case "enum":
    case "floatEnum": {
      const items = (def.items ?? []).map((item, i) => {
        const label = def.labels?.[i];
        return label && label !== String(item) ? `${item} (${label})` : String(item);
      });
      return `one of ${items.join(" | ")}${unit}${ro}`;
    }
    case "string":
      return `text, max ${def.maxLength ?? "?"} chars${ro}`;
  }
}

/**
 * Integers whose OSC int differs from the console's text, which is what the
 * definitions' range is in: a colour int 0 shows "1" (probed on a WING Compact,
 * FW 3.1.1, by the Companion module authors).
 */
function displayOffset(def: Definition): number {
  if (def.type !== "integer") return 0;
  if ((def.path.endsWith("/col") || def.path.endsWith("/$col")) && def.min === 1) return 1;
  return 0;
}

const TRUE_WORDS = new Set(["on", "true", "yes", "enabled"]);
const FALSE_WORDS = new Set(["off", "false", "no", "disabled"]);

/** A number from text, also from `-oo`, `+3`, and the console's k notation (`1k20` = 1200). */
export function parseNumberText(text: string): number | undefined {
  const t = text.trim();
  if (t === "") return undefined;
  if (t === "-oo" || t.toLowerCase() === "-inf") return FADER_MIN;
  const kilo = /^(\d+)k(\d*)$/i.exec(t);
  if (kilo) return Number(`${kilo[1]}.${kilo[2] || "0"}`) * 1000;
  const unitless = t.replace(/\s*(db|hz|ms|%)$/i, "");
  const n = Number(unitless);
  return Number.isFinite(n) ? n : undefined;
}

export interface Target {
  /** The value in the console's own terms, as its text shows it. */
  value: number | string;
  /** What is sent over OSC. */
  osc: { value: OscArg; type: "i" | "f" | "s" };
  /** Short display text. */
  display: string;
}

/** Validate a value for a definition and work out how to send it. Throws with a readable reason. */
export function resolveTarget(def: Definition, raw: string | number): Target {
  if (def.type === "node") throw new Error(`${def.path} is a node, not a parameter. Use parameters_list to see its leaves.`);
  if (def.readOnly) throw new Error(`${def.path} is read-only on the console`);
  const text = typeof raw === "number" ? String(raw) : raw.trim();

  switch (def.type) {
    case "string": {
      const value = text.replace(/^"(.*)"$/s, "$1").replace(/^'(.*)'$/s, "$1");
      if (def.maxLength !== undefined && value.length > def.maxLength) {
        throw new Error(`${def.path}: text is ${value.length} chars, max ${def.maxLength}`);
      }
      return { value, osc: { value, type: "s" }, display: JSON.stringify(value) };
    }
    case "enum": {
      const items = (def.items ?? []).map(String);
      const lower = text.toLowerCase();
      let idx = items.findIndex((i) => i.toLowerCase() === lower);
      if (idx === -1 && def.labels) idx = def.labels.findIndex((l) => l.toLowerCase() === lower);
      if (idx === -1) throw new Error(`${def.path}: "${text}" is not one of ${items.join(", ")}`);
      return { value: items[idx]!, osc: { value: items[idx]!, type: "s" }, display: items[idx]! };
    }
    case "floatEnum": {
      const items = (def.items ?? []).map(Number);
      const lower = text.toLowerCase();
      let idx = def.labels ? def.labels.findIndex((l) => l.toLowerCase() === lower) : -1;
      if (idx === -1) {
        const n = parseNumberText(text);
        idx = n === undefined ? -1 : items.findIndex((i) => i === n);
      }
      if (idx === -1) throw new Error(`${def.path}: "${text}" is not one of ${items.join(", ")}`);
      return { value: items[idx]!, osc: { value: items[idx]!, type: "f" }, display: String(items[idx]) };
    }
    case "integer": {
      let n: number | undefined;
      if (def.min === 0 && def.max === 1) {
        if (TRUE_WORDS.has(text.toLowerCase())) n = 1;
        else if (FALSE_WORDS.has(text.toLowerCase())) n = 0;
      }
      n ??= parseNumberText(text);
      if (n === undefined || !Number.isInteger(n)) throw new Error(`${def.path}: "${text}" is not an integer`);
      if (n < def.min! || n > def.max!) throw new Error(`${def.path}: ${n} is outside ${def.min}..${def.max}`);
      return { value: n, osc: { value: n - displayOffset(def), type: "i" }, display: String(n) };
    }
    case "fader": {
      const n = parseNumberText(text);
      if (n === undefined) throw new Error(`${def.path}: "${text}" is not a level in dB (use -oo for off)`);
      if (n > FADER_MAX) throw new Error(`${def.path}: ${n} dB is above the +${FADER_MAX} dB maximum`);
      const db = Math.max(FADER_MIN, n);
      return { value: db, osc: { value: db, type: "f" }, display: db <= FADER_FLOOR ? "-oo" : `${db} dB` };
    }
    case "linear":
    case "log": {
      const n = parseNumberText(text);
      if (n === undefined) throw new Error(`${def.path}: "${text}" is not a number`);
      const eps = 1e-3 * Math.max(1, Math.abs(def.max!));
      if (n < def.min! - eps || n > def.max! + eps) {
        throw new Error(`${def.path}: ${n} is outside ${def.min}..${def.max}${def.unit ? ` ${def.unit}` : ""}`);
      }
      return { value: n, osc: { value: n, type: "f" }, display: `${n}${def.unit ? ` ${def.unit}` : ""}` };
    }
  }
}

/**
 * A target for a path the schema does not know (for example a leaf that only
 * exists under a non-default plugin model). Sent as the console's text, which
 * the WING parses like a value typed on the surface.
 */
export function untypedTarget(raw: string | number): Target {
  const text = typeof raw === "number" ? String(raw) : raw.trim().replace(/^"(.*)"$/s, "$1");
  return { value: text, osc: { value: text, type: "s" }, display: text };
}

/** The console's text for a reply (first string arg), or the first value. */
export function replyText(msg: OscMessage): string {
  const s = msg.args.find((a) => a.type === "s");
  if (s) return String(s.value);
  const first = msg.args[0];
  return first === undefined ? "" : String(first.value);
}

/** The exact float a reply carries (last f arg), when there is one. */
export function replyFloat(msg: OscMessage): number | undefined {
  const floats = msg.args.filter((a) => a.type === "f");
  const last = floats[floats.length - 1];
  return typeof last?.value === "number" ? last.value : undefined;
}

/** A readable form of a reply for previews and reports. */
export function formatReply(def: Definition | undefined, msg: OscMessage): string {
  const text = replyText(msg);
  if (def?.type === "fader") {
    const f = replyFloat(msg);
    if (f !== undefined) return f <= FADER_FLOOR ? "-oo" : `${Number(f.toFixed(1))} dB`;
  }
  return text === "" ? "(empty)" : text;
}

/** One position of a stepped range, used as the read-back tolerance (0.5% of the span when steps are unknown). */
function stepSize(def: Definition): number {
  if (def.min === undefined || def.max === undefined) return 0;
  if (!def.steps || def.steps < 2) return (def.max - def.min) * 0.005;
  return (def.max - def.min) / (def.steps - 1);
}

/** Does a read-back reply show the target value? */
export function replyMatches(def: Definition | undefined, target: Target, msg: OscMessage): boolean {
  const text = replyText(msg).trim();
  if (!def) {
    const a = parseNumberText(text);
    const b = parseNumberText(String(target.value));
    if (a !== undefined && b !== undefined) return Math.abs(a - b) <= Math.max(0.051, Math.abs(b) * 0.01);
    return text.toLowerCase() === String(target.value).toLowerCase();
  }
  switch (def.type) {
    case "string":
      return text === String(target.value);
    case "enum":
      return text.toLowerCase() === String(target.value).toLowerCase();
    case "integer":
      return parseNumberText(text) === target.value;
    case "floatEnum":
    case "fader":
    case "linear":
    case "log": {
      const want = Number(target.value);
      const got = replyFloat(msg) ?? parseNumberText(text);
      if (got === undefined) return false;
      if (def.type === "fader") {
        if (want <= FADER_FLOOR) return got <= FADER_FLOOR;
        return Math.abs(got - want) <= 0.75;
      }
      if (def.type === "log") return Math.abs(got - want) <= Math.max(Math.abs(want) * 0.02, stepSize(def));
      return Math.abs(got - want) <= Math.max(stepSize(def) * 1.01, 1e-3);
    }
    default:
      return false;
  }
}
