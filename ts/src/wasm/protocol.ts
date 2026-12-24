// What open() (./index) and the worker this package ships (./worker) say to
// each other. The rules are docs/worker-protocol.md, because this is not only
// between those two: a worker of another implementation, in another language,
// answers the same messages, and a page may post a `serve` itself with a port
// it got elsewhere. What is here is the types, with the reasoning, once —
// the two halves are loaded separately (the page imports the entry, the
// browser fetches the worker module from a URL a bundler may have rewritten,
// and which a stale dist may answer), and neither spells a literal of its own.
//
// No message carries a version. A field one side does not know is ignored, so
// a new field has to be safe to ignore, or the two sides deployed together.
//
// Page → worker: `start` first, then one `serve` per dial().
// Worker → page: `ready`, or `error`, and `exited` at the end.
//
// Every one of them is a plain object with a `drpc` tag and NEVER a
// Uint8Array, so none can be confused with a frame: the drpc wire only ever
// crosses the transferred MessagePorts — one message per marshaled Envelope
// (PROTOCOL.md §4.1) — and never the worker's own channel. That is what lets a
// worker started here also be a worker of the application's own, talking about
// something else on the same channel: anything untagged is not ours (see
// isPageMessage), and what we post is tagged so the application can tell the
// same way.

import type { WasmApp } from './instance'

// StartMessage runs the instance. Exactly one is honoured per worker: a worker
// is one instance, and a second start would need a second entry point, a
// second runtime and a second lifetime to report — which is what a second
// worker is.
//
// `wasmExec` and `entryPoint` are the Go worker's: where its runtime is served,
// and the global its program publishes. Absent means the page gave none, and
// the worker uses its own default (DefaultWasmExec, DefaultEntryPoint); a
// worker that runs no Go never reads them.
//
// `readyTimeoutMs` is always there, because it is the worker that has to keep
// it: the page has no clock of its own on a start. <= 0 is no limit.
//
// `argv` and `env` are what the program is started with, and are applied to
// the runtime the worker builds before the program's main runs:
//
//   argv  the program's arguments NOT counting its name — for a Go program
//         os.Args is ['js', ...argv], 'js' being what wasm_exec puts in
//         os.Args[0]. A program reads its first argument at argv[0].
//   env   name → value, laid over the runtime's own environment (empty, in
//         wasm_exec's browser copy); os.Getenv(name) is the value.
//
// Absent rather than empty when the page gave none, like ServeMessage's
// optional fields, so a worker older than them sees the start it always saw.
// What that skew costs is real and silent: such a worker ignores both and
// starts the program with the runtime's defaults (os.Args ['js'], no
// environment), and `ready` looks the same either way — the page has no way
// to learn that what it asked for never arrived. A program whose behaviour
// hangs on one of them (where a server keeps its database, say) should
// therefore give "unset" a meaning it chose on purpose, not count on the
// difference surfacing anywhere. Plain data on purpose, too: both survive
// structured clone as they are, and neither is a capability.
//
// A worker that is not this package's but speaks this same page protocol —
// another runtime's server, in another language, handed to open() as
// `{ worker }` or started by a page of its own — reads the same two fields
// off this message, with the same
// meanings: `argv` as its program's arguments after the program name, `env`
// as variables to set in its environment before its main starts. Absent means
// leave its defaults alone; an empty array or object means the same thing,
// spelled out.
export interface StartMessage {
  drpc: 'start'
  app: WasmApp
  readyTimeoutMs: number
  wasmExec?: string
  entryPoint?: string
  argv?: string[]
  env?: Record<string, string>
}

