import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { hasFreshAgyModelActivity } from '../src/host/agy-log.ts'
import { StreamJsonParser } from '../src/host/parser.ts'
import { RunRecording } from '../src/host/recording.ts'
import { EventMapper } from '../src/host/mapper.ts'
import { redactLine } from '../src/host/diagnostics.ts'
import { resolveLocalMediaPath } from '../src/host/media-route.ts'
import { parseWindowsProxyServer } from '../src/host/wincred.ts'
import { readJsonBody } from '../src/host/read-json-body.ts'
import { AccountPoolManager } from '../src/host/pool.ts'
import { acquireCrossProcessSlotLock, slotLockFilePath } from '../src/host/credential-slot.ts'
import { startAgyProcess } from '../src/host/runner.ts'
import { AgyAdapter } from '../src/host/adapter.ts'
import { RunRegistry } from '../src/host/recording.ts'
import { ModelCatalog } from '../src/host/models.ts'
import { SessionStore } from '../src/host/sessions.ts'
import { defaultConfig, Err } from '../src/common/types.ts'

test('hasFreshAgyModelActivity detects new streamGenerateContent and ignores keepalives', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-log-act-'))
  try {
    const logDir = join(home, '.gemini', 'antigravity-cli', 'log')
    mkdirSync(logDir, { recursive: true })
    const oldLog = 'cli-20260101_000000.log'
    writeFileSync(join(logDir, oldLog), 'streamGenerateContent old\n', 'utf8')
    const before = new Set([oldLog])
    const offsets = new Map<string, number>()

    assert.equal(hasFreshAgyModelActivity(home, before, offsets), false)

    const curLog = join(logDir, 'cli-20261229_120000.log')
    writeFileSync(curLog, 'loadCodeAssist\nfetchAvailableModels\n', 'utf8')
    assert.equal(hasFreshAgyModelActivity(home, before, offsets), false)

    appendFileSync(curLog, 'http_helpers.go:974] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse\n', 'utf8')
    assert.equal(hasFreshAgyModelActivity(home, before, offsets), true)

    // No new bytes -> false again so genuinely hung streams still time out.
    assert.equal(hasFreshAgyModelActivity(home, before, offsets), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('parser reads status fallback when state is absent', () => {
  const p = new StreamJsonParser()
  const evs = p.feed(JSON.stringify({
    event: 'step_update',
    step_update: { step_index: 1, step_type: 'tool', status: 'ACTIVE', tool_info: { name: 'run_command' } },
  }) + '\n')
  assert.equal(evs.length, 1)
  assert.equal(evs[0]?.kind, 'step')
  if (evs[0]?.kind === 'step') assert.equal(evs[0].state, 'ACTIVE')
})

test('RunRecording.hasResult stays false after init and flips true only on result', () => {
  const rec = new RunRecording('r1')
  rec.append({ kind: 'init', conversationId: 'conv-1', raw: {} })
  assert.equal(rec.conversationId, 'conv-1')
  assert.equal(rec.hasResult, false)
  rec.append({ kind: 'result', ok: true, response: 'hi', error: undefined, conversationId: 'conv-1', usage: {}, raw: {} })
  assert.equal(rec.hasResult, true)
})

test('EventMapper handles subagent fragments and COMPLETED terminal tool state', () => {
  const m = new EventMapper({ runId: 'r1', cutOnTool: true })
  const c1 = [...m.map({ kind: 'step', stepKey: 's1', stepKind: 'subagent', text: 'a', fragment: true, raw: {} }, 0)]
  const c2 = [...m.map({ kind: 'step', stepKey: 's1', stepKind: 'subagent', text: 'a', fragment: true, raw: {} }, 1)]
  const text1 = c1.map((c) => c.type === 'reasoning-delta' ? c.text : '').join('')
  const text2 = c2.map((c) => c.type === 'reasoning-delta' ? c.text : '').join('')
  assert.equal(text1, '[agy subagent] a')
  assert.equal(text2, 'a')

  const tChunks = [...m.map({
    kind: 'step',
    stepKey: 't1',
    stepKind: 'tool',
    state: 'COMPLETED',
    text: '',
    tool: { name: 'read_file', args: { path: 'x' } },
    raw: {},
  }, 2)]
  assert.ok(tChunks.some((c) => c.type === 'finish' && c.reason.kind === 'tool-calls'))
})

test('redactLine scrubs Google 4/ auth codes and preserves calendar dates', () => {
  const out = redactLine('code=4/0AbCdEfGhIjKlMnOpQrStUv date=2026/12')
  assert.match(out, /4\/<code-redacted>/)
  assert.ok(out.includes('2026/12'), out)
})

test('resolveLocalMediaPath resolves file:/// URLs without stripping leading slash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-media-reg-'))
  try {
    const f = join(dir, 'pic.png')
    writeFileSync(f, 'x')
    const url = 'file:///' + f.replace(/\\/g, '/').replace(/^\//, '')
    const p = resolveLocalMediaPath(url)
    assert.ok(p !== null, `expected resolved path for ${url}`)
    assert.equal(p.toLowerCase(), f.toLowerCase())
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('parseWindowsProxyServer maps socks= to socks5:// and ignores invalid key=val fallback', () => {
  assert.equal(parseWindowsProxyServer('socks=127.0.0.1:9150'), 'socks5://127.0.0.1:9150')
  assert.equal(parseWindowsProxyServer('ftp=127.0.0.1:21'), '')
  assert.equal(parseWindowsProxyServer('http=127.0.0.1:8080;https=127.0.0.1:8443'), 'http://127.0.0.1:8443')
})

test('readJsonBody settles on aborted/close without hanging', async () => {
  const em = new EventEmitter()
  const p = readJsonBody(em)
  em.emit('aborted')
  const res = await p
  assert.deepEqual(res, { value: {}, tooLarge: false, invalid: true })
})

test('AccountPoolManager.setPrimaryAccount covers argon and countdown takes max per-account blocker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-reg-'))
  try {
    const pool = new AccountPoolManager(dir)
    const a1 = pool.importAccount({ id: 'a1', alias: 'a1', dir: join(dir, 'a1') })
    const a2 = pool.importAccount({ id: 'a2', alias: 'a2', dir: join(dir, 'a2') })
    assert.equal(pool.setPrimaryAccount(a2.id), true)
    assert.equal(pool.getActiveAccountId('argon'), a2.id)

    const now = Date.now()
    const in1h = new Date(now + 3_600_000).toISOString()
    const in5d = new Date(now + 5 * 86_400_000).toISOString()
    pool.updateAccountQuotas(a1.id, {
      google: { remainingFraction: 0.9, resetTime: in1h, weeklyFraction: 0.0, weeklyResetTime: in5d, updatedAt: now },
    })
    pool.updateAccountQuotas(a2.id, {
      google: { remainingFraction: 0.9, resetTime: in1h, weeklyFraction: 0.0, weeklyResetTime: in5d, updatedAt: now },
    })
    const cd = pool.getEarliestAvailableCountdown('google')
    assert.ok(cd !== null && cd > 4 * 86_400_000, `expected weekly countdown (>4d), got ${cd}`)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('acquireCrossProcessSlotLock is exclusive via wx and reclaims dead PID lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lock-reg-'))
  try {
    const lockFile = slotLockFilePath(dir)
    // Seed a dead PID lock (very large unlikely PID).
    writeFileSync(lockFile, JSON.stringify({ pid: 99999999, acquiredAt: Date.now() }), 'utf8')
    const release = await acquireCrossProcessSlotLock(dir, { timeoutMs: 2000, pollIntervalMs: 10 })
    assert.equal(existsSync(lockFile), true)
    const data = JSON.parse(readFileSync(lockFile, 'utf8')) as { pid: number }
    assert.equal(data.pid, process.pid)
    // Second acquire must time out while first is held.
    await assert.rejects(() => acquireCrossProcessSlotLock(dir, { timeoutMs: 150, pollIntervalMs: 20 }))
    release()
    assert.equal(existsSync(lockFile), false)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('startAgyProcess delivers trailing stdout line without newline on Windows', async () => {
  const lines: string[] = []
  const proc = startAgyProcess({
    bin: process.execPath,
    args: ['-e', "process.stdout.write('tail-no-nl')"],
    timeoutMs: 5000,
    preemptAutoUpdate: false,
    onLine: (l) => lines.push(l),
  })
  const outcome = await proc.outcome
  assert.equal(outcome.code, 0)
  assert.ok(lines.includes('tail-no-nl'), JSON.stringify(lines))
})

test('continuation settled in TIMEOUT re-runs instead of replaying dead recording', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cont-timeout-'))
  try {
    const runs = new RunRegistry()
    const rec = runs.create()
    const deadRunId = rec.runId
    rec.append({
      kind: 'step',
      stepKey: 't1',
      stepKind: 'tool',
      state: 'DONE',
      text: '',
      tool: { name: 'run_command', args: { cmd: 'echo ok' }, output: 'ok' },
      raw: {},
    })
    rec.settle({ kind: 'error', code: Err.TIMEOUT, message: 'agy run was idle for 900000ms without output' })

    const fakeScript = join(dir, 'fake-agy.mjs')
    writeFileSync(fakeScript, `
console.log(JSON.stringify({ event: 'init', conversation_id: 'c-fresh' }))
console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'text', text: 'fresh reply' } }))
console.log(JSON.stringify({ event: 'result', status: 'OK', response: 'fresh reply', conversation_id: 'c-fresh', usage: { input_tokens: 10, output_tokens: 5 } }))
`, 'utf8')

    const cfg = { ...defaultConfig(), agyBin: fakeScript, workspaceRoot: dir, timeoutMs: 10_000, longToolIdleMinutes: 10 }
    const catalog = new ModelCatalog(async () => ({ stdout: '', stderr: '' }), cfg.fallbackModels, 60_000)
    const store = new SessionStore(join(dir, 'sessions.json'))
    const adapter = new AgyAdapter({
      getConfig: () => cfg,
      bin: () => fakeScript,
      catalog,
      store,
      acquire: async () => () => {},
      runs,
    })

    const chunks = []
    for await (const ch of adapter.stream({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'start' }] },
        { role: 'tool', content: [{ type: 'text', text: 'ok' }], source: { callId: `agytc-${deadRunId}-0` }, toolCallId: `agytc-${deadRunId}-0` } as never,
      ],
      sessionId: 'sess-timeout-retry',
    } as never)) {
      chunks.push(ch)
    }
    const finish = chunks.find((c) => c.type === 'finish')
    assert.ok(finish && finish.type === 'finish')
    assert.equal(finish.reason.kind, 'stop')
    assert.equal(runs.get(deadRunId), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
