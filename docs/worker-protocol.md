# The worker protocol

What a page and a worker with a drpc server in it say to each other, over the
worker's own channel, so that the page can start the server and open
connections to it. The page's half is `open()` of
[`@lesomnus/grpc-dgram/wasm`](../ts/src/wasm); the worker's half is the module
that package ships, `/wasm/worker`, which runs a Go program. A worker that
answers these messages in any other way, in any language, works with the same
page: give it to `open(app, { worker })`.

None of this is the drpc wire. That crosses only the transferred
`MessagePort`s, one [`Envelope`](./PROTOCOL.md) per message.

Every message is a plain object whose `drpc` field names it. Either side
ignores a message without one it knows, so the channel can carry an
application's own messages too. **Fields a side does not know are ignored.**

## Page to worker

### `start`

```ts
{ drpc: 'start', app, readyTimeoutMs, argv?, env?, wasmExec?, entryPoint? }
```

Sent once, first. Runs the server.

| Field | Type | |
|---|---|---|
| `app` | `WebAssembly.Module`, bytes, or a URL (string) | the program. What the caller gave `open()`, as given: a relative URL is resolved by the worker, against its own location. A `URL` object cannot be posted; pass its string |
| `readyTimeoutMs` | number | how long the server may take to become ready; `<= 0` is no limit. `open()` always sends it (default `10000`). **The worker keeps this clock**, the page has none |
| `argv` | `string[]`, optional | the program's arguments, without its name |
| `env` | string to string, optional | variables for the program's environment |
| `wasmExec` | string, optional, **Go only** | where to fetch the Go runtime's `wasm_exec.js`. The shipped worker's default is `/wasm_exec.js`; not fetched where `globalThis.Go` exists |
| `entryPoint` | string, optional, **Go only** | the global the program publishes its port-taking function as. The shipped worker's default is `drpcServe` |

An optional field is absent when the caller of `open()` did not give it.

### `serve`

```ts
{ drpc: 'serve', door?, entryPoint?, readyTimeoutMs? }   // and one MessagePort, transferred
```

Hands the worker one port to serve as one connection, a peer of its own
(PROTOCOL.md §6.4). The port is not in the message: it is the event's
`ports[0]`. `sock.dial()` sends one, and so may a page that has a port from
somewhere else:

```ts
import type { ServeMessage } from '@lesomnus/grpc-dgram/wasm'

const serve: ServeMessage = { drpc: 'serve', door: 'dev' }
worker.postMessage(serve, [port])
```

| Field | Type | |
|---|---|---|
| `door` | string, optional | which door of the server the connection is for. Absent or `''` is the default door |
| `entryPoint` | string, optional, **Go only** | another function the program publishes ([two servers in one instance](../ts/src/wasm/README.md#two-servers-in-one-instance)); absent is the one it was started on |
| `readyTimeoutMs` | number, optional, **Go only** | how long to wait for that `entryPoint`; absent is the start's |

A **door** is another way into the same server: the same process and data, with
different interceptors in front. Names are the application's.

## Worker to page

| Message | When |
|---|---|
| `{ drpc: 'ready' }` | the server can serve. `open()` resolves |
| `{ drpc: 'error', message }` | the start failed and there is no server. `open()` rejects with `message` |
| `{ drpc: 'exited', message }` | the server was ready and is gone. Every connection fails with `message`, and `sock.exited` resolves |

`message` is a string, and all the page learns of the reason.

## What a worker must do

- **Listen before it awaits anything.** Messages may be posted as soon as the
  worker is constructed, and one that arrives before the listener is lost.
- **Answer a `start` with exactly one `ready` or `error`, within
  `readyTimeoutMs`.** Nothing on the page ends the wait for a worker that never
  answers.
- **Accept `serve` any number of times, also after `start` and before
  `ready`.** The port queues what the page posts into it, so hold it and serve
  it when the server is ready.
- **Refuse a door it does not have**: serve nothing on the port, post the
  goodbye into it (a 0-byte `Uint8Array`) and close it. Do not serve the
  default door instead. Without the goodbye the calls on that port hang, since
  a port has no protocol timers. The same goes for any other port it will never
  serve.
- **Post `exited` on any later failure**, after the goodbye on every port it
  holds. The page ignores an uncaught error in the worker after `ready`, so
  this is the only way it learns.

The shipped worker runs one program. A second `start` after the first was
answered gets an `error`; one before that is answered by the first one's
`ready` or `error`. A `serve` before any `start` is refused.

## Doors in a Go program

```go
gw := jsport.NewGateway()
app := drpc.NewServer(gw, drpc.ChainUnaryInterceptor(auth, closed))
dev := drpc.NewServer(gw, drpc.ChainUnaryInterceptor(auth))
// register the same services on both
gw.Door("dev", dev)
log.Fatal(gw.Serve(ctx, app)) // the default door
```

The function `Serve` publishes takes `(port, door?)`, and has the property
`doors: true` to say so. The shipped worker calls it with the port alone for
the default door, and refuses a named door when the property is missing, which
is a program built against an earlier `jsport`.

## Limits

- **The messages carry no version**, and nothing compares the two sides. A side
  that is older ignores a field it does not know, in silence. For `door` that
  means a **worker module from before doors serves a named door as the default
  one**, and for `wasmExec` and `entryPoint` that a worker has to have defaults
  of its own. Deploy the page and its worker together.
- **A refusal carries no reason.** The calls on a refused port fail with
  `Unavailable`, as they do when the server goes away.
- **There is no message to stop a server.** The page terminates the worker.
- A door is a choice, not a credential. Whoever can post to the worker can name
  any door it has.
