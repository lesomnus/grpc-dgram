# Transports

The core of gRPC-dgram never touches a socket. It emits and consumes
`Frame`s; an **adapter** turns those into whatever the channel carries, and
tells the core one thing about that channel: whether it loses, duplicates or
reorders messages. Everything else the protocol does follows from that answer
([unreliable-mode.md](./unreliable-mode.md),
[reliable-mode.md](./reliable-mode.md)).

This page is for two readers: someone choosing an adapter, and someone writing
one. The normative contract is [PROTOCOL.md](./PROTOCOL.md) §3–§4.

## What ships

| adapter | channel | mode | client | server |
|---|---|---|---|---|
| [`transport/udp`](../transport/udp) | UDP socket | unreliable | `udp.New(conn)` | `udp.NewGateway(pc)` + `Serve` |
| [`transport/gorilla`](../transport/gorilla) | WebSocket | reliable | `gorilla.New(wsc)` | `gorilla.NewGateway()` + `ServePeer` |
| [`transport/pion`](../transport/pion) | WebRTC DataChannel | derived per channel | `pion.New(dc)` | `pion.NewGateway()` + `Bind` + `ServePeer` |
| [`transport/jsport`](../transport/jsport) | JS message port (`js/wasm`) | reliable | `jsport.New(port)` | `jsport.NewGateway()` + `Serve` |
| [`transport/webtransport`](../transport/webtransport) | WebTransport datagrams (HTTP/3) | unreliable | `webtransport.New(sess)` | `webtransport.NewGateway()` + `ServePeer` |
| [`ts/…/node-udp`](../ts/src/transport/node-udp) | UDP (Node) | unreliable | `new UdpTransport(...)`, `dialUdp` → `Conn` | `listenUdp` → `UdpGateway` + `serve` |
| [`ts/…/websocket`](../ts/src/transport/websocket) | WebSocket | reliable | `new WebSocketTransport(ws)`, `dialWebSocket` → `Conn` | `new WebSocketGateway()` + `bind` + `servePeer` |
| [`ts/…/webrtc`](../ts/src/transport/webrtc) | WebRTC DataChannel | derived per channel | `new DataChannelTransport(dc)` | `new DataChannelGateway()` + `bind` + `servePeer` |
| [`ts/…/port`](../ts/src/transport/port) | JS message port | reliable | `new PortTransport(port)`, `dialWorker` → `Conn` | `new PortGateway()` + `bind` + `servePeer` |
| [`ts/…/webtransport`](../ts/src/transport/webtransport) | WebTransport datagrams (browser) | unreliable | `new WebTransportDatagramTransport(wt)`, `dialWebTransport` → `Conn` | — (Go only: Node has no `WebTransport`) |

Two things under `ts/src/transport/` are **not** transports, despite living
there: [`protobuf-es`](../ts/src/transport/protobuf-es) derives method
descriptors from generated code, and [`connect`](../ts/src/transport/connect)
turns a `Conn` into a Connect-ES `Transport` so `createClient` works. They are
bindings; they sit next to the adapters because they are the same kind of
optional, dependency-carrying edge.

`transport/jsport` and `ts/…/port` are one channel seen from both sides. A
**message port** is anything with `postMessage` and a `message` event — either
end of a `MessageChannel`, a `Worker`, a worker's own global scope — and the
two adapters carry the WebSocket wire on it byte for byte, so a Go server
compiled to `js/wasm` and running *in the browser* is a peer like any other.
That is the deployment they exist for;
[`examples/browser-wasm`](../examples/browser-wasm) is it, running.

For that one pairing the wiring is two lines a side. `gw.Serve(ctx, srv)`
publishes a JS entry point — the publish being the readiness signal — and
serves every port handed to it; [`open('/app.wasm')`](../ts/src/wasm) on the
page starts the instance in the worker that entry ships, waits for that publish
and hands back a sock, and `sock.dial()` is one connection over a channel it
makes itself. One instance serves as many as it is given ports, each its own
peer (§6.4), so a second `dial()` is the next one — and one instance may run
more than one `drpc.Server`, each `Serve`d under a name of its own
(`jsport.WithEntryPoint`) and reached by `sock.dial({ entryPoint })`, so a
second registry costs a name rather than a second module. A gateway may also
have named doors, the same handlers behind other interceptors
(`Gateway.Door`, `sock.dial({ door })`), and a worker that is not Go can answer
the same page: [the worker protocol](./worker-protocol.md). A `Worker` already running a server of its own
needs no `open` — there is nothing to bring into existence — so it is
`dialWorker(worker)`; an iframe or a second TS endpoint, where you hold the
port yourself, is the manual path below, unchanged.

