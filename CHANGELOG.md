# Changelog

All notable changes to `biomancy` are documented in this file.

## [0.1.0] - 2026-12-17

### Added

- Zero-dependency worker runtime (`biomancy` and `biomancy/member-slot`):
  - `createMemberSlot` with per-request leases (`acquire`/`release`), retirement `drained` promises, optimistic generation CAS fencing, and `compatibilityId` ABI checks.
  - Never-throwing `receiveMember` and channel-agnostic `createMemberReceiver` with sanitized error diagnostics (`MemberLoadRefused` for controlled refusals; unexpected error messages redacted).
  - `importModuleSource` for loading import-free ES module text via `data:` URLs.
- Optional Alchemy stack adapter (`biomancy/member-update`):
  - `MemberUpdate` (`Biomancy.MemberUpdate`), `memberUpdate`, and `memberUpdateProvider` with strict acknowledgement verification (`replaced` must advance generation by `+1`; contradictory `stale` acknowledgements are rejected and fence the handle).
- Cross-platform Bun + Node 22+ test suite, unused-code checks (`knip`), package packing verification (`check:pack`), and GitHub Actions CI & npm provenance publish workflows.
