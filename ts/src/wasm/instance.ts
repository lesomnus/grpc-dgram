// One Go program compiled to GOOS=js GOARCH=wasm, seen from the realm that
// runs it: start it, catch the moment it can serve, hand it ports, and learn
// when it is gone.
//
// It is the same machinery whichever realm that is — the worker this package
// ships (./worker) or the page itself (`open(app, { worker: false })`) — so it
// lives apart from both, and it imports nothing else in this package. That is
// a requirement, not tidiness: the shipped worker carries this file, and it
// must not carry the drpc core with it. The worker never speaks the wire — the
// wire only ever crosses the ports handed to serve(), and both ends of every
// one of those belong to somebody else.
//
// It exists because the hand-written version of it has four hazards in it, and
// each of them fails in a way that points somewhere else:
//
//   - Readiness. The entry point exists only once the instance's main has
//     published it, and go.run()'s promise settles at EXIT, not at startup:
//     there is nothing to await but the property appearing. So an accessor
//     goes on globalThis[entryPoint] BEFORE go.run, and the publish cannot be
//     missed — js.Global().Set reaches JS as Reflect.set, which does trigger
//     an accessor. Publishing IS the readiness signal; no second magic name
//     exists on either side.
//   - Death on the way up. A Go panic RESOLVES go.run() (wasm_exec exits with
//     code 2 and resolves), so a settled run() before readiness is a failure,
//     never a success — and waiting on readiness alone would park forever,
//     since a reliable channel runs with every protocol timer off (§10.6) and
//     nothing else would ever time it out. Readiness is raced against the
//     exit, and against a wall clock for the module that simply never
//     publishes.
//   - A broken build. A dev server answers one with a 500 whose body is the
//     compiler output, and instantiateStreaming discards it: what reaches the
//     console is "the MIME type was not application/wasm", the one message
//     that does not say what stopped compiling. The response is checked, and
//     its body is the error.
//   - Teardown (§4.5). An instance that exits or panics posts no goodbye and
//     a MessagePort whose peer stopped existing looks exactly like one whose
//     peer is merely quiet, so go.run()'s promise is the only evidence that
//     ever arrives. It is what `exited` resolves with, which is the whole
//     reason a live call on such a channel ever fails — and the corpse is
//     defused before it settles (see makeInert), because the goodbye whoever
//     holds the ports will now post is itself an event a dead instance still
//     tries to handle.
//
// One instance serves as many connections as it is given ports: one port is
// one peer (PROTOCOL.md §6.4), with its own epoch, sid space, flow-control
// windows and per-peer resource caps, and a teardown that reaches only it.
//
// What it does not own is the instance's lifetime. Nothing here can stop a Go
// program once go.run has started it — wasm_exec has no kill switch, and
// os.Exit is the instance's own decision — so the failure paths are split by
// that line: everything that fails before go.run leaves nothing running, and
// a failure after it (a module that never publishes) rejects with an instance
// still alive, which only a page reload, a worker terminate or the module's
// own shutdown entry point can end. What it does clean up is what it made: the
// accessor, on every path including the successful one.

// noop and unrefTimer are spelled out here rather than imported from ../util,
// which has both: this file is the whole of what the shipped worker carries,
// and one import of that module would pull the core's chunk in behind it —
// flow control, compression, the frame queue — for two lines.
const noop = (): void => {}

// unrefTimer detaches a node timer from the event-loop lifetime where the
// runtime supports it (a pending start must not pin a node process the way it
// would not pin a browser tab); a no-op in browsers.
function unrefTimer(t: unknown): void {
  ;(t as { unref?: () => void }).unref?.()
}

// DefaultEntryPoint is the global a wasm server publishes to say "I can serve
// now, hand me a port" — jsport.DefaultEntryPoint on the Go side. The two
// constants are the contract between the halves; keep them equal.
export const DefaultEntryPoint = 'drpcServe'

