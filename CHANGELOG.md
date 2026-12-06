# Changelog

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
