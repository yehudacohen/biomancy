<h1 align="center">
  <img src="./brand/light/color/biomancy-logo-light.svg#gh-light-mode-only" alt="Biomancy" width="520">
  <img src="./brand/dark/color/biomancy-logo-dark.svg#gh-dark-mode-only" alt="Biomancy" width="520">
</h1>

<p align="center"><strong>Update a running application, one function at a time.</strong></p>

Replace a handler without restarting the process. In-flight requests finish on the version they started with. New requests use the replacement immediately. If two writers race, only one can install the next generation.

## Why

> *"What if we could turn a program itself into metadata, allowing dozens of agents to work on it in parallel and stream verified changes directly into the runtime?"*

Imagine a checkout server with separate functions for pricing, inventory, and shipping. You want to change how it calculates prices while customers are checking out. Restarting the server would also interrupt unrelated work and discard warm caches.

With Biomancy, you choose which functions can change. Your application supplies the new code. Biomancy switches the chosen function in the running process and keeps track of requests that still need the old version.

## Install

```bash
bun add biomancy
# or
npm install biomancy
```

`biomancy` (and `biomancy/member-slot`) has **zero runtime dependencies** and runs on **Node 22+** and **Bun 1.3+**.

## How it works

A **member** is one part of your application you want to update independently, such as the pricing function. A **`MemberSlot`** is the object your server keeps for that function. You create the slot once. Each request asks it for the current function instead of calling a fixed import.

Suppose the current price is $100 and you change it to $85.

1. **A request starts.** Calling `pricing.acquire()` gives it a **lease**. The lease holds a **snapshot** of the function and its version. This request will still see $100.
2. **An update arrives.** `receiveMember` checks which version the update expects, loads the new function, then checks again before switching. The slot advances from **generation** 1 to 2. A generation is a counter that goes up with each successful replacement.
3. **Another request starts.** It acquires the new function and sees $85, even if the first request is still running.
4. **The first request finishes.** It releases its lease. When all leases on generation 1 have been released, the update’s `drained` promise resolves. You can now clean up resources used only by that generation.

### Try a swap

Save this as `swap.ts` and run `bun swap.ts`. The first request deliberately waits until after the update to call its function.

```ts
import { createMemberSlot, receiveMember } from 'biomancy';

// The slot holds a function that returns a price. An update supplies a new price.
const pricing = createMemberSlot<() => number, { price: number }>({
  compatibilityId: 'pricing/v1',
  initial: { artifactId: 'regular', generation: 1, handler: () => 100 },
});

const first = pricing.acquire();
const update = await receiveMember(pricing, {
  // Only install the sale if the regular price is still current.
  expected: { artifactId: 'regular', generation: 1 },
  candidate: {
    artifactId: 'sale',
    compatibilityId: 'pricing/v1',
    dependencyClosure: { price: 85 },
  },
  load: ({ price }) => () => price,
  isCurrent: () => true, // This local example has a single owner.
});

try {
  if (update.kind !== 'replaced') throw new Error(update.kind);
  const second = pricing.acquire();
  try {
    console.log(first.snapshot.handler());  // 100
    console.log(second.snapshot.handler()); // 85
  } finally {
    second.release();
  }
} finally {
  first.release();
}

// Waiting here is safe because we released the old lease above.
await update.drained;
```

### What the update fields mean

| Field | What it tells Biomancy |
| --- | --- |
| `expected` | Which version you intend to replace. An update based on an older version is **stale**. |
| `artifactId` | Which implementation this is. Give changed code or data a new ID. Restoring an earlier implementation reuses its ID but gets a new generation. |
| `compatibilityId` | Which calling contract the function supports. Your application assigns this ID. Change it when callers must change too. |
| `candidate.dependencyClosure` | Everything your loader needs to build the replacement. Here it’s a price. In the HTTP example it’s module source. |
| `load` | How to turn those inputs into a callable function. |
| `isCurrent` | Whether the caller still has permission to update this worker. Biomancy calls this synchronous check before loading and again before switching. |

## Live HTTP example

This time the slot holds an HTTP handler. Save this example as `pricing.ts` and run `bun pricing.ts`. It starts a local server, requests the same route before and after the swap, then shuts down. You should see the price change from `$100` to `$85`.

