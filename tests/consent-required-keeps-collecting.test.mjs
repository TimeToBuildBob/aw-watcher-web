// Independent verification: Firefox update path with consent required but not
// given leaves an already-enabled profile collecting.
//
// Loads the REAL master main.ts, heartbeat.ts, consent.ts, storage.ts and
// popup/main.ts into one shared in-memory browser (storage.local with working
// onChanged). Only network (./client) and tab lookups (./helpers) are stubbed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const SRC_REPO = process.env.SRC_REPO ?? new URL('..', import.meta.url).pathname

function compile(source, mocks, globals = {}) {
    const exports = {}
    vm.runInNewContext(
        ts.transpileModule(source, {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2020,
                esModuleInterop: true,
            },
        }).outputText,
        {
            exports,
            require(name) {
                assert.ok(name in mocks, `Unexpected dependency: ${name}`)
                return mocks[name]
            },
            console: { info() {}, debug() {}, error() {}, warn() {} },
            URL,
            setTimeout,
            ...globals,
        },
    )
    return exports
}
const read = (p) =>
    readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8')
const atTag = (tag, p) =>
    execFileSync('git', ['-C', SRC_REPO, 'show', `${tag}:src/${p}`], {
        encoding: 'utf8',
    })

const noop = { addListener() {}, removeListener() {} }
const tick = () => new Promise((r) => setTimeout(r, 10))

/** One persistent profile: storage.local survives across "SW restarts". */
function makeProfile(state = {}) {
    const changeListeners = new Set()
    return {
        state,
        local: {
            async get(keys) {
                const ks = Array.isArray(keys) ? keys : [keys]
                return Object.fromEntries(
                    ks
                        .filter((k) => state[k] !== undefined)
                        .map((k) => [k, state[k]]),
                )
            },
            async set(data) {
                const changes = {}
                for (const [k, v] of Object.entries(data)) {
                    changes[k] = { oldValue: state[k], newValue: v }
                    state[k] = v
                }
                for (const l of [...changeListeners]) l(changes)
            },
            async remove(k) {
                delete state[k]
            },
            onChanged: {
                addListener: (l) => changeListeners.add(l),
                removeListener: (l) => changeListeners.delete(l),
            },
        },
    }
}

const TAB = {
    id: 7,
    url: 'https://mail.example.com/private-thread',
    title: 'Private thread',
    audible: false,
    incognito: false,
}

/** Boot one background service-worker instance (real main.ts + heartbeat.ts). */
async function bootBackground(profile, { managed, mainSource }) {
    const onInstalled = []
    const onAlarm = []
    const onActivated = []
    const tabsCreated = []
    const sent = []
    const browser = {
        runtime: {
            onInstalled: { addListener: (l) => onInstalled.push(l) },
            onStartup: noop,
            onMessage: noop,
            getURL: (p) => p,
        },
        storage: {
            managed: {
                // Firefox: rejects "Managed storage manifest not found" without policy
                get: async () => {
                    if (managed === 'reject')
                        throw new Error('Managed storage manifest not found')
                    return managed
                },
            },
            local: profile.local,
        },
        tabs: {
            async create(t) {
                tabsCreated.push(t)
            },
            onActivated: { addListener: (l) => onActivated.push(l) },
            onUpdated: noop,
        },
        alarms: {
            create() {},
            onAlarm: { addListener: (l) => onAlarm.push(l) },
        },
    }
    const config = {
        requireConsent: true, // VITE_TARGET_BROWSER === 'firefox'
        isDevelopment: false,
        heartbeat: { alarmName: 'heartbeat', intervalInSeconds: 60 },
    }
    const storage = compile(read('storage.ts'), {
        'webextension-polyfill': browser,
    })
    const heartbeat = compile(read('background/heartbeat.ts'), {
        'webextension-polyfill': browser,
        './helpers': {
            getActiveWindowTab: async () => TAB,
            getTab: async () => TAB,
            getTabs: async () => [TAB],
            getTabGroup: async () => undefined,
        },
        '../config': config,
        'aw-client': {},
        './client': {
            getBucketId: async () => 'aw-watcher-web-firefox_host',
            sendHeartbeat: async (_c, _b, _t, data) => sent.push(data),
        },
        '../storage': storage,
        'deep-equal': require('deep-equal'),
        'punycode.js': require('punycode.js'),
    })
    const mocks = {
        'webextension-polyfill': browser,
        '../config': config,
        './heartbeat': heartbeat,
        './client': {
            getClient: () => ({ baseURL: 'http://127.0.0.1:5600' }),
            loadApiKey: async () => {},
            detectHostname: async () => 'host',
        },
        '../storage': storage,
    }
    // v0.6.0 main.ts has no ./consent import; master does.
    mocks['./consent'] = compile(read('background/consent.ts'), {})
    compile(mainSource ?? read('background/main.ts'), mocks)
    await tick() // let top-level init (waitForEnabled -> initial heartbeat) run
    return {
        sent,
        tabsCreated,
        fireInstalled: async (reason) => {
            for (const l of onInstalled) await l({ reason })
            await tick()
        },
        fireAlarm: async () => {
            for (const l of onAlarm) await l({ name: 'heartbeat' })
        },
        fireActivated: async () => {
            for (const l of onActivated) await l({ tabId: TAB.id, windowId: 1 })
        },
    }
}

