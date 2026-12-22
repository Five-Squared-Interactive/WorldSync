# Changelog

## 3.1.0

Rooms now let go of a visitor whose connection has died, so one frozen or
closed tab no longer holds a room for everyone else. Nothing in 3.0.0 is
removed. This code has been on this repository since 2026-12-07; this is
its first release on npm.

- The rendezvous: an attachment that has not answered one ping by the next
  is ended. A holder that does not answer a passed offer within 5 seconds
  (`answerTimeoutMs`) is let go, and the visitors waiting on it attach
  again, so the first of them holds the room. The ping interval
  (`DEFAULT_KEEPALIVE_MS`) is now 15 seconds, down from 30.
- The instance host: pings each member's connection every 15 seconds
  (`keepaliveMs`) and ends one that has not answered, which is its member
  leaving. A room held in a browser tab is not pinged; its members watch
  their own connections.
- `bin/load.mjs` and `bin/load-room.mjs`: a load test for a standing room.

## 3.0.0

The first public release of the redesigned engine. Not compatible with the
2.x generation, which it follows in number.

- The engine: sans-I/O, with a host-adapter seam (`src/host.ts`) and the
  authority, client, writer and snapshot modules.
- `hosts/instance` and `bin/instance.mjs`: an instance authority on a
  WebSocket server.
- `hosts/rendezvous` and `bin/rendezvous.mjs`: the rendezvous that
  introduces visitors to a peer authority.
- Peer mode: authority election, graceful hand-over and crash take-over,
  with snapshots served over the ops channel.
