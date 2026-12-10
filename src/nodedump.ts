/**
 * Parser for WING node data: the string a node returns when sent "*".
 *
 * Each entry is `name=value,`. An entry in a child node first names the steps
 * from the previous entry's node: one leading `.` per step up, then `name.` per
 * step down. Example for /ch/1:
 *
 *   in.set.inv=0,trim=0.0,.conn.grp=A,in=1,..fdr=-oo,
 *
 * gives /ch/1/in/set/inv, /ch/1/in/set/trim, /ch/1/in/conn/grp,
 * /ch/1/in/conn/in and /ch/1/fdr. Values are the console's ascii text.
 *
 * Values are not escaped, so a name containing "," could be misread. The
 * parser only ends a value at a comma followed by something shaped like the
 * next key (`.`s, then `name.`s, then `name=`), which covers ordinary names.
 */

const KEY = /^(\.*)((?:[A-Za-z0-9_$]+\.)*)([A-Za-z0-9_$]+)=/;

export function parseNodeData(base: string, data: string): Map<string, string> {
  const out = new Map<string, string>();
  const root = base.replace(/\/$/, "");
  let at: string[] = [];
  let pos = 0;

  while (pos < data.length) {
    const rest = data.slice(pos);
    const key = KEY.exec(rest);
    if (!key) break;
    const up = key[1]!.length;
    const down = key[2] ? key[2].slice(0, -1).split(".") : [];
    const leaf = key[3]!;

    // Find where this value ends: the first comma followed by another key, or the end.
    let valueStart = pos + key[0].length;
    let end = data.length;
    let search = valueStart;
    while (search < data.length) {
      const comma = data.indexOf(",", search);
      if (comma === -1) break;
      const after = data.slice(comma + 1);
      if (after === "" || KEY.test(after)) {
        end = comma;
        break;
      }
      search = comma + 1;
    }
    const value = data.slice(valueStart, end);

    const steps = at.slice(0, Math.max(0, at.length - up)).concat(down);
    out.set([root, ...steps, leaf].join("/"), value);
    at = steps;
    pos = end + 1;
  }
  return out;
}
