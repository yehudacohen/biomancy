# In-process member replacement

Biomancy swaps one member inside a running worker while siblings and in-flight requests
keep running. The caller owns the worker process, the compiler or other verification,
the delivery channel and any fallback to replacing the process. Biomancy owns the slot,
loading and swapping, and the Alchemy resource that records the installed generation.
It starts no listener, worker, supervisor or Alchemy lifecycle of its own. Framework
adapters (for example `@applik8s/biomancy`) map a framework's seam onto these types.

## Worker side: `biomancy/member-slot`

This entry point has no Alchemy, Effect or framework dependency. `.` exports the same
module.

- `createMemberSlot({ compatibilityId, initial })` returns a `MemberSlot` with
  `snapshot`, `acquire` and `replace`. At request entry, `acquire` a lease and release
  it after all work using the handler settles. `replace` checks the expected artifact
  and generation, compatibility and owner currentness before loading, and checks again
  before switching. It returns `replaced` (with a drain promise for leases on the
  retired generation), `unchanged`, `stale` or `restart-required`. `stale` and
  `restart-required` carry a short `detail`. It rejects on invalid input, owner loss or
  a failed load. Restoring an earlier handler is another fenced replacement; it cannot
  undo external effects.
- `receiveMember(slot, replacement)` is `replace` that never throws. Any failure
  becomes `restart-required` (`process`) with a `detail`. A loader throws
  `MemberLoadRefused` to decline with its own message.
- `createMemberReceiver({ slots, load })` is the worker end of any delivery channel.
  `receive(delivery, isCurrent)` looks up the slot by member ID, loads through `load`
  and returns a `MemberUpdateResult` that is safe to send back over the channel.
- `importModuleSource(source)` imports an import-free ES module from its text through a
  `data:` URL.

The standalone host (`src/runtime/host.ts`) uses the same slots.

## Stack side: `biomancy/member-update`

`MemberUpdate` (`Biomancy.MemberUpdate`) is an Alchemy resource. Merge
`memberUpdateProvider(handles)` into the caller's existing stack providers and declare
`memberUpdate(id, request, { scope })` inside that stack. `handles.get(workerId)` is the
caller's live `MemberUpdateHandle` for one worker incarnation. A supplied scope must be
the caller's current scope, or the declaration fails before delivery. Without one, the
ambient stack scope is used.

Properties are a `MemberUpdateRequest`: worker and member IDs, the expected version,
the compatibility ID and a one-use reference to the verified artifact. Module bytes and
handles never enter properties or state. On reconcile the provider calls
`handle.deliver`, validates the result and records it as the resource output:

- `replaced` or `unchanged`: the installed artifact and generation;
- `stale` or `restart-required`: kept visible so the caller replaces the process, with
  a short `detail` when one is known.

A failed apply poisons the caller's stack, so every ordinary outcome is output, never
an error. A missing, busy or replaced handle, or an acknowledgement this request could
not have produced, becomes `restart-required` (`process`), and that handle is not used
again. Only invalid properties, interruption, scope closure and a rejected delivery (the
caller's loss of authority) fail the apply.

Repeating unchanged properties is a no-op, so state is not independent proof of the
live worker. The caller supplies a new incarnation ID after replacing the process.
Closing the scope joins dispatched deliveries. Deleting the resource only retires its
state row.
