# WING parameter definitions

The setup tools check every path and value against these files before anything
is sent to the console.

| File | What it is |
| --- | --- |
| `wing-definitions.jsonl.gz` | Every WING OSC path with its type, range, enum items and read-only flag (gzipped JSON Lines; first line is a header). |
| `overlay.json` | Hand-kept corrections to the dump, each with a note on where it was confirmed. |
| `model-leaves.json` | Leaves of the default plugin models (STD EQ bands on ch/aux/bus, GATE, COMP threshold) that the dump leaves out. Ranges follow the overlay's console-probed `/main` EQ entries and the typed tools' clamps. Only added where the other two files have no definition. |

Format of a definition line: `path`, `type` (`node`, `linear`, `log`, `fader`,
`integer`, `enum`, `floatEnum`, `string`), and as they apply `min`, `max`,
`steps` (positions from min to max inclusive), `items`, `labels`, `maxLength`,
`unit`, `readOnly`.

## Where it comes from

`wing-definitions.jsonl.gz` and `overlay.json` are copied unchanged (the first
one gzipped) from the `schema/` folder of
[bitfocus/companion-module-behringer-wing](https://github.com/bitfocus/companion-module-behringer-wing),
MIT License, Copyright (c) 2022 Bitfocus AS - Open Source.

That project derives `wing-definitions.jsonl` from the parameter map in
[libwing](https://github.com/dannyfiresnake/libwing) 1.0.6 by dannyfiresnake
(generated from a WING Compact on firmware 3.0.5). The libwing crate ships the
Apache License 2.0 as its `LICENSE` file while its `Cargo.toml` declares MIT.

To refresh: copy `schema/wing-definitions.jsonl` and `schema/overlay.json` from
a newer Companion module checkout, then `gzip -9` the first one.

Leaves that only exist under a non-default plugin model are not listed. The
setup tools still accept them when the desk answers a read of that path; they
are sent as the console's text and their range is not checked.