// DefaultReadyTimeoutMs bounds the wait for that publish, and nothing else:
// the clock starts once the module is instantiated and go.run has it, so a
// slow fetch or a dev server rebuilding on demand spends none of it. What it
// covers is main() reaching Serve, which is registration and no I/O — so this
// is generous by orders of magnitude, and still short enough that a module
// which never publishes reports itself instead of hanging a page forever.
export const DefaultReadyTimeoutMs = 10_000

// DefaultWasmExec is where the JS half of the Go runtime is looked for when
// this realm has no globalThis.Go yet — the path a page serves it from.
export const DefaultWasmExec = '/wasm_exec.js'

// GoLike is the part of wasm_exec.js's Go class this file touches. It is
// structural so a hand-built instance (one with argv/env set, or a test
// double) fits without importing anything.
export interface GoLike {
  // The imports the compiled module needs; wasm_exec fills them in and binds
  // them to this instance, so an importObject belongs to exactly one run.
  readonly importObject: WebAssembly.Imports
  // The program's os.Args and environment. wasm_exec's constructor sets them
  // to ['js'] and {}, and run() copies both into the module's memory as it
  // starts it, so they mean something only until then. Optional because a
  // hand-built instance is the caller's to fill in: nothing here writes to an
  // instance it did not build (see refuseStartArgsWithGo).
  argv?: string[]
  env?: Record<string, string>
  // Settles when the Go program exits — the §4.5 signal the host owes the
  // transport, since an exited instance posts no goodbye. It resolves for a
  // clean exit AND for a Go panic; only a wasm trap rejects it.
  run(instance: WebAssembly.Instance): Promise<void>
}

// WasmApp is the compiled program, in every form that survives a trip to a
// worker: a URL to fetch (as a string or a URL), the module's bytes, or a
// Module compiled once and instantiated many times. A Response is deliberately
// not one — it cannot be structured-cloned, so it could never reach the realm
// that runs the instance; pass its URL, and the fetch (and the diagnosis of a
// broken build below) happens there.
export type WasmApp = string | URL | BufferSource | WebAssembly.Module

export interface InstanceOptions {
  // The global the instance publishes its port-taking function as; must match
  // the name the Go side serves under. Default DefaultEntryPoint.
  entryPoint?: string
  // A Go instance built by the caller. Default `new globalThis.Go()`, loading
  // wasm_exec.js first where this realm has none. argv and env are set only
  // on an instance built here, and open() refuses either together with this
  // (refuseStartArgsWithGo) before it gets here.
  go?: GoLike
  // How long to wait for the publish; <= 0 waits forever. Default
  // DefaultReadyTimeoutMs.
  readyTimeoutMs?: number
  // Where to fetch wasm_exec.js from when this realm has no globalThis.Go.
  // Default DefaultWasmExec.
  wasmExec?: string | URL
  // The program's arguments, NOT counting its name: os.Args is
  // [wasm_exec's argv[0], ...argv], which with the toolchain's wasm_exec is
  // ['js', ...argv]. Replacing the whole command line was rejected: a page
  // has no program name to give, and flag.Parse reads os.Args[1:], so
  // `argv: ['-db=opfs']` would have become the program's NAME and its one
  // flag would have vanished without a word. Absent leaves wasm_exec's
  // ['js'] as it is.
  argv?: string[]
  // Variables for the program's environment (os.Getenv), laid OVER what
  // wasm_exec's Go starts with. That is nothing in the browser copy, so in
  // practice this is the whole environment; over rather than instead of, so
  // a runtime that does put something there (wasm_exec_node.js sets TMPDIR)
  // keeps it unless a key here replaces it.
  //
  // Both are copied into the module's memory below its data segment, and
  // wasm_exec refuses a run whose argv and env together take more than about
  // 8 KB there ("total length of command line and environment variables
  // exceeds limit"). A value that size is a file to fetch, not a variable.
  env?: Record<string, string>
}

