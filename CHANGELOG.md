# Changelog

## 1.0.0 — 2026-11-30

First public release.

- Right-edge floating pill, expand/collapse panel, select-to-explain bubble, Alt+W / Esc shortcuts.
- Per-word persistent store (`~/.dsh/dsh-word-lens/store.json`) with atomic writes, corrupt-file backup and a 2,000-entry cap.
- Host routes under `/_dsh/word-lens` for list/explain/delete/client-ready.
- Host uses the profile's `llm` service with provider/model auto-detection; reasoning is disabled only on DeepSeek models, with a retry without it if an endpoint rejects the option.
- Public package metadata, README, LICENSE (MIT) and bundle patch for market/CLI installation.

Internal pre-release history: 1.0.1–1.0.2 (development iterations, not published).
