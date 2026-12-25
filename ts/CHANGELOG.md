# Changelog

`@lesomnus/grpc-dgram` is the TypeScript port of gRPC-dgram. The wire
protocol it speaks is unversioned by design (`docs/PROTOCOL.md`, §10.6); a
package version is a cut of that text at one date, and a minor bump while the
major is 0 means the wire broke. Both ends of a channel must be deployed
together.

## 0.1.4 — 2026-12-25

Not a wire change.

- The Connect transport: the `ConnectError` of a failed call carries the
  status details the server sent, so `err.findDetails(BadRequestSchema)` finds
  them as it does over HTTP (#54). Until now they were only at
  `err.cause.details`, which still holds them.
- Doors: `sock.dial({ door: 'dev' })` opens a connection to a named door of the
  server, another `drpc.Server` that a Go program registers with
  `jsport.Gateway.Door`. A door the server does not have is refused, and the
  calls on that connection fail with `Unavailable`. The name rides the `serve`
  message as an optional field, and the type `ServeMessage` is exported for a
  page that posts one itself. A worker module older than this ignores the field
  and serves the default door, so deploy the page and the worker together. A Go
  program built against an older `jsport` still works; its named doors are all
  refused.
- `open()` puts `wasmExec` and `entryPoint` in the `start` message only when
  they are given; both mean something to a Go worker alone, and the shipped one
  has the same defaults (`/wasm_exec.js`, `drpcServe`), as it had before.
- The messages between the page and the worker are documented, for a worker
  that is not this package's: `docs/worker-protocol.md`.

## 0.1.3 — 2026-12-20

Not a wire change: a peer on 0.1.3 and one on 0.1.2 talk as before.

- `package.json` no longer says the whole package is free of side effects:
  `sideEffects` lists `./dist/wasm/worker.mjs`, the module an app's worker
  imports bare (`import '@lesomnus/grpc-dgram/wasm/worker'`) for what it does
  when evaluated (#52). With `"sideEffects": false`, a production build that
  tree-shakes (`vite build`) dropped that import, the built worker never
  answered `start`, and `open()` never settled; a dev server does not
  tree-shake and hid it. Every other module is still declared free of side
  effects, so an import of anything else that is not used is still dropped.
  An app that marked the worker module as having side effects in its bundler
  config to work around this can remove that.

## 0.1.2 — 2026-12-11

Not a wire change: a peer on 0.1.2 and one on 0.1.1 talk as before.

- The Connect transport: a streaming call's response — and the call's
  `onHeader` — is ready when the server's header frame arrives, not at the
  first message (#49). A server stream that sends its headers and then waits
  reports them at once. A stream with no header frame is ready at its first
  message or its end, as before, and an error before the header still fails
  the call with the header and trailer metadata; an error after it is thrown
  from the message stream, after `onHeader` has run.
- `ClientStream.started()` resolves when the response has begun — the header
  latched, a message waiting, or the end, whichever first — and consumes
  nothing; it says which (`'header' | 'message' | 'end'`).

## 0.1.1 — 2026-12-10

Not a wire change: a peer on 0.1.1 and one on 0.1.0 talk as before.

- The wasm bridge: `open(app, { argv, env })` starts the Go program with
  arguments and an environment, in a worker as well as with
  `{ worker: false }` — until now a program started in a worker could be given
  neither (#47). `argv` follows the program's name (`os.Args` is
  `['js', ...argv]`), `env` is laid over the runtime's own, and either one
  beside `go` is refused. They ride the page↔worker start message as two
  optional fields, absent when not given; a worker module older than this
  ignores them, so deploy the page and the worker together.
- A Go instance that fails before publishing its entry point now says why in
  the error's message, not only in its `cause`, which a worker cannot post.

## 0.1.0 — 2026-09-12

**Wire, breaking against 0.0.1** — a peer on 0.0.1 cannot talk to one on
0.1.0:

- `Metadata` is an ordered list of entries, `repeated Entry { key, values }`,
  emitted in ascending key order; a receiver merges a repeated key (§11).
- `Frame.conn_window` (field 18) advertises the connection window: the client
  on every OPEN, the server on every H and T. The assumed-then-raised window
  is gone, with everything that existed only for it (§4.2.1).
- The wire unit is spelled `Envelope`; the adapter seam is `EnvelopeSender`
  (`sendFrames`) beside `FrameHandler`, and batching is a seam, not a
  component (§4.1).
- Field 6 is unassigned and held for `ack`; a breaking generation of the wire
  sets flag bit 64 on the first frame of every call (§10.6).
- A proto `string` field that is not valid UTF-8 makes the envelope
  undecodable and dropped whole, as in the Go core (§5, §11).

**Behaviour**

- The per-peer connection window (`limits.maxPeerWindow`, §4.2.1): one ledger
  per peer, `sid = 0` grants, overrun fails only the offending call.
- A call RESET before the `Conn` has locked to a server incarnation refunds
  the connection credit its frames took (§4.2.1 *Sending*).
- Interceptors: `interceptors: [...]` on `ConnOptions` and `ServerOptions`,
  unary and stream, chained in gRPC's order.
- `ProtocolStats` and `Counters` (§14), so a browser client reports gaps.
- WebTransport datagrams: `@lesomnus/grpc-dgram/transport/webtransport`.
- The wasm bridge: `dial({ entryPoint })` for a second server in one
  instance, a per-dial `readyTimeoutMs`, and the timers a Go program leaves
  pending are cancelled when it exits.

## 0.0.1 — 2026-08-08

First publish. Deprecated on 2026-09-12: it speaks a wire that 0.1.0 broke.