// refuseStartArgsWithGo is the one rule argv and env have: they are set on an
// instance this package builds, so a caller's own instance cannot take them.
// Refused rather than written onto it — that would overwrite whatever the
// caller had set there, and silently, since nothing can tell "set by the
// caller" from wasm_exec's own default — and rather than ignored, which would
// start the program without what the page asked for. open() applies it
// first, in both modes; the worker never holds a caller's instance at all.
export function refuseStartArgsWithGo(opts: { go?: unknown; argv?: unknown; env?: unknown }): void {
  if (opts.go === undefined || (opts.argv === undefined && opts.env === undefined)) return
  const what = [opts.argv !== undefined ? 'opts.argv' : '', opts.env !== undefined ? 'opts.env' : ''].filter((s) => s !== '').join(' and ')
  throw new Error(
    `wasm: ${what} cannot be given with opts.go — argv and env are set on the Go instance open() builds, and the one you built carries its own: set go.argv / go.env on it instead, or drop opts.go`,
  )
}

// withStartArgs sets argv and env on an instance this file built, before run()
// copies them into the module (see InstanceOptions for what each means).
function withStartArgs(go: GoLike, argv: readonly string[] | undefined, env: Readonly<Record<string, string>> | undefined): GoLike {
  if (argv !== undefined) go.argv = [go.argv?.[0] ?? 'js', ...argv]
  if (env !== undefined) go.env = { ...go.env, ...env }
  return go
}

// The function the instance publishes: it takes one port and serves one peer
// on it (PROTOCOL.md §6.4). jsport.Gateway.Serve binds the port before
// returning, so a call opened on this very tick loses nothing.
//
// `doors` is how it says that it reads the second argument. A program built
// against a jsport from before doors takes one argument and would serve a named
// door on its default one without a word, so a named door goes only to a
// function that carries the mark.
type ServeFn = ((port: MessagePort, door?: string) => void) & { doors?: boolean }

// handTo gives fn the port, for the door named. The default door is the plain
// one-argument call it has always been. A door the program turns out not to
// have is the program's to refuse: it says goodbye on the port itself.
function handTo(fn: ServeFn, port: MessagePort, door: string | undefined): Promise<void> {
  if (door === undefined || door === '') fn(port)
  else if (fn.doors === true) fn(port, door)
  else return Promise.reject(new Error(`wasm: no door ${JSON.stringify(door)}: the program was built against a jsport that has no doors`))
  return Promise.resolve()
}

// Instance is one running Go program, seen from the realm that started it.
export interface Instance {
  // The entry point it was started on; the name readiness was measured by.
  readonly entryPoint: string
  // Hands the instance one port to serve as its own peer (§6.4), through the
  // entry point named — the one it was started on by default.
  //
  // Throws, synchronously, once the instance has exited: a connection to a
  // corpse would hang forever rather than fail (§10.6 — no timers), so it has
  // to be refused out loud, and the caller still holds the port when it is.
  //
  // The promise is the rest of that answer, for a name this instance has not
  // published yet. One program may serve several: a second gateway publishes
  // a second name (jsport.WithEntryPoint), and only the FIRST is what
  // readiness means — anything the program does between the two publishes
  // that yields to the event loop (a fetch, a database opening, a sleep) lets
  // the page reach this before the second gateway has run. So a name that is
  // not there yet is WAITED for rather than refused, and the wait is bounded
  // by readyTimeoutMs — the start's when the caller gives none, and <= 0
  // waits forever. Its own, because the start's clock covers main() reaching
  // Serve and nothing slower, and a second gateway is the one that may do
  // real work first. Two callers in flight on one name share one wait, run
  // on the FIRST caller's bound (see entryPointNamed). It rejects when that
  // runs out, when the instance dies first, or when the name turns out to
  // hold something that is not a function — and then the port is the
  // caller's to say goodbye on, since nothing here speaks the wire.
  //
  // `door` is the door of that entry point the port is for (./protocol). It
  // rejects for a named one when the program knows no doors at all; a door a
  // program merely does not have, it refuses itself, on the port.
  serve(port: MessagePort, entryPoint?: string, readyTimeoutMs?: number, door?: string): Promise<void>
  // Resolves — never rejects — with the cause when the instance is gone. This
  // is the §4.5 evidence nothing else can produce, and it settles only after
  // the corpse has been defused (makeInert), so whoever holds the ports may
  // post the goodbye the moment it fires.
  readonly exited: Promise<unknown>
}

