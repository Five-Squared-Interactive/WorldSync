# @fivesqd/worldsync

The WorldSync engine, and the two processes that run it.

The protocol document is the product: `specs/worldsync/worldsync-protocol.md`
is what a stranger implements, and this package is one implementation of it.
The engine (`src/`) is sans-I/O — it owns no sockets, no timers it did not have
injected, no storage — and a lint test keeps it that way. Everything
platform-aware sits on the far side of the host-adapter seam (`src/host.ts`),
in `hosts/`, and in the two bins that give those hosts a process.

## Modes, and which process serves them

A session runs in one of the protocol's modes, named by where the authority
sits (§4.2). The engine is one artifact for all of them; a mode is a host
adapter plus a deployment choice, never a build flavour.

| mode | the authority is | this package provides |
|---|---|---|
| **peer-authority** | the first visitor's browser tab | `hosts/rendezvous.ts` + `bin/rendezvous.mjs` — introduces visitors to that tab and gets out of the way |
| **instance-authority** (the server mode) | a long-lived process | `hosts/instance.ts` + `bin/instance.mjs` — the engine on a plain WebSocket server, in memory |
| endpoint-authority | a deployed function with a small state store | the host contract; no template yet |

The same code is the authority in both modes that exist: when a rendezvous
tells a tab "nobody holds this room", the tab runs `createInstanceHost`
in-browser. A world picks a mode by editing one line — the
`<synchronization-service>` it declares — and a visitor's client cannot tell
which it reached.

## The two bins

```bash
pnpm --filter @fivesqd/worldsync build      # the bins import from dist/

node bin/rendezvous.mjs --port 8791
node bin/instance.mjs   --port 8790 --session my-room \
                        --snapshot-from https://…/index.veml \
                        [--advertise wss://sync.example.com/]
```

Each prints the `<synchronization-service …/>` line a world declares.
`--advertise` is for a process behind a container or TLS: the bind address is
not the one visitors reach, and the printed line is what an operator copies,
so it carries the advertised address instead. `ws` is an optional peer
dependency — the bins are the only place it is imported.

Both run from one image, built from the `Dockerfile` here — two stages,
compile then ship `dist/`, `bin/` and `ws` — so a box needs Docker and nothing
else, and which process runs is the container's command. Both need TLS in
front of them.

## Private rooms

A rendezvous can keep some rooms for the people a world lets in
(protocol §4.2.1, *Admit*). Start it with a prefix and an address to ask:

```bash
node bin/rendezvous.mjs --port 8791 --private-prefix private. \
                        --admit-url http://127.0.0.1:8080/room-admit
```

Before it introduces anyone to a room whose name starts with the prefix, it
POSTs `{ "session": …, "credential": … }` to that address. A `204` admits;
anything else, a failure, or no answer in five seconds refuses, with
`session/deny UNAUTHENTICATED`. Other rooms are introduced as before, without
asking.

A member of a private room stays attached to the rendezvous while it is in the
room (*Staying admitted*). Every `--readmit-seconds` (default 60) the
rendezvous asks about each member again, with `"present": true` in the body,
so the host can judge a credential that has aged since it was handed out. A
member refused then is denied and closed, and the room's holder is sent
`rendezvous/leave { member }` and removes them. When the holder itself is
refused, every other member is told and the room re-forms without it. So a
person taken off a world's list is out of its room within one interval.

The credential is whatever the world's host hands out. The shell fetches it
from the path the page names in `<veml-world room-ticket="…">` (same origin
only), afresh before every join and re-attach, and sends it in its hello.
`examples/private-room/host.mjs` is a whole host for such a world, with no
dependencies: a sign-in, ten-minute signed tickets, and the admission check,
which looks at the allow-list again so someone taken off it is not let back in
on a ticket they still hold. Its header says how to run it beside the
rendezvous, and what to replace (its sign-in is HTTP Basic, for the example's
sake).

## What is not here

Persistence across restarts (checkpoints to durable state, #227); authority
election and host migration when a holder leaves (#277); the endpoint host's
state-store binding. Five Squared runs no authority at any tier — only a
default rendezvous as an amenity (protocol §6); an instance is yours to run.

## Tests

`pnpm --filter @fivesqd/worldsync test` runs the engine's suites, both hosts
over structural fakes and over real `ws` sockets, and the bins as processes.
The imported WorldSync 2.0 suite under `legacy/` is evidence, never a
dependency — see `MIGRATION.md`.