// ServeMessage hands the instance one more port to serve as its own peer
// (PROTOCOL.md §6.4). The port is NOT in this object — a MessagePort cannot be
// cloned, only transferred — so it rides the transfer list and arrives as
// `ev.ports[0]`. It is exactly the default message dialWorker
// (../transport/port) posts, which is what makes that seam and this worker a
// working pair; a worker of your own can ignore the message entirely and read
// the port off the event.
//
// `door` names which door of the server the port is for: the same program and
// the same data behind another drpc.Server, registered for that name
// (jsport's Gateway.Door). Absent or '' is the default door. A door the server
// does not have is REFUSED — nothing is served on the port and the goodbye is
// posted into it — and never waited for or swapped for the default one: the
// doors differ in what they let through, so the wrong one is not an answer. It
// is the one field here that is not Go's, and a worker of any implementation
// owes it that.
//
// `entryPoint` names which of the instance's servers to reach, and is absent
// for the usual one — the name the instance was STARTED on, which is also the
// one readiness was measured by. One Go program may publish several
// (jsport.WithEntryPoint), and a page dials the others by name:
// sock.dial({ entryPoint }). Absent rather than defaulted so the two halves
// cannot disagree about which name that is across a version skew: only the
// start carries it, and every serve without one means "the one you started".
//
// The worker looks the name up on its own globalThis, which is a page-supplied
// string reaching a property lookup — and no new trust boundary, because
// `start` already hands this worker a wasmExec URL that it fetches and
// evaluates. Whoever can post here can already run anything here. The lookup
// is restricted to OWN properties all the same, so a mistyped name reports
// rather than resolving to something inherited (see entryPointNamed).
//
// `readyTimeoutMs` bounds the wait for a name the instance has not published
// yet (Instance.serve), with the start's convention: <= 0 waits forever. It is
// absent for the same reason `entryPoint` is — absent means "the one the
// start used", and only the page knows whether the caller gave a dial a clock
// of its own — so a worker older than this field, which ignores it, falls
// back to exactly that.
export interface ServeMessage {
  drpc: 'serve'
  door?: string
  entryPoint?: string
  readyTimeoutMs?: number
}

// ReadyMessage says the instance published its entry point and can serve. It
// is the only success: open() resolves on it, and until it arrives the page
// knows nothing — go.run()'s promise settles at EXIT, and the page cannot see
// it from where it stands anyway.
export interface ReadyMessage {
  drpc: 'ready'
}

// ErrorMessage says the instance will never be ready — a module that would not
// fetch, a broken build, a runtime that is not being served, a main that died
// on the way up. It carries the message rather than the Error because an Error
// survives structured clone only as far as its own fields do, and what open()
// needs is the sentence: it is the only diagnosis the page will ever get.
export interface ErrorMessage {
  drpc: 'error'
  message: string
}

// ExitedMessage says a running instance is gone (§4.5) — the evidence a port
// cannot produce, since a MessagePort whose peer stopped existing looks
// exactly like one whose peer is merely quiet. The worker posts the goodbye on
// every port it holds first, then this; the page fails every Conn it dialled
// with the message as the cause, which with every protocol timer off (§10.6)
// is the only thing that ever ends a call on this channel.
export interface ExitedMessage {
  drpc: 'exited'
  message: string
}

export type PageMessage = StartMessage | ServeMessage
export type WorkerMessage = ReadyMessage | ErrorMessage | ExitedMessage

// isPageMessage / isWorkerMessage are the guards each half applies to
// everything that arrives. Anything untagged belongs to somebody else sharing
// the channel and is dropped in silence — the same treatment §4.2 gives input
// the adapter cannot read, and for the same reason: a message we do not
// understand must not be able to tear anything down.
export function isPageMessage(v: unknown): v is PageMessage {
  const tag = tagOf(v)
  return tag === 'start' || tag === 'serve'
}

export function isWorkerMessage(v: unknown): v is WorkerMessage {
  const tag = tagOf(v)
  return tag === 'ready' || tag === 'error' || tag === 'exited'
}

function tagOf(v: unknown): unknown {
  return typeof v === 'object' && v !== null ? (v as { drpc?: unknown }).drpc : undefined
}