// startInstance instantiates a Go wasm module and waits for it to publish its
// entry point. Rejects, without leaving a global behind, if the module cannot
// be fetched or instantiated, if the instance dies before publishing, or if it
// has not published after readyTimeoutMs.
export async function startInstance(app: WasmApp, opts: InstanceOptions = {}): Promise<Instance> {
  const name = opts.entryPoint ?? DefaultEntryPoint
  // Copied now, at the call, which is when a worker's start message copies
  // them too (structured clone): a caller that goes on to mutate its own
  // array while the module is still being fetched must not reach into a start
  // already under way, in either mode.
  const argv = opts.argv === undefined ? undefined : [...opts.argv]
  const env = opts.env === undefined ? undefined : { ...opts.env }

  // Claimed before anything is fetched or run: the accessor has to be in
  // place before go.run for the publish to be catchable at all, and claiming
  // it first also means a second start on the same name is refused while this
  // one is still in the air rather than quietly stealing its publish.
  const entry = claimEntryPoint(name)
  const readyTimeoutMs = opts.readyTimeoutMs ?? DefaultReadyTimeoutMs
  try {
    const go = opts.go ?? withStartArgs(await newGo(String(opts.wasmExec ?? DefaultWasmExec)), argv, env)
    const instance = await instantiate(app, go.importObject)
    const run = go.run(instance)
    const serve = await awaitPublish(entry.published, run, name, readyTimeoutMs)
    return live(name, go, serve, run, readyTimeoutMs)
  } finally {
    // On every path: the accessor was ours, it was never meant to survive the
    // start, and a second startInstance must find the name as it was.
    entry.release()
  }
}

