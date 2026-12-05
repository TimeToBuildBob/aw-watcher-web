// Repro: sync-status notifications and popup "Last sync" on the real
// src/storage.ts + src/background/{client,helpers}.ts, with only
// webextension-polyfill (in-memory storage.local + notifications), config,
// aw-client and p-retry (no backoff delays) stubbed.
//
// Run with: node --test tests/sync-status-fresh-install.test.mjs
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const SRC = fileURLToPath(new URL('../src/', import.meta.url))

const STUB_BROWSER = `
export const store = {}
export const notifications = []
const listeners = new Set()
const browser = {
  runtime: { getURL: (p) => p },
  notifications: { create: async (opts) => { notifications.push(opts.title) } },
  storage: {
    local: {
      async get(keys) {
        const ks = typeof keys === 'string' ? [keys] : keys
        const out = {}
        for (const k of ks) if (k in store) out[k] = structuredClone(store[k])
        return out
      },
      async set(obj) {
        const changes = {}
        for (const [k, v] of Object.entries(obj)) {
          changes[k] = { oldValue: store[k], newValue: v }
          store[k] = structuredClone(v)
        }
        for (const l of listeners) l(changes)
      },
      async remove(k) { delete store[k] },
      onChanged: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) },
    },
  },
}
export default browser
`
const STUB_CONFIG = `export default { isDevelopment: false, heartbeat: { alarmName: 'heartbeat', intervalInSeconds: 60 } }`
const STUB_AW_CLIENT = `export class FetchError extends Error {}\nexport class AWClient {}`
const STUB_P_RETRY = `
export default async function retry(fn, opts = {}) {
  const retries = opts.retries ?? 10
  let lastError
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try { return await fn(attempt) } catch (error) {
      lastError = error
      if (opts.onFailedAttempt) await opts.onFailedAttempt(error)
    }
  }
  throw lastError
}
`
const MAP = {
    'webextension-polyfill': './stub-browser.mjs',
    'aw-client': './stub-aw-client.mjs',
    'p-retry': './stub-p-retry.mjs',
    '../config': './stub-config.mjs',
    '../storage': './storage.mjs',
    './browserFork': './browserFork.mjs',
    './helpers': './helpers.mjs',
}
const tr = (src, fileName) =>
    ts
        .transpileModule(src, {
            fileName,
            compilerOptions: {
                target: ts.ScriptTarget.ES2022,
                module: ts.ModuleKind.ESNext,
                isolatedModules: true,
            },
        })
        .outputText.replace(
            /(\bfrom\s+|\bimport\s+)(['"])([^'"]+)\2/g,
            (_, kw, q, s) => {
                if (!(s in MAP)) throw new Error('unmapped ' + s)
                return `${kw}${q}${MAP[s]}${q}`
            },
        )

const dir = await mkdtemp(join(tmpdir(), 'aw-sync-'))
after(() => rm(dir, { recursive: true, force: true }))
for (const [n, s] of Object.entries({
    'stub-browser.mjs': STUB_BROWSER,
    'stub-config.mjs': STUB_CONFIG,
    'stub-aw-client.mjs': STUB_AW_CLIENT,
    'stub-p-retry.mjs': STUB_P_RETRY,
}))
    await writeFile(join(dir, n), s)
for (const [n, p] of [
    ['storage', 'storage.ts'],
    ['browserFork', 'background/browserFork.ts'],
    ['helpers', 'background/helpers.ts'],
    ['client', 'background/client.ts'],
])
    await writeFile(
        join(dir, `${n}.mjs`),
        tr(await readFile(join(SRC, p), 'utf8'), p),
    )
const load = (n) => import(pathToFileURL(join(dir, n)).href)
const stub = await load('stub-browser.mjs')
const client = await load('client.mjs')
const storage = await load('storage.mjs')

const down = {
    heartbeat: async () => {
        throw new TypeError('Failed to fetch')
    },
    ensureBucket: async () => {
        throw new TypeError('Failed to fetch')
    },
}
const up = { heartbeat: async () => {}, ensureBucket: async () => {} }
const send = (c) =>
    client.sendHeartbeat(
        c,
        'aw-watcher-web-chrome_host',
        new Date(),
        { url: 'https://a/', title: 'A' },
        80,
    )

beforeEach(() => {
    for (const k of Object.keys(stub.store)) delete stub.store[k]
    stub.notifications.length = 0
    stub.store.hostname = 'host'
    stub.store.browserName = 'chrome'
    for (const m of ['debug', 'info', 'warn', 'error'])
        mock.method(console, m, () => {})
})
afterEach(() => mock.restoreAll())

test('control: after a prior success, an outage is announced', async () => {
    await send(up)
    stub.notifications.length = 0
    await send(down)
    assert.deepEqual(stub.notifications, ['Unable to send event to server'])
})

test('fresh install with server unreachable: user is told sends are failing', async () => {
    // Fresh install: no lastSyncSuccess in storage yet. Server is down / wrong
    // port / auth enabled and no key. Every heartbeat fails.
    await send(down)
    await send(down)
    await send(down)
    assert.equal((await storage.getSyncStatus()).success, false)
    assert.deepEqual(
        stub.notifications,
        ['Unable to send event to server'],
        'no failure notification was ever emitted on a fresh install',
    )
})

test('fresh install: "Now connected again" is not shown without a prior disconnect notice', async () => {
    await send(down)
    await send(up)
    assert.ok(
        !(
            stub.notifications.length === 1 &&
            stub.notifications[0] === 'Now connected again'
        ),
        `notifications: ${JSON.stringify(stub.notifications)}`,
    )
})

test('popup "Last sync" reflects the last successful sync, not the last failed attempt', async () => {
    await send(up)
    const lastGood = (await storage.getSyncStatus()).date
    await new Promise((r) => setTimeout(r, 20))
    await send(down) // server goes down
    const s = await storage.getSyncStatus()
    assert.equal(s.success, false)
    assert.equal(
        s.date,
        lastGood,
        `popup shows "Last sync: ${s.date}" though last success was ${lastGood}`,
    )
})
