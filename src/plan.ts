/**
 * Setup plans: preview a batch of changes, then apply it with read-back.
 *
 *   setup_preview  parses `path = value` lines, checks every path and value
 *                  against the schema, reads the current value of each from the
 *                  console, and stores a plan. Nothing is written.
 *   setup_apply    re-reads the plan's paths; if the desk changed since the
 *                  preview it stops (unless forced). Then it writes each change
 *                  in order, reads it back, and reports what stuck. It also
 *                  stores an undo plan that puts back the previous values.
 */
import type { OscArg, OscMessage } from "./osc.js";
import {
  type Definition,
  type Schema,
  type Target,
  formatReply,
  replyFloat,
  replyMatches,
  replyText,
  resolveTarget,
  untypedTarget,
} from "./schema.js";

export interface DeskIO {
  get(address: string): Promise<OscMessage>;
  set(address: string, value: OscArg, forceType?: "i" | "f" | "s"): Promise<void>;
  getNodeData(address: string): Promise<string>;
}

export interface PlanLine {
  /** 1-based line number in the input, for error messages. */
  line: number;
  path: string;
  value: string;
}

export interface PlanEntry {
  path: string;
  def?: Definition;
  target: Target;
  /** Current value as the console's text when previewed. */
  before: string;
  /** Readable current value. */
  beforeDisplay: string;
  /** Exact previous value for undo (the float for numeric params, else the text). */
  beforeExact: string;
  changed: boolean;
}

export interface Plan {
  id: string;
  createdAt: string;
  title?: string;
  entries: PlanEntry[];
  /** Plan id this one undoes, when it is an undo plan. */
  undoes?: string;
  applied?: boolean;
}

/** Expand `{1..8}` ranges and `{1,3,5}` lists in a path. */
export function expandPath(pattern: string): string[] {
  const match = /\{([^{}]+)\}/.exec(pattern);
  if (!match) return [pattern];
  const head = pattern.slice(0, match.index);
  const tail = pattern.slice(match.index + match[0].length);
  const items: string[] = [];
  for (const part of match[1]!.split(",")) {
    const range = /^\s*(\d+)\s*\.\.\s*(\d+)\s*$/.exec(part);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (b - a > 256 || b < a) throw new Error(`range {${part}} is empty or too large`);
      for (let n = a; n <= b; n++) items.push(String(n));
    } else {
      items.push(part.trim());
    }
  }
  return items.flatMap((item) => expandPath(`${head}${item}${tail}`));
}

/**
 * Parse setup text. One change per line: `/ch/1/name = "Kick In"`. Blank lines
 * and `#` comments are ignored. Paths can use `{1..8}` and `{1,3,5}`.
 */