// live wraps the started instance with the one thing the port it published
// cannot express — that it is gone. Every consumer of `exited` runs after
// makeInert, which is why the goodbye posted to the corpse is safe.
function live(name: string, go: GoLike, serve: ServeFn, run: Promise<void>, timeoutMs: number): Instance {
  let dead: { cause: unknown } | undefined
  let announce!: (cause: unknown) => void
  const exited = new Promise<unknown>((res) => {
    announce = res
  })
  const died = (cause: unknown): void => {
    if (dead !== undefined) return
    dead = { cause }
    makeInert(go)
    announce(cause)
  }
  // A Go panic RESOLVES run() (wasm_exec exits with code 2), so both
  // settlements are death; only the wording differs. Each cause is a sentence
  // that names the instance, because it is read far from here — spelled into a
  // failed call's status by the adapter (see causeDetail in
  // ../transport/port), or carried to another realm as text (./protocol) where
  // "unreachable executed" alone would say nothing about what died. The trap
  // itself stays attached as the cause.
  void run.then(
    () => died(new Error('the wasm instance exited')),
    (e: unknown) => died(new Error(`the wasm instance failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e })),
  )

  return {
    entryPoint: name,
    exited,
    // Deliberately not an `async` method: the one condition knowable here and
    // now — the instance is gone — is reported as a synchronous throw, the
    // way it always was, and only the wait for a name becomes a promise.
    serve(port: MessagePort, entryPoint?: string, readyTimeoutMs?: number, door?: string): Promise<void> {
      if (dead !== undefined) {
        throw new Error(`wasm: the instance behind globalThis.${name} has exited${dead.cause instanceof Error ? `: ${dead.cause.message}` : ''}`)
      }
      // The start's own name is never looked up: startInstance TOOK it back
      // off globalThis on its way out (see claimEntryPoint's 'restore'), so
      // what was published is only still reachable through this closure.
      if (entryPoint === undefined || entryPoint === name) {
        return handTo(serve, port, door) // one port is one peer (§6.4)
      }
      return entryPointNamed(entryPoint, readyTimeoutMs ?? timeoutMs, exited).then((fn) => {
        // Checked again on this side of the wait: the instance may have died
        // while it ran, and handing a port to a dead runtime re-enters it
        // (see makeInert) instead of serving anybody.
        if (dead !== undefined) {
          throw new Error(`wasm: the instance behind globalThis.${name} exited while waiting for globalThis.${entryPoint}`)
        }
        return handTo(fn, port, door)
      })
    },
  }
}

// makeInert defuses the corpse before the goodbye is posted to it. An exited
// instance leaves its js.Funcs registered on the ports it was handed — os.Exit
// runs nothing, so nothing detaches them — and wasm_exec re-enters the dead
// runtime for every event that still arrives, throwing "Go program has already
// exited" out of an event handler. The two events a dying endpoint produces
// are exactly the two this teardown causes: the goodbye, and the channel
// closing under it. A page logs that and carries on; node treats an exception
// from an event handler as fatal and kills the process. Nothing can
// unregister those listeners, so the re-entry point is turned into the no-op
// it should have been — legal only because run() has settled, after which
// every call into it would have thrown anyway. Structural, since _resume is
// wasm_exec's own field and not part of GoLike.
//
// The no-op alone is not enough, and the reason is the other half of the same
// wasm_exec code. A timer Go scheduled before it exited is still pending —
// wasmExit deletes the instance but not `_scheduledTimeouts` — and the
// callback it fires is `this._resume(); while (this._scheduledTimeouts.has(id))
// { console.warn("scheduleTimeoutEvent: missed timeout event"); this._resume() }`.
// The real _resume, once exited, throws out of that loop; a no-op returns into
// it, and the loop has no other exit: it spins, one warning per iteration,
// until whatever collects console output runs out of memory. Any Go program
// that exits inside a time.Sleep, a ticker, or a deadline has such a timer.
// So the pending timers are cleared too, and the map emptied, which is the
// loop's own condition — a callback already queued finds nothing and returns.
function makeInert(go: GoLike): void {
  const inner = go as { _resume?: () => void; _scheduledTimeouts?: Map<number, ReturnType<typeof setTimeout>> }
  if (typeof inner._resume === 'function') inner._resume = noop
  if (inner._scheduledTimeouts instanceof Map) {
    for (const t of inner._scheduledTimeouts.values()) clearTimeout(t)
    inner._scheduledTimeouts.clear()
  }
}

// ---------------------------------------------------------------------------
// the entry point
// ---------------------------------------------------------------------------

// The entry points this file is currently waiting on. Two overlapping starts
// on one name cannot both catch a publish — whichever instance publishes first
// would be handed to whichever accessor is installed, which is a crossed wire,
// not an error anyone would find — so the second is refused, the way
// jsport.Serve refuses to overwrite an entry point that exists.
const awaiting = new Set<string>()

interface EntryPoint {
  // Resolves with the value the instance published.
  published: Promise<unknown>
  // Settles what globalThis holds from here on; see `after`. Idempotent.
  release(): void
}

// `after` is what the name holds once the accessor comes off, and the two
// callers want opposite things:
//
//   'restore' — put globalThis back the way it was found. The start's rule:
//     catching a publish is what a host does WITH the name, not a lease on
//     it, and the value it caught is held in a closure from then on.
//   'keep'    — leave the published value in place as a plain data property,
//     which is what js.Global().Set would have left had nobody been
//     listening. A dial's rule: this name belongs to a gateway that will
//     never publish it again, and the NEXT dial has to find it by reading.
function claimEntryPoint(name: string, after: 'restore' | 'keep' = 'restore'): EntryPoint {
  if (awaiting.has(name)) {
    throw new Error(`wasm: another instance is already waiting for globalThis.${name}; give one of them its own entryPoint`)
  }
  const g = globalThis as unknown as Record<string, unknown>
  // Whatever was there — normally nothing — is restored at the end rather
  // than overwritten: the page may host something else under this name, and
  // one start is not a reason to take it permanently.
  const prev = Object.getOwnPropertyDescriptor(g, name)

  let value: unknown
  let publish!: (v: unknown) => void
  const published = new Promise<unknown>((res) => {
    publish = res
  })
  Object.defineProperty(g, name, {
    configurable: true,
    // Reads answer undefined until the instance publishes, because that is
    // what jsport.Serve checks before publishing: an accessor answering
    // anything else would look exactly like an entry point already taken, and
    // the server would refuse to start.
    get: () => value,
    set: (v: unknown) => {
      value = v
      publish(v)
    },
  })
  awaiting.add(name)

  let released = false
  return {
    published,
    release() {
      if (released) return
      released = true
      awaiting.delete(name)
      if (after === 'keep' && value !== undefined) {
        // What the Go side meant to leave: a plain, writable, configurable
        // property, exactly as js.Global().Set produces.
        Object.defineProperty(g, name, { configurable: true, writable: true, enumerable: true, value })
        return
      }
      if (prev === undefined) Reflect.deleteProperty(g, name)
      else Object.defineProperty(g, name, prev)
    },
  }
}

// ---------------------------------------------------------------------------
// a second entry point
// ---------------------------------------------------------------------------

// The dial-time waits in flight, one per name. Two dials to a name that has
// not appeared yet are one wait: the accessor may only be installed once, and
// both of them want the same answer. One wait is one clock, and it is the
// FIRST dial's: a dial joining a watch already in flight is answered when
// that one is, and the bound it brought is not consulted. A clock per dial
// would have to keep the accessor up for whichever dial waits longest and
// take it down when the last one gives up, which two bounds on one
// unpublished name — the only case that would notice — does not earn. A
// settled wait is dropped so the next dial reads the published value straight
// off globalThis — and so a name that timed out can be waited for again,
// since the gateway behind it may simply have been slower than one dial was
// willing to wait.
const waits = new Map<string, Promise<ServeFn>>()

// entryPointNamed resolves the function published under `name`: at once when
// it is already there, which is the common case, and otherwise by catching
// the publish the same way the start does.
function entryPointNamed(name: string, timeoutMs: number, exited: Promise<unknown>): Promise<ServeFn> {
  const g = globalThis as unknown as Record<string, unknown>
  // Read before claiming: installing an accessor over a value that is already
  // there would replace the very thing being asked for.
  //
  // Own properties only, which is what js.Global().Set writes. A plain lookup
  // reads the prototype chain too, where `constructor` and `toString` are
  // functions on every realm — so a mistyped name would resolve to one of
  // them and be CALLED with a port, instead of reporting that nothing serves
  // under it. Shadowing one of those with the accessor below is fine and
  // undone on release.
  const v = Object.prototype.hasOwnProperty.call(g, name) ? g[name] : undefined
  if (typeof v === 'function') return Promise.resolve(v as ServeFn)
  if (v !== undefined) {
    return Promise.reject(new Error(`wasm: globalThis.${name} is a ${typeof v}, not a function taking one port`))
  }
  const pending = waits.get(name)
  if (pending !== undefined) return pending
  if (awaiting.has(name)) {
    // A startInstance is waiting on this name, and its accessor is what would
    // be clobbered. Nothing here can tell whose publish would arrive first,
    // so neither is guessed at.
    return Promise.reject(new Error(`wasm: an instance is starting on globalThis.${name}; it cannot be dialled as a second entry point at the same time`))
  }
  const w = watchEntryPoint(name, timeoutMs, exited)
  waits.set(name, w)
  void w.catch(noop).then(() => {
    if (waits.get(name) === w) waits.delete(name)
  })
  return w
}

// watchEntryPoint is awaitPublish's sibling for a name nobody is starting on:
// same accessor, same three arms, and the published value is LEFT on
// globalThis rather than taken back off it.
function watchEntryPoint(name: string, timeoutMs: number, exited: Promise<unknown>): Promise<ServeFn> {
  const entry = claimEntryPoint(name, 'keep')
  let timer: ReturnType<typeof setTimeout> | undefined
  const arms: Promise<unknown>[] = [
    entry.published,
    // The instance dying is the end of the wait: nothing will ever publish
    // this name, and with every protocol timer off (§10.6) a caller left
    // waiting would never learn that.
    exited.then((cause) => {
      throw new Error(`wasm: the instance exited before publishing globalThis.${name}`, { cause })
    }),
  ]
  if (timeoutMs > 0) {
    arms.push(
      new Promise((_, rej) => {
        timer = setTimeout(
          () => rej(new Error(`wasm: no globalThis.${name} after ${timeoutMs} ms — is that the name the second gateway serves under, and does it reach Serve?`)),
          timeoutMs,
        )
        unrefTimer(timer)
      }),
    )
  }
  return Promise.race(arms)
    .then((fn) => {
      if (typeof fn !== 'function') {
        throw new Error(`wasm: globalThis.${name} was set to a ${typeof fn}, not a function taking one port`)
      }
      return fn as ServeFn
    })
    .finally(() => {
      if (timer !== undefined) clearTimeout(timer)
      entry.release()
    })
}

// awaitPublish resolves with the published entry point, or rejects with the
// reason it will never arrive. All three arms matter: readiness is the only
// success, a settled run() before it is death on the way up, and the timer
// covers the module that neither publishes nor exits.
async function awaitPublish(published: Promise<unknown>, run: Promise<void>, name: string, timeoutMs: number): Promise<ServeFn> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const arms: Promise<unknown>[] = [
    published,
    // A Go panic prints its trace and RESOLVES go.run() (wasm_exec exits with
    // code 2), so both settlements of this promise are failures here — the
    // instance is gone and the entry point will never appear.
    run.then(
      () => {
        throw new Error(`wasm: the instance exited before publishing globalThis.${name} — see the console for what it printed`)
      },
      // The cause's text is spelled in as well as attached: from a worker this
      // reaches the page as a message alone (./protocol), and what failed is
      // the only useful part — wasm_exec refusing an argv and env too large
      // for the module's memory, say, which throws before main has run.
      (e: unknown) => {
        throw new Error(`wasm: the instance failed before publishing globalThis.${name}${e instanceof Error && e.message !== '' ? `: ${e.message}` : ''}`, { cause: e })
      },
    ),
  ]
  if (timeoutMs > 0) {
    arms.push(
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`wasm: no globalThis.${name} after ${timeoutMs} ms — is that the name the server serves under?`)), timeoutMs)
        // A pending start must not pin a node process the way it would not
        // pin a browser tab.
        unrefTimer(timer)
      }),
    )
  }
  try {
    const serve = await Promise.race(arms)
    if (typeof serve !== 'function') {
      throw new Error(`wasm: globalThis.${name} was set to a ${typeof serve}, not a function taking one port`)
    }
    return serve as ServeFn
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// the Go runtime
// ---------------------------------------------------------------------------

// newGo builds the instance the module will run in. globalThis.Go comes from
// the toolchain's wasm_exec.js, which this package does NOT vendor: it is
// version-coupled to the compiler that produced the module, so a copy here
// would pin the wrong one. Where the realm already has it — a page that loaded
// it as a classic <script>, a test that evaluated it — nothing is fetched.
async function newGo(wasmExec: string): Promise<GoLike> {
  let ctor = goCtor()
  if (ctor === undefined) {
    await loadWasmExec(wasmExec)
    ctor = goCtor()
    if (ctor === undefined) {
      throw new Error(`wasm: ${wasmExec} loaded but defined no globalThis.Go — is that the toolchain's wasm_exec.js?`)
    }
  }
  return new ctor()
}

function goCtor(): (new () => GoLike) | undefined {
  const ctor = (globalThis as unknown as { Go?: new () => GoLike }).Go
  return typeof ctor === 'function' ? ctor : undefined
}

// loadWasmExec fetches and evaluates the JS half of the Go runtime. It is a
// classic script and not a module — it assigns globalThis.Go from inside an
// IIFE — so it is evaluated rather than imported, which in a module worker
// (no importScripts) is the only way in at all. The one failure that matters
// is that it is not being served, and the error says exactly how to fix that:
// nothing else in the whole stack knows the file's name, let alone where it
// comes from.
async function loadWasmExec(url: string): Promise<void> {
  let res: Response
  try {
    res = await fetch(url)
  } catch (e) {
    throw new Error(missingWasmExec(url, String(e)), { cause: e })
  }
  if (!res.ok) throw new Error(missingWasmExec(url, `${res.status} ${res.statusText}`))
  new Function(await res.text())()
}

function missingWasmExec(url: string, why: string): string {
  return (
    `wasm: GET ${url} failed (${why}) — wasm_exec.js is the JS half of the Go runtime, and this package does not ship it: ` +
    "it is version-coupled to the compiler that built your module, so a vendored copy would pin the wrong one. Serve your toolchain's:\n" +
    '  cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" ./public/\n' +
    'or load it yourself before starting — a realm that already has globalThis.Go fetches nothing.'
  )
}

// ---------------------------------------------------------------------------
// instantiation
// ---------------------------------------------------------------------------

async function instantiate(app: WasmApp, imports: WebAssembly.Imports): Promise<WebAssembly.Instance> {
  if (app instanceof WebAssembly.Module) return WebAssembly.instantiate(app, imports)
  if (typeof app === 'string' || app instanceof URL) return fromResponse(fetch(String(app)), String(app), imports)
  return (await WebAssembly.instantiate(app, imports)).instance
}

async function fromResponse(src: Promise<Response>, url: string, imports: WebAssembly.Imports): Promise<WebAssembly.Instance> {
  const res = await src
  if (!res.ok) {
    // The body is the point: a dev server that rebuilds on demand answers a
    // broken build with a 500 whose body is the compiler output, and it is
    // the only thing in the whole failure that names the line that stopped
    // compiling. instantiateStreaming would throw it away.
    const body = await res.text().catch(() => '')
    throw new Error(`wasm: GET ${url} failed: ${res.status} ${res.statusText}${body === '' ? '' : `\n${body}`}`)
  }
  // Streaming compilation only where the response is typed for it.
  // instantiateStreaming refuses anything but application/wasm, and a static
  // server that never heard of wasm answers application/octet-stream — but a
  // body can only be read once, so recovering from that refusal after the
  // fact would mean buffering a clone of the whole module up front on every
  // load, purely to keep a fallback that the header already decides. Read the
  // header instead, and buffer only when it says to.
  if (typeof WebAssembly.instantiateStreaming === 'function' && mimeOf(res) === 'application/wasm') {
    return (await WebAssembly.instantiateStreaming(res, imports)).instance
  }
  return (await WebAssembly.instantiate(await res.arrayBuffer(), imports)).instance
}

function mimeOf(res: Response): string {
  const ct = res.headers.get('content-type') ?? ''
  return (ct.split(';')[0] ?? '').trim().toLowerCase()
}
