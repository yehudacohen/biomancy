# Contributing to Biomancy

Thank you for your interest in contributing to Biomancy.

## Prerequisites

- [Bun](https://bun.sh) 1.3+
- [Node.js](https://nodejs.org) 22+

## Development Setup

```bash
bun install --frozen-lockfile
```

## Running Checks

Before opening a pull request, make sure all checks pass locally:

```bash
bun run test
bun run check:unused
bun run check:pack
```

## Design Principles

- **Zero runtime dependencies on `biomancy` / `biomancy/member-slot`.** Keep the worker primitive small, self-contained, and runnable in plain Node 22+ and Bun 1.3+.
- **Fail closed on ambiguity.** Stale generations, incompatible contracts, and invalid acknowledgements must never silently overwrite live handlers.
- **No-throw update receivers.** `receiveMember` and `createMemberReceiver(...).receive` return structured `MemberReplacementResult` / `MemberUpdateResult` values rather than throwing, and never leak unexpected `error.message` strings into acknowledgements.
- **Add regression tests for every bug fix or contract change.**

## License

By contributing to Biomancy, you agree that your contributions will be licensed under the [Apache License, Version 2.0](LICENSE).
