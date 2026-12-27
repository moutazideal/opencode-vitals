# Changelog

## Deprecated

OpenCode 2.6+ (Rust/Rune) renders Arabic RTL natively. This plugin is obsolete
there, deprecated on npm, and kept only for OpenCode 2.2–2.5. No further
releases are planned.

## [0.3.1] - 2026-12-08

### Fixed

- Lines that start with an English term and continue in Arabic — for example
  `ESP GPIO أي — للريلاي GPIO؟` — were laid out left-to-right because
  `dir="auto"` follows the first strong character. Direction is now chosen from
  the whole block: an Arabic first character wins, and a Latin-first block stays
  RTL when Arabic makes up a meaningful share of it or the block carries Arabic
  punctuation.
- List items now get their own direction, and `unicode-bidi: normal` lets that
  explicit direction win over the app's `plaintext` rule.
- Direction is re-evaluated as text streams in, not only when nodes are added.

## [0.3.0] - 2026-11-07

Arabic support only. This release is a rewrite, not a patch: the measuring
plugin is gone and the package now does one thing.

### Added

- Per-message Arabic direction. Message blocks are marked `dir="auto"`, so an
  Arabic paragraph reads and aligns right-to-left while an English paragraph
  beside it stays left-to-right.
- The prompt box follows the language being typed line by line.
- Code blocks, inline code, paths, diffs and shell output are isolated and stay
  left-to-right in every language.

### Changed

- The plugin now runs inside OpenCode's own window through the GUI plugin API
  (`./gui-experimental`). It contributes one stylesheet and one small DOM pass.
  There is no server, no extra window, no copied renderer and no launcher entry.

### Removed

- The session readout: turns, steps, streaming tok/s and the composer row.
- The local readout server, the renderer copy, `host.mjs` and the `.desktop`
  launcher entry.
- The installer, the update check, the selftest, the CLI, the old test suite and
  the old documentation.
- All runtime dependencies. The published package is four files and one code
  file (`gui-experimental.cjs`).

### Upgrade

- Install 0.3.0 and restart OpenCode once. The first start removes the launcher
  entry and renderer copy that version 0.2 wrote.
- If the old `turns`, `steps`, `tok/s` row is still visible, quit OpenCode
  completely and open it again; the running window was started by the old
  launcher.
