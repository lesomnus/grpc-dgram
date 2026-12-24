// The Connect-ES transport (src/transport/connect/index.ts): a standard Connect client
// (createClient) drives all four RPC types over a drpc Conn talking to a drpc
// Server, with header/trailer metadata and ConnectError mapping.

import { create, createFileRegistry, type DescMessage, toJson } from '@bufbuild/protobuf'
import { FieldDescriptorProto_Label, FieldDescriptorProto_Type, FileDescriptorProtoSchema, file_google_protobuf_duration } from '@bufbuild/protobuf/wkt'
import { Code as ConnectCode, ConnectError, createClient } from '@connectrpc/connect'
import { describe, expect, it } from 'vitest'
import { Conn, type ConnOptions, type DetailedStatusError } from '../../conn'
import { createDrpcTransport } from './index'
import { fromService } from '../protobuf-es'
import { Server } from '../../server'
import { Code, StatusError, statusError } from '../../status'
import { EchoBatchResponseSchema, EchoRequestSchema, EchoResponseSchema, EchoService } from '../../testing/gen/echo/echo_pb.js'

const Echo = fromService(EchoService)

async function* iterate<T>(items: T[]): AsyncIterable<T> {
  for (const i of items) yield i
}

// A reliable in-memory pipe wired to a Connect client backed by a drpc Conn.
function connectClient(connOpts: ConnOptions = {}) {
  let server!: Server
  let conn!: Conn
  conn = new Conn({ handle: async (f) => void (await server.handle(f, { peer: 'p' })) }, { reliable: true, ...connOpts })
  server = new Server({ handle: async (f) => void (await conn.handle(f, {})) }, { reliable: true })

  server.register(Echo.once, (req, ctx) => {
    if (req.message === 'boom') throw statusError(Code.INVALID_ARGUMENT, 'bad request')
    if (ctx.metadata?.authorization !== undefined) {
      ctx.setHeader({ 'x-timing': ['header'] })
      ctx.setTrailer({ 'x-timing': ['trailer'] })
    }
    return create(EchoResponseSchema, { message: `echo:${req.message}`, sequence: 0 })
  })
  server.register(Echo.many, async (req, stream) => {
    for (let i = 0; i < req.repeat; i++) {
      await stream.send(create(EchoResponseSchema, { message: `${req.message}#${i}`, sequence: i }))
    }
  })
  server.register(Echo.buff, async (stream) => {
    const items = []
    for await (const req of stream) items.push(create(EchoResponseSchema, { message: req.message }))
    return create(EchoBatchResponseSchema, { items })
  })
  server.register(Echo.live, async (stream) => {
    for await (const req of stream) await stream.send(create(EchoResponseSchema, { message: `echo:${req.message}` }))
  })

  return { conn, client: createClient(EchoService, createDrpcTransport(conn)) }
}