export function parseSetupLines(text: string): PlanLine[] {
  const out: PlanLine[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/^\s*#.*$/, "").trim();
    if (!line) return;
    const eq = line.indexOf("=");
    if (eq === -1) throw new Error(`line ${i + 1}: expected "path = value", got ${JSON.stringify(raw.trim())}`);
    const path = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // Trailing comment, only when the value is not quoted.
    if (!/^["']/.test(value)) value = value.replace(/\s+#.*$/, "").trim();
    if (!path.startsWith("/")) throw new Error(`line ${i + 1}: path must start with /, got ${JSON.stringify(path)}`);
    if (value === "") throw new Error(`line ${i + 1}: missing value for ${path}`);
    for (const p of expandPath(path)) out.push({ line: i + 1, path: p, value });
  });
  return out;
}

export class PlanStore {
  private plans = new Map<string, Plan>();
  private next = 1;

  add(entries: PlanEntry[], extra: Partial<Plan> = {}): Plan {
    const plan: Plan = { id: `plan-${this.next++}`, createdAt: new Date().toISOString(), entries, ...extra };
    this.plans.set(plan.id, plan);
    return plan;
  }

  get(id: string): Plan {
    const plan = this.plans.get(id);
    if (!plan) throw new Error(`No plan ${id}. Plans last until the MCP server restarts; run setup_preview again.`);
    return plan;
  }
}

export interface PreviewError {
  line: number;
  path: string;
  error: string;
}

/** Validate lines against the schema and read current values. */
export async function buildEntries(
  desk: DeskIO,
  schema: Schema,
  lines: PlanLine[],
  opts: { allowUnknown?: boolean } = {}
): Promise<{ entries: PlanEntry[]; errors: PreviewError[] }> {
  const entries: PlanEntry[] = [];
  const errors: PreviewError[] = [];
  const seen = new Map<string, number>();

  for (const line of lines) {
    const def = schema.lookup(line.path);
    let target: Target;
    try {
      if (def) {
        target = resolveTarget(def, line.value);
      } else if (opts.allowUnknown || schema.isModelLeafCandidate(line.path)) {
        // Leaves of non-default plugin models are not in the dump. The live read
        // below still has to answer, so a typo fails there.
        target = untypedTarget(line.value);
      } else {
        throw new Error(
          `${line.path} is not in the WING parameter list. Check the path with parameters_list, or set allow_unknown to send it as text anyway.`
        );
      }
    } catch (err) {
      const message = (err as Error).message;
      errors.push({ line: line.line, path: line.path, error: message.startsWith(`${line.path}: `) ? message.slice(line.path.length + 2) : message });
      continue;
    }
    if (seen.has(line.path)) {
      errors.push({ line: line.line, path: line.path, error: `${line.path} is also set on line ${seen.get(line.path)}` });
      continue;
    }
    seen.set(line.path, line.line);

    let msg: OscMessage;
    try {
      msg = await desk.get(line.path);
    } catch (err) {
      const reason = def
        ? (err as Error).message
        : "the desk did not answer, so this path does not exist with the current settings (check the spelling and the plugin model)";
      errors.push({ line: line.line, path: line.path, error: `could not read current value: ${reason}` });
      continue;
    }
    entries.push({
      path: line.path,
      def,
      target,
      before: replyText(msg),
      beforeDisplay: formatReply(def, msg),
      beforeExact: exactValue(def, msg),
      changed: !replyMatches(def, target, msg),
    });
  }
  return { entries, errors };
}

function exactValue(def: Definition | undefined, msg: OscMessage): string {
  if (def && (def.type === "fader" || def.type === "linear" || def.type === "log" || def.type === "floatEnum")) {
    const f = replyFloat(msg);
    if (f !== undefined) return String(Number(f.toPrecision(7)));
  }
  return replyText(msg);
}

export interface ApplyResult {
  path: string;
  status: "ok" | "unchanged" | "mismatch" | "error";
  target: string;
  readBack?: string;
  error?: string;
}

/** Paths whose live value no longer matches what the preview read. */
export async function findDrift(desk: DeskIO, plan: Plan): Promise<{ path: string; previewed: string; now: string }[]> {
  const drift: { path: string; previewed: string; now: string }[] = [];
  for (const entry of plan.entries) {
    try {
      const now = replyText(await desk.get(entry.path));
      if (now !== entry.before) drift.push({ path: entry.path, previewed: entry.before, now });
    } catch (err) {
      drift.push({ path: entry.path, previewed: entry.before, now: `unreadable: ${(err as Error).message}` });
    }
  }
  return drift;
}

/** Write each changed entry in order and read it back. Never throws for one bad entry. */
export async function applyEntries(desk: DeskIO, entries: PlanEntry[]): Promise<ApplyResult[]> {
  const results: ApplyResult[] = [];
  for (const entry of entries) {
    if (!entry.changed) {
      results.push({ path: entry.path, status: "unchanged", target: entry.target.display });
      continue;
    }
    try {
      await desk.set(entry.path, entry.target.osc.value, entry.target.osc.type);
      const msg = await desk.get(entry.path);
      const ok = replyMatches(entry.def, entry.target, msg);
      results.push({
        path: entry.path,
        status: ok ? "ok" : "mismatch",
        target: entry.target.display,
        readBack: formatReply(entry.def, msg),
      });
    } catch (err) {
      results.push({ path: entry.path, status: "error", target: entry.target.display, error: (err as Error).message });
    }
  }
  return results;
}

/** Lines that put back the previewed values of entries that were written. */
export function undoLines(plan: Plan, results: ApplyResult[]): PlanLine[] {
  const written = new Set(results.filter((r) => r.status === "ok" || r.status === "mismatch").map((r) => r.path));
  return plan.entries
    .filter((e) => written.has(e.path))
    .reverse()
    .map((e, i) => ({ line: i + 1, path: e.path, value: e.def?.type === "string" ? JSON.stringify(e.before) : e.beforeExact }));
}

export function formatPlan(plan: Plan): string {
  const changed = plan.entries.filter((e) => e.changed);
  const rows = plan.entries.map(
    (e) => `${e.changed ? "~" : "="} ${e.path}: ${e.beforeDisplay} -> ${e.target.display}${e.def ? "" : "  (model leaf, range not checked; sent as text)"}`
  );
  return [
    `${plan.id}${plan.title ? ` "${plan.title}"` : ""}${plan.undoes ? ` (undoes ${plan.undoes})` : ""}: ` +
      `${changed.length} change(s), ${plan.entries.length - changed.length} already at target.`,
    ...rows,
  ].join("\n");
}