`transport/webtransport` and `ts/…/webtransport` are the browser's datagram
path. A page reaches a Go server with a URL and nothing else — no offer/answer,
no ICE, no signaling server — and gets the unreliable mode the protocol is
designed around, which WebSocket cannot give it. Only the session's datagram
side is used, one marshaled `Envelope` per datagram; a reliable channel over
one of the session's streams is the possible second step
([TODO.md](./TODO.md#4-smaller-unowned)). The wire is HTTP/3 over QUIC, hence
always TLS: `https://` only, a certificate on the server — a browser accepts a
self-signed one through `serverCertificateHashes`, under limits (ECDSA P-256,
validity under two weeks, no pooling) the two READMEs spell out. The server
side is Go only in this step: Node has no `WebTransport`, so the TS adapter is
a client, and a Go↔TS conformance run on this channel waits on a runtime that
has one ([typescript.md](./typescript.md#how-interoperability-is-kept-honest)).

`transport/udp` and `transport/jsport` are part of the core Go module (stdlib
only — `jsport` needs nothing but `syscall/js`, and being `//go:build js &&
wasm` it is silently skipped by `go build ./...` on every other GOOS).
`gorilla`, `pion` and `webtransport` are separate modules, so importing the core
never pulls their dependencies.

## The four ways in

Every entry point above is one of four cases, and the verb in its name says
which:

| what you have | the way in | what you get |
|---|---|---|
| **the channel already** — a `net.Conn`, a `*websocket.Conn`, a `*webtransport.Session`, an `RTCDataChannel`, a `MessagePort` | wrap it: `new XTransport(ch)` in TS, `xxx.New(ch)` in Go | a transport, which you hand to `new Conn(tx, opts)` / `drpc.NewConn(tx, …)` |
| **a target, and want the library to make the channel** | `dial…(target, opts?)` — `dialUdp`, `dialWebSocket`, `dialWebTransport`, `dialWorker` | a **`Conn`**, ready to call |
| **a program, and no peer yet** | `open(app)` → a `Sock`, then `sock.dial(opts?)` | a **`Conn`** per `dial` |
| **the serving side** | a `Gateway` — `listen…` where the library opens the socket, then `Serve` when the gateway owns the whole endpoint, or `Bind` + `ServePeer` per channel handed in from outside | frames delivered to your `Server` |

`dial…` returns a `Conn` for the reason `net.Dial` returns a `net.Conn`: a
caller who named a target wants the endpoint to make calls on, not the plumbing
under it. The first row is the explicit path and stays for everything else —
you brought the socket, you need constructor options the one-liner does not
expose, or you need the transport object itself (a test tapping what goes on
the wire). Options are one bag either way: `ConnOptions` and an adapter's own
options share no key, so `dialWebSocket(url, { keepaliveIntervalMs: 5000,
defaultCallOptions: {…} })` is unambiguous, and each key is read by whichever
half owns it.

`open` and `dial` are deliberately different verbs. `open` brings a peer into
existence — `open('/app.wasm')` fetches a program, instantiates it, and waits
for it to say it can serve — and hands back a `Sock`, not a `Conn`, because
there is still nothing connected; `dial` reaches a peer that already exists.
`Sock` and not `Server` for the mirror reason: this side is the client, and
what it names is the thing it dials into.

Go has no `dial…` at all, and that is consistent rather than a gap: a Go
caller always already holds the channel — `net.Dial`, `websocket.Dialer`, a
`*webtransport.Session` from `Transport.Dial` or `Server.Upgrade`, a
`*webrtc.DataChannel`, a `js.Value` port — so the first row is the only one it
needs.

The three server verbs are three different jobs, not an inconsistency. `Serve`
is for a gateway that owns the whole endpoint (a UDP socket, the js entry
point) and serves everything arriving on it. `ServePeer` is for one channel
handed in from outside — a WebSocket the http server upgraded, a WebTransport
session the HTTP/3 handler upgraded, a DataChannel, a transferred port — one
call per channel. `Bind` registers a channel *now* to
be served in a moment, which is what keeps the messages arriving in between
from being dropped.

## How an adapter decides "reliable"

`TransportInfo` is a one-method interface — `Reliable() bool` — discovered by
type assertion at construction (§4.3). WebSocket and a message port answer
`true` unconditionally; UDP and WebTransport datagrams answer `false`. WebRTC
is the interesting one,
because a DataChannel is only reliable if it was configured that way:

```go
// transport/pion/channel.go
func channelReliable(dc *webrtc.DataChannel) bool {
	return dc.Ordered() && dc.MaxRetransmits() == nil && dc.MaxPacketLifeTime() == nil
}
```

Both ends evaluate the same DCEP-negotiated configuration, so they reach the
same answer without exchanging anything — which is what §10.6's "both ends of a
channel must agree" needs. Get that wrong and the failure is concrete, not
graceful: see [reliable-mode.md](./reliable-mode.md#both-ends-of-a-channel-must-agree).

For a transport the core cannot ask, `drpc.WithReliable(true|false)` sets it
explicitly. Apply it at **both** ends.

### One server, mixed channels

Reliability is a property of a channel, and one WebRTC peer connection can
carry a reliable control channel next to an unreliable telemetry channel. A
gateway therefore annotates each frame's receive context instead of answering
for the whole endpoint:

```go
ctx = drpc.NewPeerContext(ctx, key)          // who sent it (§6.4)
ctx = drpc.NewReliableContext(ctx, reliable) // which mode it runs in (§4.3)
```

The server then runs **each peer in its channel's mode** — strict sequencing
and no timers for the reliable one, the full retransmission machinery for the
other — with one `drpc.Server` and one registry. The annotation must be
constant for a peer; it is captured once, when that peer's state is created.

## Message size: two different ceilings

They are often confused, and they measure different things.

| | what it measures | who owns it | what happens past it |
|---|---|---|---|
| adapter ceiling | the whole marshaled `Envelope` — frame header, method string, metadata, framing | the adapter (§4.4) | the send is refused synchronously; the core maps it to `ResourceExhausted` on that call |
| `MaxCallSendMsgSize` / `MaxCallRecvMsgSize` | one message, after compression on the way out and after decompression on the way in | the application (gRPC parity) | the call fails `ResourceExhausted` |

Neither implies the other. A 1200-byte send cap still overflows a 1200-byte
datagram budget once the frame around it is counted. Defaults: UDP 1200 B,
WebRTC 1200 B unreliable / 16 KiB reliable, WebTransport datagrams 1200 B (in
Go a constant, `webtransport.WithMaxMessageSize` to override: the library
exposes no live ceiling, and 1200 B fits under the one a session has right
after its handshake; in TypeScript the session's own
`datagrams.maxDatagramSize` once it is up, read at each write, and 1200 B
while it is still connecting — what a browser reports before `ready` is a
placeholder — or when it reports none), WebSocket and message port unlimited
— neither channel imposes a ceiling of its own, so the adapter invents none;
per-call caps are gRPC's own 4 MiB receive and effectively unlimited send.

The core never fragments and never asks for an MTU. On an unreliable channel
that is deliberate: reassembly over a lossy link would rebuild the reliability
layer this protocol exists to avoid.

## Upgrading across a breaking change

The wire carries no version and negotiates nothing (PROTOCOL.md §10.6). The
usual reason that is fine is that both ends ship together. When they cannot —
a dashboard tab left open across a deploy, a fleet of sensors that updates on
its own schedule — what you can do depends on whether the channel has a
path.

| channel | address | zero-downtime upgrade |
|---|---|---|
| WebSocket, WebTransport | a URL | **version the path.** `wss://host/rpc/2` beside `/rpc/1`, routed by any L7 proxy before the connection is even upgraded. The protocol never sees it. |
| UDP | host and port | no path: a datagram arrives at a port and that is all a proxy can see without parsing the envelope. |
| WebRTC DataChannel | a negotiated channel | no path and no proxy: after ICE the peers are connected directly. |

For the last two, the only signal is the one PROTOCOL.md §10.6 reserves: a
breaking generation sets modifier bit `64` on the first frame of every call,
and every implementation of the current text refuses that call with
`INTERNAL` on the spot (§7.1). That is a refusal, not a negotiation — an old
peer learns it is old, loudly, on its first call, instead of parking for
`T_stall` and failing `UNAVAILABLE` with nothing to say why. Plan the fleet
rollout around that: old clients fail fast against a new server, so upgrade
the clients first or run the two generations on separate ports.

## Writing your own

Four seams, in the order you will meet them.

**1. Send — `FrameHandler`.** The core hands you frames; you put them on the
wire. The wire unit is one marshaled `Envelope` per transport message, so the
shape is one type that does both — `Send` puts an envelope on the wire and
`Handle` wraps one frame and calls it. That `Send` is `drpc.EnvelopeHandler`,
the seam a batching middleware calls with the frames it packed, so keep it
exported:

```go
func (t *Transport) Handle(ctx context.Context, f *drpc.Frame) error {
	e := &drpc.Envelope{}
	e.SetFrames([]*drpc.Frame{f})
	return t.Send(ctx, e)
}
```

Refuse an oversize message **synchronously**, wrapping `drpc.ErrMessageTooLarge`
— that sentinel is how the core knows to fail the owning call with
`ResourceExhausted` instead of treating the error as fatal.

Do not put `Send` on one type and `Handle` on a wrapper around it: a bare
`FrameHandler` re-exposes nothing, and a transport wrapped that way loses
`TransportInfo` discovery. Implement both on one type, or annotate per peer.

**2. Receive — `Conn.Handle` / `Server.Handle`.** Unmarshal one `Envelope`, then
deliver its frames **in order** (`drpc.Unpack` does this), with the peer
attached to the context. What you may do next depends on the mode:

- unreliable: `Handle` must not block. A full stream buffer drops a frame by
  policy, exactly as if the network had lost it (§4.2).
- reliable: `Handle` may block, and adapters *should* call it synchronously
  from the read loop so the stall propagates into TCP/SCTP flow control — but
  once flow control is active it will not block, because a conforming peer
  cannot overrun its windows, per stream or per peer (§4.2.1).

A non-nil return means "malformed input", not "tear down the channel". Dropped,
stray and duplicate frames are normal here and return `nil`.

**3. Lifecycle — `ConnAttacher`, `io.Closer`, `TransportPeer`.** A client
transport that implements `AttachConn(*drpc.Conn)` receives its endpoint at
construction and starts its own receive machinery, so the application manages
no goroutine; `Conn.Close` then closes a transport that is an `io.Closer`, and
one `Close` tears down conn, transport and socket. Servers deliberately have no
equivalent — registration must precede the first received frame, so serving
starts explicitly after `RegisterService`, the shape of `grpc.Server.Serve`.

`TransportPeer` (`Peer() *peer.Peer`) is optional and worth implementing: it is
what makes `grpc.Peer(&p)` and `peer.FromContext` report a real address. A
gateway with opaque per-connection keys attaches a `*peer.Peer` to the receive
context instead, next to `NewPeerContext`.

**4. Teardown — the one duty you cannot skip.** A connection-oriented adapter
MUST detect transport death and call `Conn.Close(err)` or
`Server.DisconnectPeer(peer, err)`, which fails live calls with `UNAVAILABLE`
and cancels handler contexts (§4.5). In reliable mode there are no protocol
timers, so this is the *only* thing that ever unblocks a call whose peer
vanished.

The subtle part: detection must not depend on the read loop making progress. If
delivery is synchronous, the read loop is exactly what blocks under
back-pressure, so a death signal that lives only there — a read error, a read
deadline — can never fire when it is needed. The shipped adapters use an
out-of-band signal:

| adapter | what notices death |
|---|---|
| gorilla | keepalive ping write failure, plus a write deadline on every send |
| pion | `OnClose`/`OnError` callbacks and a send-stall timeout at the buffered-amount mark |
| ts websocket | `onclose`/`onerror` plus a keepalive |
| jsport, ts port | nothing the channel reports — the peer's goodbye, or an explicit `Close`/`close(cause)` from the host (below) |
| udp | nothing — UDP is connectionless, so the core's timers (`T_call`, `T_live`) are the bound, and shutdown is the application's move |
| webtransport, ts webtransport | the session's own closure — `Session.Context()` in Go, `closed` settling or `ready` rejecting in TS — which fires whether or not the datagram pump is making progress; a peer that vanishes without closing is the core's timers to bound, as on UDP, with QUIC's idle timeout closing the session underneath |

### When there is nothing to detect

A message port is the case that row cannot answer. Both endpoints live in one
process: there is no socket to break, no error event that has to arrive, and
nothing for a keepalive to measure — two things sharing an event loop cannot be
partitioned, so an unanswered ping would only report how busy the peer is.
Death is therefore not detected here. It is **said out loud**, by two
mechanisms that between them are the whole of the §4.5 duty on this channel.

The first is on the wire: **a 0-byte message is the goodbye**. It is a
marshaled `Envelope` with no frames — something §4.1 (1..n) means the wire never
otherwise carries — so `Close` posts one before it drops the port, and the peer
that reads it tears down. The trigger is the *byte length*, never "the envelope
decoded to no frames" — protobuf keeps fields it does not know, so a later wire
version, or another library's traffic on the same port, decodes to no frames as
well, and reading one of those as a goodbye would kill a healthy channel over
input §4.2 says to drop.

The second is the host's, because the port cannot report what only the host
knows: a wasm instance that exited or panicked, a terminated worker, a page
unloading. Both adapters take an explicit close for it — `Transport.Close` /
`Gateway.Close` in Go, `close(cause)` in TypeScript. The TS close carries the
host's cause into the failed calls; Go's `Close` is an `io.Closer` and takes
none, so a Go host with something to say calls the core's own teardown API
directly — `conn.Close(err)`, `srv.DisconnectPeer(peer, err)` — which is what
the adapter's `Close` would otherwise trigger with no cause. For the wasm page
[`open()`](../ts/src/wasm) has that wired already: `go.run()`'s promise is
watched in whichever realm runs the instance, and a worker says the goodbye on
every port it holds before reporting the death, which is what keeps a panicking
wasm server from hanging its UI
([`examples/browser-wasm`](../examples/browser-wasm)); a host on the manual
path owes the same wiring itself. An endpoint that vanishes without
either signal leaves its peer's calls to their deadlines: with timers off,
nothing else ever fails them.

Backpressure gets the browser DataChannel's answer. `postMessage` applies none,
so received messages queue in the adapter — bounded not by the channel but by
the protocol, since a conforming peer in reliable mode cannot put more in
flight than the windows it was granted — per stream by the advertisement, in
all by `Limits.MaxPeerWindow` (§4.2.1), on either side of the port. Never drop
one to make room: a gap in reliable mode is a protocol error, not a lost
datagram.

## Checklist

An adapter is done when it: preserves message boundaries; carries one
`Envelope` per message; answers `Reliable()` truthfully (or annotates per peer);
refuses oversize sends synchronously with `ErrMessageTooLarge`; delivers frames
in order with the peer attached; never tears down the channel on a frame-level
error; and calls the core's teardown API from a signal that is independent of
the read loop.

The shipped adapters are the reference — [`transport/udp`](../transport/udp) is
the smallest, [`transport/gorilla`](../transport/gorilla) shows the
keepalive/teardown pattern, [`transport/pion`](../transport/pion) shows
per-channel mode and back-pressure,
[`transport/webtransport`](../transport/webtransport) shows a datagram channel
that is nonetheless connection-oriented (unreliable mode *and* the §4.5 duty),
and [`transport/jsport`](../transport/jsport) shows teardown on a channel that
cannot report its own death. Each of the TypeScript adapters
([`ts/src/transport/`](../ts/src/transport)) is the same contract in the other
language, with a README next to it.