describe('Connect client over drpc', () => {
  it('unary', async () => {
    const { client } = connectClient()
    const res = await client.once({ message: 'hi' })
    expect(res.message).toBe('echo:hi')
  })

  it('server streaming yields the exact sequence', async () => {
    const { client } = connectClient()
    const got: string[] = []
    for await (const res of client.many({ message: 'm', repeat: 3 })) got.push(res.message)
    expect(got).toEqual(['m#0', 'm#1', 'm#2'])
  })

  it('client streaming returns the single response', async () => {
    const { client } = connectClient()
    const res = await client.buff(iterate([{ message: 'a' }, { message: 'b' }, { message: 'c' }]))
    expect(res.items.map((i) => i.message)).toEqual(['a', 'b', 'c'])
  })

  it('bidi streaming echoes interleaved', async () => {
    const { client } = connectClient()
    const got: string[] = []
    for await (const res of client.live(iterate([{ message: 'x' }, { message: 'y' }]))) got.push(res.message)
    expect(got).toEqual(['echo:x', 'echo:y'])
  })

  it('maps a drpc StatusError to a ConnectError with the same code', async () => {
    const { client } = connectClient()
    const err = await client.once({ message: 'boom' }).catch((e) => e)
    expect(err).toBeInstanceOf(ConnectError)
    expect(err.code).toBe(ConnectCode.InvalidArgument)
    expect(err.rawMessage).toBe('bad request')
  })

  it('carries request metadata to the server and response header/trailer back', async () => {
    const { client } = connectClient()
    let header: Headers | undefined
    let trailer: Headers | undefined
    const res = await client.once(
      { message: 'hi' },
      {
        headers: { authorization: 'token' },
        onHeader: (h) => (header = h),
        onTrailer: (t) => (trailer = t),
      },
    )
    expect(res.message).toBe('echo:hi')
    expect(header?.get('x-timing')).toBe('header')
    expect(trailer?.get('x-timing')).toBe('trailer')
  })

  it('binary metadata reaches the Connect client without crashing the call', async () => {
    // Since the 2026-07-25 round a handler cannot even set metadata gRPC would reject
    // (§11 validation), so the old hazard — arbitrary strings meeting
    // Headers.append — can now only arrive as BINARY metadata, whose base64
    // is header-safe, or from a non-conforming peer. Both must deliver the
    // message and keep whatever is representable (audit regression).
    let server!: Server
    let conn!: Conn
    conn = new Conn({ handle: async (f) => void (await server.handle(f, { peer: 'p' })) }, { reliable: true })
    server = new Server({ handle: async (f) => void (await conn.handle(f, {})) }, { reliable: true })
    server.register(Echo.once, (_req, ctx) => {
      // 'AAH/' is base64 for 0x00 0x01 0xff — octets no text header could hold.
      ctx.setHeader({ 'x-good': ['ok'], 'x-raw-bin': ['AAH/'] })
      ctx.setTrailer({ 'x-trailer': ['fine'] })
      return create(EchoResponseSchema, { message: 'echo:hi' })
    })
    const client = createClient(EchoService, createDrpcTransport(conn))
    let header: Headers | undefined
    let trailer: Headers | undefined
    const res = await client.once({ message: 'hi' }, { onHeader: (h) => (header = h), onTrailer: (t) => (trailer = t) })
    expect(res.message).toBe('echo:hi') // the call succeeded, message delivered
    expect(header?.get('x-good')).toBe('ok')
    expect(header?.get('x-raw-bin')).toBe('AAH/') // binary rides as base64
    expect(trailer?.get('x-trailer')).toBe('fine')
  })

  it('metadata gRPC would reject fails the call at the server, not the codec', async () => {
    // §11: the validation gate is the API boundary. A newline in a text value
    // is INTERNAL there — it never reaches the wire, and never reaches
    // Headers.append as a TypeError.
    let server!: Server
    let conn!: Conn
    conn = new Conn({ handle: async (f) => void (await server.handle(f, { peer: 'p' })) }, { reliable: true })
    server = new Server({ handle: async (f) => void (await conn.handle(f, {})) }, { reliable: true })
    server.register(Echo.once, (_req, ctx) => {
      ctx.setHeader({ 'x-newline': ['a\nb'] })
      return create(EchoResponseSchema, { message: 'unreachable' })
    })
    const client = createClient(EchoService, createDrpcTransport(conn))
    await expect(client.once({ message: 'hi' })).rejects.toThrow(/non-printable/)
  })

  it('a method the server never registered surfaces as UNIMPLEMENTED', async () => {
    // A bare server that registers only `many`, so `once` is unknown (§13).
    let server!: Server
    let conn!: Conn
    conn = new Conn({ handle: async (f) => void (await server.handle(f, { peer: 'p' })) }, { reliable: true })
    server = new Server({ handle: async (f) => void (await conn.handle(f, {})) }, { reliable: true })
    server.register(Echo.many, async () => {})
    const client = createClient(EchoService, createDrpcTransport(conn))
    const err = await client.once({ message: 'x' }).catch((e) => e)
    expect(err).toBeInstanceOf(ConnectError)
    expect(err.code).toBe(ConnectCode.Unimplemented)
  })
})

