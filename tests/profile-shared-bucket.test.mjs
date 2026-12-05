// Repro: two browser profiles with distinct #251 profile names, both open,
// both write into the same aw-watcher-web-<browser>_<host> bucket. Their
// heartbeats interleave, aw-server only merges a heartbeat into the bucket's
// LAST event, so nearly every event ends up with zero duration.
//
// Needs a real aw-server-rust on AW_URL (default http://127.0.0.1:5799).
// Run: node --test tests/profile-shared-bucket.test.mjs
import { after, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { AWClient } from 'aw-client'
import { loadProfile } from './fixture-real-server.mjs'

const AW_URL = process.env.AW_URL ?? 'http://127.0.0.1:5799'
const T0 = Date.parse('2026-12-05T10:00:00Z')
const MIN = 60_000

const profiles = []
after(async () => {
    mock.timers.reset()
    for (const p of profiles) await p.cleanup()
})

async function makeProfile(name, hostname, tab) {
    const p = await loadProfile()
    profiles.push(p)
    p.storage.state.profileName = name
    p.storage.state.hostname = hostname
    p.browser.state.tabs = [
        {
            id: 1,
            active: true,
            incognito: false,
            audible: false,
            groupId: -1,
            ...tab,
        },
    ]
    p.client = new AWClient('aw-client-web', { baseURL: AW_URL, testing: true })
    return p
}

// Fire each profile's 1-minute heartbeat alarm for 10 minutes. The alarms
// of independent extension instances are not phase-aligned: Personal's fires
// 20 s after Work's.
async function runTenMinutes(work, personal) {
    mock.timers.enable({ apis: ['Date'], now: T0 })
    for (let i = 0; i <= 10; i++) {
        mock.timers.setTime(T0 + i * MIN)
        await work.heartbeat.heartbeatAlarmListener(work.client)({
            name: 'heartbeat',
        })
        mock.timers.setTime(T0 + i * MIN + 20_000)
        await personal.heartbeat.heartbeatAlarmListener(personal.client)({
            name: 'heartbeat',
        })
    }
    mock.timers.reset()
}

async function secondsByProfile(bucketIds) {
    const reader = new AWClient('reader', { baseURL: AW_URL, testing: true })
    const totals = {}
    let events = 0
    for (const id of bucketIds) {
        for (const e of await reader.getEvents(id, { limit: -1 })) {
            events++
            totals[e.data.profile] = (totals[e.data.profile] ?? 0) + e.duration
        }
    }
    return { totals, events }
}

const run = Date.now().toString(36)

test('control: same two profiles, separate buckets -> ~600 s each', async () => {
    const work = await makeProfile('work', `ctl-w-${run}`, {
        url: 'https://jira.example/',
        title: 'Jira',
    })
    const personal = await makeProfile('personal', `ctl-p-${run}`, {
        url: 'https://news.example/',
        title: 'News',
    })
    await runTenMinutes(work, personal)
    const { totals, events } = await secondsByProfile([
        `aw-watcher-web-chrome_ctl-w-${run}`,
        `aw-watcher-web-chrome_ctl-p-${run}`,
    ])
    console.log('control', { totals, events })
    assert.equal(totals.work, 600)
    assert.equal(totals.personal, 600)
})

test('two named profiles, one shared bucket -> each should still get ~600 s', async () => {
    const host = `shared-${run}`
    const work = await makeProfile('work', host, {
        url: 'https://jira.example/',
        title: 'Jira',
    })
    const personal = await makeProfile('personal', host, {
        url: 'https://news.example/',
        title: 'News',
    })
    await runTenMinutes(work, personal)
    const { totals, events } = await secondsByProfile([
        `aw-watcher-web-chrome_${host}`,
    ])
    console.log('shared bucket', { totals, events })
    assert.equal(totals.work, 600, `work profile got ${totals.work}s of 600s`)
    assert.equal(
        totals.personal,
        600,
        `personal profile got ${totals.personal}s of 600s`,
    )
})
