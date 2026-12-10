import assert from "node:assert/strict";
import dgram from "node:dgram";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseNodeData } from "./nodedump.js";
import { OscClient, decode, encode, type OscArg, type OscMessage } from "./osc.js";
import { applyEntries, buildEntries, expandPath, findDrift, parseSetupLines, PlanStore, undoLines, type DeskIO } from "./plan.js";
import { loadSchema, parseNumberText, replyMatches, resolveTarget, type Definition } from "./schema.js";
import { capture, diffValues, formatDiff, listSnapshots, loadSnapshot, namesFrom, saveSnapshot } from "./snapshot.js";
import { traceStrip } from "./trace.js";

const schema = loadSchema();

// ---------------------------------------------------------------------------
// A fake WING: values kept as the console's text, typed replies like a console
// (`,sff` for floats, `,sfi` for ints, `,s` for enums and strings), and node
// data dumps in the "WING Remote Protocols" notation.
// ---------------------------------------------------------------------------
class FakeWing implements DeskIO {
  values = new Map<string, number | string>();
  sets: { address: string; value: OscArg; type?: string }[] = [];
  /** Paths whose sets are ignored, like a locked console. */
  stuck = new Set<string>();

  constructor(initial: Record<string, number | string> = {}) {
    for (const [k, v] of Object.entries(initial)) this.values.set(k, v);
  }

  private def(path: string): Definition | undefined {
    return schema.lookup(path);
  }

  private textOf(path: string, v: number | string): string {
    const def = this.def(path);
    if (typeof v === "string") return v;
    if (def?.type === "fader") return v <= -90 ? "-oo" : v.toFixed(1);
    if (def?.type === "integer" && (path.endsWith("/col") || path.endsWith("/$col"))) return String(v + 1);
    if (def?.unit === "Hz" && v >= 1000) return (v / 1000).toFixed(2).replace(".", "k");
    return String(v);
  }

  async get(address: string): Promise<OscMessage> {
    const def = this.def(address);
    const v = this.values.get(address);
    if (v === undefined) throw new Error(`Timeout waiting for reply to ${address}`);
    const s = { type: "s" as const, value: this.textOf(address, v) };
    if (def?.type === "integer") return { address, args: [s, { type: "f", value: 0 }, { type: "i", value: Number(v) }] };
    if (typeof v === "number") return { address, args: [s, { type: "f", value: 0.5 }, { type: "f", value: v }] };
    return { address, args: [s] };
  }

  async set(address: string, value: OscArg, type?: "i" | "f" | "s"): Promise<void> {
    this.sets.push({ address, value, type });
    if (this.stuck.has(address)) return;
    const def = this.def(address);
    if (def?.type === "fader" && typeof value === "number") value = value <= -90 ? -144 : value;
    this.values.set(address, value);
  }