// gate is a promise a handler parks on until the test opens it.
function gate() {
  let open!: () => void
  const wait = new Promise<void>((res) => (open = res))
  return { wait, open }
}

// settled reports whether p has settled once the pipe has had time to carry
// every frame already sent; a stream() still waiting stays false.
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false
  p.then(
    () => (done = true),
    () => (done = true),
  )
  for (let i = 0; i < 50; i++) await new Promise((res) => setTimeout(res, 0))
  return done
}

// A reliable in-memory pipe whose server has only what register gives it.
function bare(register: (server: Server) => void) {
  let server!: Server
  let conn!: Conn
  conn = new Conn({ handle: async (f) => void (await server.handle(f, { peer: 'p' })) }, { reliable: true })
  server = new Server({ handle: async (f) => void (await conn.handle(f, {})) }, { reliable: true })
  register(server)
  const transport = createDrpcTransport(conn)
  return { transport, client: createClient(EchoService, transport) }
}

describe('response header timing (#49)', () => {
  it('a server stream that sends its header and waits reaches onHeader before any message', async () => {
    const g = gate()
    const { client } = bare((server) =>
      server.register(Echo.many, async (req, stream, ctx) => {
        await ctx.sendHeader({ 'x-watch': ['ready'] })
        await g.wait
        for (let i = 0; i < req.repeat; i++) await stream.send(create(EchoResponseSchema, { message: `${req.message}#${i}` }))
        ctx.setTrailer({ 'x-t': ['done'] })
      }),
    )
    const events: string[] = []
    let header: Headers | undefined
    let trailer: Headers | undefined
    const sawHeader = gate()
    const opts = {
      onHeader: (h: Headers) => {
        header = h
        events.push('header')
        sawHeader.open()
      },
      onTrailer: (t: Headers) => (trailer = t),
    }
    const it = client.many({ message: 'w', repeat: 2 }, opts)[Symbol.asyncIterator]()
    const first = it.next()
    await sawHeader.wait // never opens where the header waits for a message: the test times out
    expect(header?.get('x-watch')).toBe('ready')
    expect(await settled(first)).toBe(false) // no message yet: the handler is parked
    g.open()
    const got: string[] = []
    for (let r = await first; !r.done; r = await it.next()) {
      events.push('message')
      got.push(r.value.message)
    }
    expect(got).toEqual(['w#0', 'w#1'])
    expect(events).toEqual(['header', 'message', 'message'])
    expect(trailer?.get('x-t')).toBe('done')
  })

  it('stream() returns the iterable once the header is in, with the messages still to come', async () => {
    const g = gate()
    const { transport } = bare((server) =>
      server.register(Echo.many, async (req, stream, ctx) => {
        await ctx.sendHeader({ 'x-watch': ['ready'] })
        await g.wait
        await stream.send(create(EchoResponseSchema, { message: req.message }))
      }),
    )
    const p = transport.stream(EchoService.method.many, undefined, undefined, undefined, iterate([{ message: 'm', repeat: 1 }]))
    expect(await settled(p)).toBe(true)
    const res = await p
    expect(res.header.get('x-watch')).toBe('ready')
    g.open()
    const got: string[] = []
    for await (const m of res.message) got.push(m.message)
    expect(got).toEqual(['m'])
  })

  it('a stream with no header frame resolves at its first message, as before', async () => {
    // Also the guard on the reliable-mode creation ack: an H whose header
    // field is absent is not the header having arrived (§8).
    const g = gate()
    const { transport } = bare((server) =>
      server.register(Echo.many, async (req, stream, ctx) => {
        await g.wait
        ctx.setHeader({ 'x-late': ['first-frame'] }) // rides the first data frame
        await stream.send(create(EchoResponseSchema, { message: req.message }))
      }),
    )
    const p = transport.stream(EchoService.method.many, undefined, undefined, undefined, iterate([{ message: 'm', repeat: 1 }]))
    expect(await settled(p)).toBe(false)
    g.open()
    const res = await p
    expect(res.header.get('x-late')).toBe('first-frame')
    const got: string[] = []
    for await (const m of res.message) got.push(m.message)
    expect(got).toEqual(['m'])
  })

  it('a stream that never sets a header reports an empty one with its first message', async () => {
    const { client } = bare((server) =>
      server.register(Echo.many, async (req, stream) => {
        await stream.send(create(EchoResponseSchema, { message: req.message }))
      }),
    )
    let header: Headers | undefined
    const got: string[] = []
    for await (const m of client.many({ message: 'm', repeat: 1 }, { onHeader: (h) => (header = h) })) got.push(m.message)
    expect(got).toEqual(['m'])
    expect([...(header as Headers).keys()]).toEqual([])
  })

  it('an error before anything else rejects stream() with header and trailer metadata', async () => {
    const { transport } = bare((server) =>
      server.register(Echo.many, async (_req, _stream, ctx) => {
        ctx.setHeader({ 'x-h': ['on-terminal'] })
        ctx.setTrailer({ 'x-t': ['why'] })
        throw statusError(Code.FAILED_PRECONDITION, 'not watching')
      }),
    )
    const err = await transport.stream(EchoService.method.many, undefined, undefined, undefined, iterate([{ message: 'm', repeat: 1 }])).catch((e) => e)
    expect(err).toBeInstanceOf(ConnectError)
    expect(err.code).toBe(ConnectCode.FailedPrecondition)
    expect(err.metadata.get('x-h')).toBe('on-terminal')
    expect(err.metadata.get('x-t')).toBe('why')
  })

  it('a header and then an error: onHeader runs, then the iterable throws with the metadata', async () => {
    const g = gate()
    const { client } = bare((server) =>
      server.register(Echo.many, async (_req, _stream, ctx) => {
        await ctx.sendHeader({ 'x-watch': ['ready'] })
        await g.wait
        ctx.setTrailer({ 'x-t': ['why'] })
        throw statusError(Code.ABORTED, 'watch lost')
      }),
    )
    let header: Headers | undefined
    const sawHeader = gate()
    const opts = {
      onHeader: (h: Headers) => {
        header = h
        sawHeader.open()
      },
    }
    const it = client.many({ message: 'm', repeat: 1 }, opts)[Symbol.asyncIterator]()
    const first = it.next().catch((e) => e)
    await sawHeader.wait
    expect(header?.get('x-watch')).toBe('ready')
    g.open()
    const err = await first
    expect(err).toBeInstanceOf(ConnectError)
    expect(err.code).toBe(ConnectCode.Aborted)
    expect(err.metadata.get('x-watch')).toBe('ready')
    expect(err.metadata.get('x-t')).toBe('why')
  })

  it('cancelling a call that waits for its response rejects stream()', async () => {
    const g = gate()
    const { transport } = bare((server) => server.register(Echo.many, () => g.wait))
    const ac = new AbortController()
    const p = transport.stream(EchoService.method.many, ac.signal, undefined, undefined, iterate([{ message: 'm', repeat: 1 }])).catch((e) => e)
    expect(await settled(p)).toBe(false)
    ac.abort()
    const err = await p
    expect(err).toBeInstanceOf(ConnectError)
    expect(err.code).toBe(ConnectCode.Canceled)
    g.open()
  })

  it('cancelling after the header ends the iteration', async () => {
    const g = gate()
    const { transport } = bare((server) =>
      server.register(Echo.many, async (_req, _stream, ctx) => {
        await ctx.sendHeader({ 'x-watch': ['ready'] })
        await g.wait
      }),
    )
    const ac = new AbortController()
    const res = await transport.stream(EchoService.method.many, ac.signal, undefined, undefined, iterate([{ message: 'm', repeat: 1 }]))
    expect(res.header.get('x-watch')).toBe('ready')
    const next = res.message[Symbol.asyncIterator]().next().catch((e) => e)
    ac.abort()
    const err = await next
    expect(err).toBeInstanceOf(ConnectError)
    expect(err.code).toBe(ConnectCode.Canceled)
    g.open()
  })

  it('client streaming reads a header set on the terminal before it returns', async () => {
    const { client } = bare((server) =>
      server.register(Echo.buff, async (stream, ctx) => {
        const items = []
        for await (const req of stream) items.push(create(EchoResponseSchema, { message: req.message }))
        ctx.setHeader({ 'x-h': ['cs'] })
        return create(EchoBatchResponseSchema, { items })
      }),
    )
    let header: Headers | undefined
    const res = await client.buff(iterate([{ message: 'a' }, { message: 'b' }]), { onHeader: (h) => (header = h) })
    expect(res.items.map((i) => i.message)).toEqual(['a', 'b'])
    expect(header?.get('x-h')).toBe('cs')
  })

  it('bidi reads the header before the first message', async () => {
    const { client } = bare((server) =>
      server.register(Echo.live, async (stream, ctx) => {
        await ctx.sendHeader({ 'x-h': ['bidi'] })
        for await (const req of stream) await stream.send(create(EchoResponseSchema, { message: `echo:${req.message}` }))
      }),
    )
    const events: string[] = []
    const opts = { onHeader: (h: Headers) => events.push(`header:${h.get('x-h')}`) }
    for await (const m of client.live(iterate([{ message: 'x' }, { message: 'y' }]), opts)) events.push(m.message)
    expect(events).toEqual(['header:bidi', 'echo:x', 'echo:y'])
  })
})

