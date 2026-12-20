// package.json's `sideEffects`, against a bundler that honours it. An app's
// worker file is the one line `import '@lesomnus/grpc-dgram/wasm/worker'`: the
// module is imported for what it does when evaluated (src/wasm/worker.ts
// registers the `message` listener and calls serveIn), and nothing is taken
// from it by name. A bundler told the module has no side effects drops that
// import, and the built worker never answers `start` — open() then never
// settles (#52). A dev server does not tree-shake, so only a production build
// shows it, and only a test like this one catches it before an app does.
//
// The package is built from this tree into a scratch node_modules with the
// repository's own tsdown config, beside a copy of package.json, so the bundle
// below resolves `@lesomnus/grpc-dgram/...` through `exports` and reads
// `sideEffects` exactly as it would for an installed copy. The bundler is
// rolldown (re-exported by tsdown), the engine under Vite's production build,
// with tree-shaking on as it is by default.
//
// The converse is asserted too: every other entry, imported bare, bundles to
// nothing. That is what keeps the list narrow — a `sideEffects: true` would
// pass the first test and fail these.

import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build, Rolldown } from 'tsdown'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pkg from '../package.json' with { type: 'json' }

const root = resolve(import.meta.dirname, '..')
const scratch = mkdtempSync(join(tmpdir(), 'grpc-dgram-sideeffects-'))
const installed = join(scratch, 'node_modules', pkg.name)

beforeAll(async () => {
  mkdirSync(installed, { recursive: true })
  cpSync(join(root, 'package.json'), join(installed, 'package.json'))
  await build({
    cwd: root,
    config: join(root, 'tsdown.config.ts'),
    outDir: join(installed, 'dist'),
    dts: false,
    logLevel: 'silent',
  })
}, 60_000)

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

// bundle builds a one-line entry importing `spec` bare, as an app's file
// would, and returns the code of every chunk it produced.
async function bundle(spec: string): Promise<string> {
  const entry = join(scratch, 'entry.js')
  writeFileSync(entry, `import '${spec}'\n`)
  const out = await Rolldown.build({
    cwd: scratch,
    input: entry,
    // Only this package is bundled; its peers and node's builtins are not
    // installed in the scratch tree and are not what is under test.
    external: (id) => !id.startsWith('.') && !id.startsWith('/') && id !== pkg.name && !id.startsWith(`${pkg.name}/`),
    write: false,
    logLevel: 'silent',
  })
  return out.output.map((o) => (o.type === 'chunk' ? o.code : '')).join('\n')
}

describe('sideEffects', () => {
  it('keeps a bare import of ./wasm/worker', async () => {
    const code = await bundle(`${pkg.name}/wasm/worker`)
    // serveIn's listener registration and its answer to a second start: the
    // worker's own code, present only if the module survived.
    expect(code).toContain('addEventListener("message"')
    expect(code).toContain('this worker already runs an instance')
  })

  const others = Object.keys(pkg.exports).filter((sub) => sub !== './wasm/worker' && sub !== './package.json')
  it.each(others)('drops a bare import of %s', async (sub) => {
    const code = await bundle(sub === '.' ? pkg.name : `${pkg.name}/${sub.slice(2)}`)
    expect(code.trim()).toBe('')
  })
})
