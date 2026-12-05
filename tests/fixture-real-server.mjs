// Loads one isolated copy of the real background modules (heartbeat, helpers,
// browserFork, client) per simulated browser profile. Each profile gets its own
// module instances (own heartbeat queue) and its own storage, exactly like two
// extension instances in two browser profiles. Only webextension-polyfill,
// ../storage and ../config are stubbed; aw-client, p-retry, deep-equal and
// punycode are the real packages, and heartbeats go to a real aw-server-rust.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const SRC_DIR = fileURLToPath(new URL('../src/background/', import.meta.url))
const require = createRequire(import.meta.url)

const STUB_BROWSER = `
export const state = { tabs: [] }
const browser = {
  tabs: {
    get: async (id) => state.tabs.find((t) => t.id === id),
    query: async (q = {}) => (q.active ? state.tabs.filter((t) => t.active) : [...state.tabs]),
  },
  runtime: { getURL: (p) => p },
  notifications: { create: () => {} },
}
export default browser
`

const STUB_STORAGE = `
export const state = {
  enabled: true, heartbeatData: undefined, browserName: 'chrome',
  browserNameUserSelected: false, hostname: undefined, profileName: undefined,
  sync: { success: undefined },
}
export const getEnabled = async () => state.enabled
export const getProfileName = async () => state.profileName
export const getHeartbeatData = async () => state.heartbeatData
export const setHeartbeatData = async (d) => { state.heartbeatData = structuredClone(d) }
export const getBrowserName = async () => state.browserName
export const getBrowserNameUserSelected = async () => state.browserNameUserSelected
export const setBrowserName = async (n) => { state.browserName = n }
export const getHostname = async () => state.hostname
export const getApiKey = async () => undefined
export const getSyncStatus = async () => ({ ...state.sync })
export const setSyncStatus = async (s) => { state.sync = { success: s } }
`

const STUB_CONFIG = `export default { isDevelopment: true, heartbeat: { alarmName: 'heartbeat', intervalInSeconds: 60 } }`

const MODULE_MAP = {
    'webextension-polyfill': './stub-browser.mjs',
    '../config': './stub-config.mjs',
    '../storage': './stub-storage.mjs',
    './helpers': './helpers.mjs',
    './browserFork': './browserFork.mjs',
    './client': './client.mjs',
    'aw-client': pathToFileURL(require.resolve('aw-client')).href,
    'p-retry': pathToFileURL(require.resolve('p-retry')).href,
    'deep-equal': pathToFileURL(require.resolve('deep-equal')).href,
    'punycode.js': pathToFileURL(require.resolve('punycode.js')).href,
}

const transpile = (source, fileName) =>
    ts.transpileModule(source, {
        fileName,
        compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            isolatedModules: true,
        },
    }).outputText

const rewriteImports = (js) =>
    js.replace(/(\bfrom\s+|\bimport\s+)(['"])([^'"]+)\2/g, (_, kw, q, spec) => {
        if (!(spec in MODULE_MAP)) throw new Error(`Unmapped import: ${spec}`)
        return `${kw}${q}${MODULE_MAP[spec]}${q}`
    })

export async function loadProfile() {
    const dir = await mkdtemp(join(tmpdir(), 'aw-profile-'))
    for (const [name, src] of Object.entries({
        'stub-browser.mjs': STUB_BROWSER,
        'stub-storage.mjs': STUB_STORAGE,
        'stub-config.mjs': STUB_CONFIG,
    }))
        await writeFile(join(dir, name), src)
    for (const name of ['browserFork', 'helpers', 'client', 'heartbeat']) {
        const src = await readFile(join(SRC_DIR, `${name}.ts`), 'utf8')
        await writeFile(
            join(dir, `${name}.mjs`),
            rewriteImports(transpile(src, `${name}.ts`)),
        )
    }
    const load = (n) => import(pathToFileURL(join(dir, n)).href)
    return {
        dir,
        cleanup: () => rm(dir, { recursive: true, force: true }),
        heartbeat: await load('heartbeat.mjs'),
        browser: await load('stub-browser.mjs'),
        storage: await load('stub-storage.mjs'),
    }
}