  async getNodeData(address: string): Promise<string> {
    const prefix = `${address}/`;
    const leaves = [...this.values.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).split("/").some((p) => p.startsWith("$")));
    if (leaves.length === 0) throw new Error(`Timeout waiting for reply to ${address}`);
    let at: string[] = [];
    let out = "";
    for (const path of leaves) {
      const parts = path.slice(prefix.length).split("/");
      const leaf = parts.pop()!;
      let shared = 0;
      while (shared < at.length && shared < parts.length && at[shared] === parts[shared]) shared++;
      out += `${".".repeat(at.length - shared)}${parts.slice(shared).map((p) => `${p}.`).join("")}${leaf}=${this.textOf(path, this.values.get(path)!)},`;
      at = parts;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------

test("schema loads and knows common paths", () => {
  assert.equal(schema.lookup("/ch/1/fdr")?.type, "fader");
  assert.equal(schema.lookup("/ch/40/in/conn/grp")?.type, "enum");
  assert.equal(schema.lookup("/io/in/LCL/1/vph")?.type, "integer");
  assert.ok(schema.children("/ch/1").includes("eq"));
  assert.ok(schema.settableLeaves("/ch/1").length > 50);
  assert.ok(!schema.settableLeaves("/ch/1").some((d) => d.path.includes("/$")));
});

test("parses numbers the way the console prints them", () => {
  assert.equal(parseNumberText("-oo"), -144);
  assert.equal(parseNumberText("1k20"), 1200);
  assert.equal(parseNumberText("+3.5"), 3.5);
  assert.equal(parseNumberText("80 Hz"), 80);
  assert.equal(parseNumberText("abc"), undefined);
});

test("resolves and validates targets by type", () => {
  const fdr = schema.lookup("/ch/1/fdr")!;
  assert.deepEqual(resolveTarget(fdr, "-6").osc, { value: -6, type: "f" });
  assert.equal(resolveTarget(fdr, "-oo").osc.value, -144);
  assert.throws(() => resolveTarget(fdr, "12"), /above/);

  const grp = schema.lookup("/ch/1/in/conn/grp")!;
  assert.deepEqual(resolveTarget(grp, "a").osc, { value: "A", type: "s" });
  assert.equal(resolveTarget(grp, "AES50 B").value, "B", "accepts long labels");
  assert.throws(() => resolveTarget(grp, "Z"), /not one of/);

  const mute = schema.lookup("/ch/1/mute")!;
  assert.deepEqual(resolveTarget(mute, "on").osc, { value: 1, type: "i" });
  assert.deepEqual(resolveTarget(mute, "false").osc, { value: 0, type: "i" });
  assert.throws(() => resolveTarget(mute, "2"), /outside/);

  const col = schema.lookup("/ch/1/col")!;
  assert.deepEqual(resolveTarget(col, "3").osc, { value: 2, type: "i" }, "colour int is one below the shown number");

  const name = schema.lookup("/ch/1/name")!;
  assert.equal(resolveTarget(name, '"Kick In"').value, "Kick In");
  assert.throws(() => resolveTarget(name, "x".repeat(17)), /max 16/);

  assert.throws(() => resolveTarget(schema.lookup("/ch/1/$name")!, "x"), /read-only/);
  assert.throws(() => resolveTarget(schema.lookup("/ch/1/eq")!, "1"), /node/);
});

test("read-back matching uses the type's tolerance", () => {
  const fdr = schema.lookup("/ch/1/fdr")!;
  const reply = (s: string, f?: number): OscMessage => ({ address: "", args: f === undefined ? [{ type: "s", value: s }] : [{ type: "s", value: s }, { type: "f", value: 0 }, { type: "f", value: f }] });
  assert.ok(replyMatches(fdr, resolveTarget(fdr, "-6"), reply("-6.0", -6.02)));
  assert.ok(!replyMatches(fdr, resolveTarget(fdr, "-6"), reply("-3.0", -3)));
  assert.ok(replyMatches(fdr, resolveTarget(fdr, "-95"), reply("-oo", -144)), "below -90 reads as -oo");
  const col = schema.lookup("/ch/1/col")!;
  assert.ok(replyMatches(col, resolveTarget(col, "3"), reply("3")));
  assert.ok(replyMatches(undefined, { value: "1k20", osc: { value: "1k20", type: "s" }, display: "" }, reply("1200")));
});

test("parses node data with up and down steps", () => {
  const values = parseNodeData("/ch/1", "in.set.inv=0,trim=+1.5,.conn.grp=A,in=3,..name=Lead, Vox,fdr=-oo,send.1.on=1,lvl=-10.0,");
  assert.equal(values.get("/ch/1/in/set/inv"), "0");
  assert.equal(values.get("/ch/1/in/set/trim"), "+1.5");
  assert.equal(values.get("/ch/1/in/conn/grp"), "A");
  assert.equal(values.get("/ch/1/in/conn/in"), "3");
  assert.equal(values.get("/ch/1/name"), "Lead, Vox", "a comma inside a value survives");
  assert.equal(values.get("/ch/1/fdr"), "-oo");
  assert.equal(values.get("/ch/1/send/1/lvl"), "-10.0");
});

test("setup lines: comments, quotes, ranges and lists", () => {
  assert.deepEqual(expandPath("/ch/{1..3}/mute"), ["/ch/1/mute", "/ch/2/mute", "/ch/3/mute"]);
  assert.deepEqual(expandPath("/ch/{1,4}/send/{2..3}/on"), ["/ch/1/send/2/on", "/ch/1/send/3/on", "/ch/4/send/2/on", "/ch/4/send/3/on"]);
  const lines = parseSetupLines(`
    # inputs
    /ch/1/name = "Kick # In"
    /ch/{2..3}/mute = on   # trailing comment
  `);
  assert.deepEqual(
    lines.map((l) => [l.path, l.value]),
    [
      ["/ch/1/name", '"Kick # In"'],
      ["/ch/2/mute", "on"],
      ["/ch/3/mute", "on"],
    ]
  );
  assert.throws(() => parseSetupLines("ch/1/mute = 1"), /must start with \//);
  assert.throws(() => parseSetupLines("/ch/1/mute"), /expected "path = value"/);
});

test("preview validates everything and reads current values without writing", async () => {
  const desk = new FakeWing({ "/ch/1/name": "", "/ch/1/fdr": -144, "/ch/1/in/conn/grp": "LCL", "/ch/2/mute": 1 });
  const { entries, errors } = await buildEntries(
    desk,
    schema,
    parseSetupLines(`/ch/1/name = "Kick"\n/ch/1/fdr = -5\n/ch/1/in/conn/grp = A\n/ch/2/mute = 1\n/ch/1/nope = 1\n/ch/1/fdr = 0`)
  );
  assert.equal(desk.sets.length, 0, "preview never writes");
  assert.deepEqual(
    errors.map((e) => e.line),
    [5, 6]
  );
  assert.match(errors[0]!.error, /desk did not answer/);
  assert.match(errors[1]!.error, /also set on line 2/);
  assert.deepEqual(
    entries.map((e) => [e.path, e.changed]),
    [
      ["/ch/1/name", true],
      ["/ch/1/fdr", true],
      ["/ch/1/in/conn/grp", true],
      ["/ch/2/mute", false],
    ]
  );
});

test("apply writes typed values in order, reads back, and builds an undo plan", async () => {
  const desk = new FakeWing({ "/ch/1/name": "Old", "/ch/1/fdr": -10, "/ch/1/col": 0, "/ch/1/eq/lf": 80, "/ch/2/mute": 0 });
  desk.stuck.add("/ch/2/mute");
  const { entries } = await buildEntries(
    desk,
    schema,
    parseSetupLines(`/ch/1/name = Kick\n/ch/1/fdr = -oo\n/ch/1/col = 4\n/ch/1/eq/lf = 1k20\n/ch/2/mute = on`)
  );
  const results = await applyEntries(desk, entries);
  assert.deepEqual(
    results.map((r) => r.status),
    ["ok", "ok", "ok", "ok", "mismatch"]
  );
  assert.deepEqual(
    desk.sets.map((s) => [s.address, s.value, s.type]),
    [
      ["/ch/1/name", "Kick", "s"],
      ["/ch/1/fdr", -144, "f"],
      ["/ch/1/col", 3, "i"],
      ["/ch/1/eq/lf", 1200, "f"],
      ["/ch/2/mute", 1, "i"],
    ]
  );

  const store = new PlanStore();
  const plan = store.add(entries);
  const undo = undoLines(plan, results);
  assert.deepEqual(
    undo.map((l) => [l.path, l.value]),
    [
      ["/ch/2/mute", "0"],
      ["/ch/1/eq/lf", "80"],
      ["/ch/1/col", "1"],
      ["/ch/1/fdr", "-10"],
      ["/ch/1/name", '"Old"'],
    ]
  );
  desk.stuck.clear();
  const undone = await buildEntries(desk, schema, undo);
  await applyEntries(desk, undone.entries);
  assert.equal(desk.values.get("/ch/1/name"), "Old");
  assert.equal(desk.values.get("/ch/1/fdr"), -10);
  assert.equal(desk.values.get("/ch/1/col"), 0);
  assert.equal(desk.values.get("/ch/1/eq/lf"), 80);
});

test("drift check catches changes made on the desk after the preview", async () => {
  const desk = new FakeWing({ "/ch/1/fdr": -10 });
  const { entries } = await buildEntries(desk, schema, parseSetupLines("/ch/1/fdr = 0"));
  const plan = new PlanStore().add(entries);
  assert.deepEqual(await findDrift(desk, plan), []);
  desk.values.set("/ch/1/fdr", -3);
  assert.equal((await findDrift(desk, plan)).length, 1);
});

test("model leaves outside the dump are allowed when the desk answers, and sent as text", async () => {
  const desk = new FakeWing({ "/ch/1/dyn/thr": -20 });
  const strict = await buildEntries(desk, schema, parseSetupLines("/ch/1/nosuch/thing = -10"));
  assert.match(strict.errors[0]!.error, /not in the WING parameter list/);
  const typo = await buildEntries(desk, schema, parseSetupLines("/ch/1/dyn/thrx = -10"));
  assert.match(typo.errors[0]!.error, /desk did not answer/, "model-leaf candidates must answer the live read");
  desk.values.set("/ch/1/dyn/knee", "2");
  const loose = await buildEntries(desk, schema, parseSetupLines("/ch/1/dyn/knee = 3"));
  assert.equal(loose.errors.length, 0);
  const results = await applyEntries(desk, loose.entries);
  assert.deepEqual(desk.sets[0], { address: "/ch/1/dyn/knee", value: "3", type: "s" });
  assert.equal(results[0]!.status, "ok");
});

test("snapshots capture node data, save, diff and label by strip name", async () => {
  const desk = new FakeWing({ "/ch/1/name": "Kick", "/ch/1/fdr": -5, "/ch/1/send/3/on": 0, "/ch/2/name": "Snare", "/ch/2/mute": 0 });
  const dir = mkdtempSync(join(tmpdir(), "wing-snap-"));
  const first = await capture(desk, schema, ["/ch/1", "/ch/2"]);
  assert.equal(first.values.get("/ch/1/send/3/on"), "0");
  assert.deepEqual(first.fallbackNodes, []);
  saveSnapshot({ name: "before", takenAt: new Date(0).toISOString(), nodes: ["/ch/1", "/ch/2"], values: Object.fromEntries(first.values) }, dir);
  assert.equal(listSnapshots(dir)[0]!.name, "before");

  desk.values.set("/ch/1/fdr", -144);
  desk.values.set("/ch/2/mute", 1);
  const live = (await capture(desk, schema, ["/ch/1", "/ch/2"])).values;
  const diffs = diffValues(loadSnapshot("before", dir).values, live);
  assert.deepEqual(
    diffs.map((d) => [d.path, d.a, d.b]),
    [
      ["/ch/1/fdr", "-5.0", "-oo"],
      ["/ch/2/mute", "0", "1"],
    ]
  );
  const report = formatDiff(diffs, { a: "before", b: "live" }, namesFrom(live));
  assert.match(report, /\/ch\/1 "Kick"\n {2}fdr: -5.0 -> -oo/);
  assert.throws(() => loadSnapshot("missing", dir), /No snapshot/);
});

test("capture falls back to leaf reads when a node gives no node data", async () => {
  const desk = new FakeWing({ "/ch/3/mute": 1, "/ch/3/fdr": -2 });
  desk.getNodeData = async () => {
    throw new Error("timeout");
  };
  const report = await capture(desk, schema, ["/ch/3"]);
  assert.deepEqual(report.fallbackNodes, ["/ch/3"]);
  assert.equal(report.values.get("/ch/3/mute"), "1");
});

test("signal trace follows a channel from socket to sends and splits", async () => {
  const desk = new FakeWing({
    "/ch/5/name": "Snare",
    "/ch/5/mute": 0,
    "/ch/5/fdr": -3,
    "/ch/5/in/conn/grp": "A",
    "/ch/5/in/conn/in": 5,
    "/ch/5/in/set/altsrc": 0,
    "/ch/5/eq/on": 1,
    "/ch/5/eq/mdl": "STD",
    "/ch/5/main/1/on": 1,
    "/ch/5/main/1/lvl": 0,
    "/ch/5/main/1/pre": 0,
    "/ch/5/send/3/on": 1,
    "/ch/5/send/3/lvl": -8,
    "/ch/5/send/3/mode": "PRE",
    "/ch/5/send/4/on": 0,
    "/io/in/A/5/name": "SN TOP",
    "/io/in/A/5/g": 30,
    "/io/in/A/5/vph": 0,
    "/io/out/LCL/7/grp": "A",
    "/io/out/LCL/7/in": 5,
    "/io/out/LCL/8/grp": "BUS",
    "/io/out/LCL/8/in": 3,
    "/bus/3/name": "IEM Drums",
    "/bus/3/mute": 0,
  });
  const t = (await traceStrip(desk, schema, "ch", 5)) as Record<string, any>;
  assert.equal(t.name, "Snare");
  assert.equal(t.source.name, "SN TOP");
  assert.equal(t.source.gain_db, "30");
  assert.deepEqual(t.bus_sends, [{ bus: "bus/3", lvl: "-8.0", mode: "PRE" }]);
  assert.equal(t.to_mains.length, 1);
  assert.deepEqual(t.same_socket_outputs, ["LCL/7"]);

  const bus = (await traceStrip(desk, schema, "bus", 3)) as Record<string, any>;
  assert.deepEqual(
    bus.fed_by.map((f: any) => [f.from, f.mode]),
    [["ch/5", "PRE"]]
  );
  assert.deepEqual(bus.outputs_from_group, ["LCL/8 <- BUS 3"]);
});

test("OscClient.getNodeData sends ,s * and returns the reply string", async () => {
  const server = dgram.createSocket("udp4");
  await new Promise<void>((r) => server.bind(0, "127.0.0.1", r));
  server.on("message", (data, rinfo) => {
    const msg = decode(data);
    assert.deepEqual(msg.args, [{ type: "s", value: "*" }]);
    server.send(encode(msg.address, ["on=1,mdl=STD,"]), rinfo.port, rinfo.address);
  });
  const client = new OscClient({ host: "127.0.0.1", port: server.address().port, timeoutMs: 500 });
  try {
    assert.equal(await client.getNodeData("/ch/1/eq"), "on=1,mdl=STD,");
  } finally {
    client.close();
    server.close();
  }
});