// The parts of google/rpc/error_details.proto the cases below read, with the
// field numbers of the original. No dependency here ships the generated file,
// and findDetails takes any message descriptor.
const errorDetails = (() => {
  const { MESSAGE, STRING } = FieldDescriptorProto_Type
  const { OPTIONAL, REPEATED } = FieldDescriptorProto_Label
  const str = (name: string, number: number) => ({ name, jsonName: name, number, type: STRING, label: OPTIONAL })
  const file = create(FileDescriptorProtoSchema, {
    name: 'google/rpc/error_details.proto',
    package: 'google.rpc',
    syntax: 'proto3',
    dependency: ['google/protobuf/duration.proto'],
    messageType: [
      { name: 'ErrorInfo', field: [str('reason', 1), str('domain', 2)] },
      { name: 'RetryInfo', field: [{ name: 'retry_delay', jsonName: 'retryDelay', number: 1, type: MESSAGE, label: OPTIONAL, typeName: '.google.protobuf.Duration' }] },
      {
        name: 'BadRequest',
        field: [{ name: 'field_violations', jsonName: 'fieldViolations', number: 1, type: MESSAGE, label: REPEATED, typeName: '.google.rpc.BadRequest.FieldViolation' }],
        nestedType: [{ name: 'FieldViolation', field: [str('field', 1), str('description', 2)] }],
      },
    ],
  })
  return createFileRegistry(file, (name) => (name === 'google/protobuf/duration.proto' ? file_google_protobuf_duration : undefined))
})()

