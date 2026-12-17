# Security Policy

## Scope & Threat Model

Biomancy's built-in `importModuleSource` loads ES module source text via `data:text/javascript;base64,...` inside the host JavaScript isolate. **Biomancy is not a sandbox** and assumes module artifacts delivered to a `MemberSlot` have already been compiled, verified, and authorized by the caller's control plane.

If you need to execute untrusted code, supply a custom `load` function backed by an isolated runtime (for example, a dedicated sandbox process or WebAssembly runtime).

Security-relevant guarantees Biomancy *does* uphold:

- Strict generation CAS fencing (`expected.generation + 1`) and `compatibilityId` verification before activating a replacement.
- Sanitized failure diagnostics: `receiveMember` and `createMemberReceiver` never echo arbitrary `error.message` values from unexpected exceptions into update acknowledgements.
- Strict acknowledgement validation and handle fencing in `biomancy/member-update`.

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately through GitHub Security Advisories:

https://github.com/yehudacohen/biomancy/security/advisories/new

Please do **not** open public GitHub issues for undisclosed security vulnerabilities. Include a clear description of the issue, reproduction steps, and affected version(s). We will acknowledge reports promptly and coordinate a fix before public disclosure.