The example uses a trusted module literal and a single local owner. For a real update channel, [verify the artifact and check ownership](#security--trusted-module-loading).

```ts
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createMemberSlot, importModuleSource, receiveMember } from 'biomancy';

// The handler takes a URL and returns the response body.
type RouteHandler = (url: string) => Promise<string>;

const pricing = createMemberSlot<RouteHandler, { module: string }>({
  compatibilityId: 'pricing/v1',
  initial: {
    artifactId: 'pricing-v1',
    generation: 1,
    handler: async (url) => `gen-1 price for ${url}: $100`,
  },
});

const server = createServer(async (req, res) => {
  // Keep the same handler for the entire request, including across awaits.
  const lease = pricing.acquire();
  try {
    const body = await lease.snapshot.handler(req.url ?? '/');
    res.writeHead(200, { 'content-type': 'text/plain' }).end(body);
  } finally {
    // Release the lease even if the handler fails.
    lease.release();
  }
});

server.listen(0, '127.0.0.1');
try {
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
  const url = `http://127.0.0.1:${address.port}/pricing`;
  console.log(await (await fetch(url)).text());

  const outcome = await receiveMember(pricing, {
    expected: { artifactId: 'pricing-v1', generation: 1 },
    candidate: {
      artifactId: 'pricing-v2',
      compatibilityId: 'pricing/v1',
      dependencyClosure: {
        module: 'export default async (url) => `gen-2 price for ${url}: $85`;',
      },
    },
    // Turn the trusted module’s default export into the next handler.
    load: async ({ module }) => (await importModuleSource(module)).default as RouteHandler,
    isCurrent: () => true,
  });

  if (outcome.kind !== 'replaced') throw new Error(outcome.kind);
  console.log(await (await fetch(url)).text());
  await outcome.drained;
} finally {
  server.close();
}
```

## What happens when two updates race?

A **writer** is the caller proposing an update. If two writers both expect generation 1, the first to install its function advances the slot to generation 2. The second gets `stale`. This version check is called **fencing**.

An update that arrives late skips loading, as shown below. If both updates start together, both loaders can run before either installs a function. Keep loaders free of irreversible side effects.

```mermaid
sequenceDiagram
    participant R1 as Request 1
    participant Slot as MemberSlot (pricing)
    participant A as Writer A
    participant R2 as Request 2
    participant B as Writer B

    R1->>Slot: acquire() -> lease [gen 1]
    A->>Slot: receiveMember(expect gen 1 -> gen 2)
    Slot-->>A: replaced { gen 2, drained }
    R2->>Slot: acquire() -> lease [gen 2]
    R2->>Slot: release() [gen 2]
    B->>Slot: receiveMember(expect gen 1 -> gen 2b)
    Slot-->>B: stale { current: gen 2 } (loader never runs)
    R1->>Slot: release() [gen 1]
    Note over Slot: gen-1 leases hit 0 -> drained resolves
```

Run this example independently with a fresh slot.

```ts
import { createMemberSlot, receiveMember } from 'biomancy';

const pricing = createMemberSlot<() => number, { price: number }>({
  compatibilityId: 'pricing/v1',
  initial: { artifactId: 'pricing-v1', generation: 1, handler: () => 100 },
});

const update = (artifactId: string, price: number) =>
  receiveMember(pricing, {
    expected: { artifactId: 'pricing-v1', generation: 1 },
    candidate: { artifactId, compatibilityId: 'pricing/v1', dependencyClosure: { price } },
    load: ({ price }) => () => price,
    isCurrent: () => true,
  });

// Both writers start from generation 1. Only one can advance the slot.
const results = await Promise.all([update('pricing-a', 85), update('pricing-b', 90)]);
console.log(results.map(result => result.kind)); // One replaced, one stale
console.log(pricing.snapshot().generation); // 2
```

## API Reference & Failure Modes

### Entrypoints

| Entrypoint | Runtime Dependencies | Exports |
| --- | --- | --- |
| `biomancy` / `biomancy/member-slot` | None | `createMemberSlot`, `receiveMember`, `createMemberReceiver`, `importModuleSource`, `MemberLoadRefused` |
| `biomancy/member-update` | Optional peers: `alchemy`, `effect` | `MemberUpdate`, `memberUpdate`, `memberUpdateProvider` |

### Outcomes

Every call to `receiveMember` and `createMemberReceiver(...).receive` resolves to a plain, structured outcome and never throws:

| `kind` | `reason` | Meaning | Caller Action |
| --- | --- | --- | --- |
| `replaced` | — | Slot atomically advanced to `expected.generation + 1`. | Wait on `drained` (worker-side) if you need to retire resources from the prior generation. |
| `unchanged` | — | Slot already holds the requested `artifactId` at `expected.generation`. | No-op; delivery is idempotent. |
| `stale` | — | Worker is at a different `artifactId` or `generation` than `expected`. The loader may already have run. | Refresh your observed generation and reconcile before retrying. |
| `restart-required` | `compatibility` | The replacement and slot declare different calling contracts. | Fall back to replacing the worker process. |
| `restart-required` | `process` | Member missing, channel no longer current, loader refused (`MemberLoadRefused`), or unexpected load error. | Log `detail` (redacted for unexpected errors) and replace the worker process. |

See [docs/member-replacement.md](docs/member-replacement.md) for the complete wire contract and stack-side `Biomancy.MemberUpdate` semantics.

## Security & Trusted Module Loading

`importModuleSource(source)` loads import-free ES module source text via `data:text/javascript;base64,...` directly inside the host JavaScript isolate. **Biomancy is not a sandbox.**

The caller owns:

1. **Compilation & verification** — compiling TypeScript/bundles and verifying artifact integrity and `compatibilityId` before delivery.
2. **Authentication & authorization** — authenticating the update channel and supplying an accurate `isCurrent()` lease check.
3. **Isolation (if untrusted code)** — pairing `MemberSlot` with a custom `load` function (such as a sandboxed worker isolate or WebAssembly runtime) whenever executing untrusted modules.
4. **Process-restart fallback** — replacing the worker process whenever Biomancy returns `restart-required`.

For unexpected loader exceptions, `receiveMember` and `createMemberReceiver` intentionally suppress `error.message` and return only a standardized diagnostic (e.g. `load failed: TypeError`) to keep unexpected error messages out of acknowledgements. Only explicit `MemberLoadRefused` errors expose their message in `detail`.

## Framework Integration

Biomancy is framework-agnostic: it owns the slot, loading, and fenced swap while your framework owns compilation, delivery, and process fallback. [Applik8s](https://applik8s.dev) integrates Biomancy via `@applik8s/biomancy`.

## Local Verification

```bash
bun install --frozen-lockfile
bun run test
bun run check:unused
bun run check:pack
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
