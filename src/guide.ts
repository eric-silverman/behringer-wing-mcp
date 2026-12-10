/** The glossary resource and the setup_from_rider prompt. */

export const GLOSSARY = `# WING setup glossary

## Workflow
1. Read before writing: list_strips, signal_trace, parameters_list, osc_get.
2. Take a safety snapshot: desk_snapshot name="before <gig>".
3. Write the setup as lines and call setup_preview. Fix any errors it reports.
4. Show the operator the preview. Call setup_apply only after they agree.
5. setup_apply reads every value back and returns an undo plan id.
6. When the setup is right, take another snapshot (desk_snapshot name="<gig> setup")
   and remind the operator to save a scene/show on the console itself.

## Setup line syntax
One change per line: \`<path> = <value>\`. \`#\` starts a comment.
Paths may use \`{1..8}\` ranges and \`{1,3,5}\` lists.
- Levels: dB numbers, \`-oo\` for off. Faders and send levels go to +10 dB.
- On/off: 1/0, on/off, true/false.
- Choices: the item name (\`A\`, \`PRE\`, \`STD\`) or its long label.
- Text: plain or quoted. Names are 16 characters max.
- Frequencies: Hz numbers, or the console's \`1k20\` notation.

Lines run in order, so set a model (\`eq/mdl\`, \`dyn/mdl\`) before its parameters,
and a mode (\`in/set/dlymode\`) before its amount.

## Paths (no zero padding: /ch/1, not /ch/01)
Strips: /ch/1-40, /aux/1-8, /bus/1-16, /main/1-4, /mtx/1-8, /dca/1-16.
Under a strip:
- name, col (1-12), icon, mute, fdr, pan, wid, tags
- in/conn/grp, in/conn/in          input source group and number
- in/conn/altgrp, in/conn/altin    alternate source; in/set/altsrc switches to it
- in/set/trim, in/set/inv, in/set/dly, in/set/dlyon
- flt/lc, flt/lcf, flt/hc, flt/hcf (low/high cut)
- gate/on, gate/mdl, eq/on, eq/mdl, dyn/on, dyn/mdl, then model leaves
- main/1-4/on, lvl, pre            sends to the mains
- send/1-16/on, lvl, mode (PRE|POST|GRP), pan   sends to buses (ch, aux)
Input groups (in/conn/grp): OFF, LCL (local), AUX, A/B/C (AES50), SC (StageConnect),
USB, CRD (card), MOD, PLAY, AES, USR, OSC, BUS, MAIN, MTX.
Sockets: /io/in/<group>/<n>/name, g (preamp gain), vph (phantom), mute, mode.
Outputs: /io/out/<group>/<n>/grp and /in pick what feeds each physical output.

## Recipes
- Patch a channel: /ch/5/in/conn/grp = A, /ch/5/in/conn/in = 5.
- Name and colour: /ch/5/name = "Snare", /ch/5/col = 3.
- Monitor (IEM) mix on bus 3, pre-fader:
  /ch/{1..16}/send/3/mode = PRE, /ch/{1..16}/send/3/on = 1, then levels.
- Separate EQ for monitors: patch a second channel to the same source
  (same in/conn/grp and in/conn/in), EQ it for the monitor mix, send only it
  to the monitor buses, and leave it off the mains.
- Phantom power: /io/in/LCL/1/vph = 1. Confirm with the operator first:
  phantom on the wrong socket can damage ribbon mics and some gear.

## Safety
- Never send phantom power, mute changes on mains, or main fader moves during a
  show without the operator asking for that exact change.
- osc_set writes one value immediately and skips preview; prefer setup_preview.
- Snapshots are files on this computer, not console scenes.
`;

export function riderPrompt(rider: string, notes?: string): string {
  return `You are setting up a Behringer WING for a show from the rider below. Read the
wing://glossary resource first.

1. Read the desk: list_strips, and signal_trace on any channel you plan to reuse.
2. Take a snapshot named "before rider setup" with desk_snapshot.
3. Map the rider to the desk. For each input decide channel, source
   (in/conn/grp + in/conn/in), name, colour, phantom (only when the rider asks
   for a condenser or DI that needs it), low cut, and pan. For each monitor
   mix decide the bus, pre-fader sends, and its output. Ask the operator about
   anything the rider leaves open, such as which stage box group (A, B, C, SC or
   LCL) carries which inputs.
4. Write all changes as setup lines and call setup_preview. Fix errors.
5. Show the operator a short table of the plan (channel, name, source, extras)
   and the preview's change count. Wait for a clear yes before setup_apply.
6. After setup_apply, report anything that did not stick, and keep the undo
   plan id handy. Take a snapshot named after the show, and remind the operator
   to store a scene on the console.

Rider:
${rider}
${notes ? `\nOperator notes:\n${notes}\n` : ""}`;
}