async function renderPopup(profile) {
    const browser = { storage: { local: profile.local }, tabs: {}, runtime: {} }
    const storage = compile(read('storage.ts'), {
        'webextension-polyfill': browser,
    })
    class El {
        constructor() {
            this.attrs = new Set()
            this.style = { setProperty() {}, removeProperty() {} }
            this.checked = false
        }
        setAttribute(k) {
            this.attrs.add(k)
        }
        removeAttribute(k) {
            this.attrs.delete(k)
        }
        addEventListener() {}
    }
    class HTMLElement extends El {}
    class HTMLInputElement extends HTMLElement {}
    class HTMLButtonElement extends HTMLElement {}
    class HTMLAnchorElement extends HTMLElement {}
    const els = {
        'status-enabled-checkbox': new HTMLInputElement(),
        'status-consent-btn': new HTMLButtonElement(),
        'webui-link': new HTMLAnchorElement(),
        'settings-btn': new HTMLAnchorElement(),
    }
    compile(
        read('popup/main.ts'),
        {
            'webextension-polyfill': browser,
            '../config': { isDevelopment: false },
            '../storage': storage,
        },
        {
            document: {
                getElementById: (id) => (els[id] ??= new HTMLElement()),
            },
            HTMLElement,
            HTMLInputElement,
            HTMLButtonElement,
            HTMLAnchorElement,
        },
    )
    await tick()
    const cb = els['status-enabled-checkbox']
    return { checked: cb.checked, disabled: cb.attrs.has('disabled') }
}

test('control: v0.6.0 on Firefox WITHOUT any policy (managed.get rejects) does not enable', async () => {
    const p = makeProfile()
    const bg = await bootBackground(p, {
        managed: 'reject',
        mainSource: atTag('v0.6.0', 'background/main.ts'),
    })
    await bg.fireInstalled('install')
    assert.equal(p.state.enabled, undefined)
    assert.equal(bg.tabsCreated.length, 1)
})

for (const managed of [{}, { consentOfflineDataCollection: false }]) {
    test(`v0.6.0-enabled profile (policy ${JSON.stringify(managed)}) -> update to master: no collection without consent`, async () => {
        const p = makeProfile()
        const old = await bootBackground(p, {
            managed,
            mainSource: atTag('v0.6.0', 'background/main.ts'),
        })
        await old.fireInstalled('install')
        assert.equal(
            p.state.enabled,
            true,
            'precondition: v0.6.0 enabled w/o consent',
        )
        assert.equal(p.state.consent, undefined)

        // Extension updated: fresh SW running master code on the same profile.
        const bg = await bootBackground(p, { managed })
        const initial = bg.sent.length
        await bg.fireInstalled('update')
        assert.equal(bg.tabsCreated.length, 1, 'consent tab opened')
        assert.equal(p.state.consentRequired, true)
        // user closes consent tab without choosing; nothing else runs.
        await bg.fireAlarm()
        await bg.fireActivated()
        const popup = await renderPopup(p)
        console.log(
            `  enabled=${p.state.enabled} consent=${p.state.consent} consentRequired=${p.state.consentRequired}` +
                ` initialHeartbeats=${initial} totalSent=${bg.sent.length}` +
                ` popup.checked=${popup.checked} popup.disabled=${popup.disabled}` +
                ` lastUrl=${bg.sent.at(-1)?.url}`,
        )
        assert.equal(
            bg.sent.length,
            0,
            'url/title sent while consent required and not given',
        )
    })
}

test('managed consent revoked (true -> false) then extension update: collection stops', async () => {
    const p = makeProfile()
    const a = await bootBackground(p, {
        managed: { consentOfflineDataCollection: true },
    })
    await a.fireInstalled('install')
    assert.equal(p.state.enabled, true)
    const bg = await bootBackground(p, {
        managed: { consentOfflineDataCollection: false },
    })
    await bg.fireInstalled('update')
    await bg.fireAlarm()
    const popup = await renderPopup(p)
    console.log(
        `  revoked: enabled=${p.state.enabled} consentRequired=${p.state.consentRequired} sent=${bg.sent.length}` +
            ` popup.checked=${popup.checked} popup.disabled=${popup.disabled}`,
    )
    assert.equal(bg.sent.length, 0, 'policy withdrew consent, yet data sent')
})

test('managed consent revoked, NO update (plain browser restart): collection stops', async () => {
    const p = makeProfile()
    const a = await bootBackground(p, {
        managed: { consentOfflineDataCollection: true },
    })
    await a.fireInstalled('install')
    const bg = await bootBackground(p, {
        managed: { consentOfflineDataCollection: false },
    })
    await bg.fireAlarm()
    console.log(
        `  restart-only: consentRequired=${p.state.consentRequired} sent=${bg.sent.length}`,
    )
    assert.equal(bg.sent.length, 0, 'revocation not observed at startup')
})