function rpcSchema(name: string): DescMessage {
  const desc = errorDetails.getMessage(`google.rpc.${name}`)
  if (desc === undefined) throw new Error(`no google.rpc.${name}`)
  return desc
}

describe('status details on the ConnectError (#54)', () => {
  // Marshaled by hand, so the schemas above decode bytes they did not write.
  const ascii = (s: string) => [...new TextEncoder().encode(s)]
  const badRequest = new Uint8Array([0x0a, 0x0f, 0x0a, 0x04, ...ascii('name'), 0x12, 0x07, ...ascii('too big')])
  const errorInfo = new Uint8Array([0x0a, 0x04, ...ascii('BUSY'), 0x12, 0x04, ...ascii('test')])
  const retryInfo = new Uint8Array([0x0a, 0x02, 0x08, 0x03]) // retry_delay { seconds: 3 }

  function refused() {
    const err: DetailedStatusError = statusError(Code.INVALID_ARGUMENT, 'refused')
    err.details = [
      { typeUrl: 'type.googleapis.com/google.rpc.BadRequest', value: badRequest },
      { typeUrl: 'type.googleapis.com/google.rpc.ErrorInfo', value: errorInfo },
      { typeUrl: 'type.googleapis.com/google.rpc.RetryInfo', value: retryInfo },
    ]
    return err
  }

  function expectDetails(err: unknown) {
    if (!(err instanceof ConnectError)) throw new Error(`not a ConnectError: ${String(err)}`)
    expect(err.code).toBe(ConnectCode.InvalidArgument)
    expect(err.rawMessage).toBe('refused')
    const found = (name: string) => err.findDetails(rpcSchema(name)).map((m) => toJson(rpcSchema(name), m))
    expect(found('BadRequest')).toEqual([{ fieldViolations: [{ field: 'name', description: 'too big' }] }])
    expect(found('ErrorInfo')).toEqual([{ reason: 'BUSY', domain: 'test' }])
    expect(found('RetryInfo')).toEqual([{ retryDelay: '3s' }])
    // The incoming form connect-es gives an error it read from a response.
    expect(err.details).toEqual([
      { type: 'google.rpc.BadRequest', value: badRequest },
      { type: 'google.rpc.ErrorInfo', value: errorInfo },
      { type: 'google.rpc.RetryInfo', value: retryInfo },
    ])
    expect(err.cause).toBeInstanceOf(StatusError)
  }

  it('unary', async () => {
    const { client } = bare((server) =>
      server.register(Echo.once, () => {
        throw refused()
      }),
    )
    expectDetails(await client.once({ message: 'x' }).catch((e) => e))
  })

  it('a stream that fails before anything else', async () => {
    const { transport } = bare((server) =>
      server.register(Echo.many, async () => {
        throw refused()
      }),
    )
    const input = iterate([{ message: 'm', repeat: 1 }])
    expectDetails(await transport.stream(EchoService.method.many, undefined, undefined, undefined, input).catch((e) => e))
  })

  it('a stream that ends with an error after a message', async () => {
    const { client } = bare((server) =>
      server.register(Echo.many, async (req, stream) => {
        await stream.send(create(EchoResponseSchema, { message: req.message }))
        throw refused()
      }),
    )
    const got: string[] = []
    let err: unknown
    try {
      for await (const m of client.many({ message: 'm', repeat: 1 })) got.push(m.message)
    } catch (e) {
      err = e
    }
    expect(got).toEqual(['m'])
    expectDetails(err)
  })

  it('a status without details leaves none', async () => {
    const { client } = connectClient()
    const err = await client.once({ message: 'boom' }).catch((e) => e)
    expect(err).toBeInstanceOf(ConnectError)
    expect(err.details).toEqual([])
  })
})

describe('native interceptors under the Connect transport', () => {
  // The drpc transport sits at the centre of Connect's onion: a Conn's own
  // interceptor chain runs inside whatever Connect wraps around it, and what
  // it adds still rides the OPEN.
  it('a Conn interceptor sees and shapes every Connect call', async () => {
    const methods: string[] = []
    const { client } = connectClient({
      unaryInterceptors: [
        async (req, call, next) => {
          methods.push(call.desc.path)
          call.opts = { ...call.opts, metadata: { ...call.opts.metadata, authorization: ['bearer t'] } }
          return next(req, call)
        },
      ],
      streamInterceptors: [
        (call, next) => {
          methods.push(call.desc.path)
          return next(call)
        },
      ],
    })
    const res = await client.once({ message: 'hi' })
    expect(res.message).toBe('echo:hi')
    const got: string[] = []
    for await (const r of client.many({ message: 'm', repeat: 2 })) got.push(r.message)
    expect(got).toEqual(['m#0', 'm#1'])
    expect(methods).toEqual(['/echo.EchoService/Once', '/echo.EchoService/Many'])
  })
})
