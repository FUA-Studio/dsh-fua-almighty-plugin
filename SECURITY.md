# Security

FUA is local-only. It makes no network requests and has zero runtime dependencies.

- All data is written under the session workspace's `.dsh-fua/` directory.
- Memory, checkpoints, spill files and budget state never leave the machine.
- Tool outputs are compacted only after the downstream hook returns; non-text blocks, `value` and `additionalContexts` are preserved.
- Every hook is wrapped in `try/catch`; a FUA failure falls back to the original result.

Report a vulnerability privately via GitHub Security Advisories, or open an issue without sensitive details.
