# Changelog

## 0.2.1 — 2026-12-13

- Raise the default session budget from ¥0.20 to ¥5.00.
- Move the default warning line to the cap (`budgetWarnRatio: 1.0`), so the alert fires at ¥5.00.
- Refresh README, cover, release notes, and the Xiaohongshu video for the new defaults.

## 0.2.0 — 2026-12-13

- Launch release: bilingual-grade README, banner, CI, GitHub release packaging.
- Add `maxSpillFiles` (default 200) so compacted full outputs cannot grow disk usage without bound.
- Add regression test for spill retention.
- Package description/keywords updated for discovery; version bumped for the public release.

## 0.1.1 — 2026-12-13

- Resolve relative `memoryDir` from `session.header.cwd` instead of the DSH server process cwd.
- Reset per-session caches when the workspace changes, preventing memory/cost leakage across projects.
- Add cross-workspace regression test.

## 0.1.0 — 2026-12-13

- Initial release: tool-output compaction with spill files, identical-output dedupe, project memory, checkpoints, evidence-gated `verify`, CNY budget guard, optional hard stop and read-before-edit.
