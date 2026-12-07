// End-to-end rotation through `converse`, not just the predicate.
//
// The predicate is easy; the hazard is everything downstream of it. Rotation
// swaps the conversation id mid-call, and the pending ticket, the lease, the
// returned id and the state mapping must all follow it. Getting that wrong does
// not throw — it silently writes to the retired thread, or records a mapping to a
// conversation that will never receive another message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { converse } from '../src/core/session.mjs';
import { normalize } from '../src/core/config.mjs';

/**
 * A backend that grows conversations on demand.
 *
 * `seeded` maps conversation id -> number of turns it already has. The registry
 * is bypassed by passing `context.backends`, so no real agent is involved.
 */
function fakeBackend({ seeded = {}, reply = 'ok' } = {}) {
  const store = new Map(Object.entries(seeded).map(([id, n]) => [id, Array.from({ length: n }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    text: 'x'.repeat(10),
  }))]));
  let counter = 0;
  const started = [];

  const backend = {
    id: 'fake',
    started,
    async available() { return { ok: true }; },
    async resolveModel(ref) { return ref; },
    async listModels() { return []; },
    async listConversations() {
      return [...store.keys()].map(id => ({ id, title: id, at: '', lastModifiedMs: 0, workspaces: [] }));
    },
    async start({ workspace, model } = {}) {
      counter += 1;
      const id = `rot-${counter}`;
      store.set(id, []);
      started.push({ id, workspace, model });
      return { backend: 'fake', id, workspaces: workspace ? [workspace] : [] };
    },
    async read({ conversationId }) {
      return { turns: [...(store.get(conversationId) || [])], errors: [], tools: [], status: 'READ' };
    },
    async send({ conversationId, text }) {
      if (!store.has(conversationId)) store.set(conversationId, []);
      store.get(conversationId).push({ role: 'user', text });
    },
    async wait({ conversationId, fromIndex = 0 }) {
      const turns = store.get(conversationId) || [];
      const answer = { role: 'assistant', text: reply, model: 'm', at: '' };
      turns.push(answer);
      return { reply: answer, turns: turns.slice(fromIndex), errors: [], tools: [], status: 'IDLE' };
    },
  };
  return backend;
}

function config(overrides = {}) {
  return normalize({
    backends: { fake: { type: 'cli', command: 'x' } },
    ...overrides,
  });
}

// Converse looks the backend up through the registry, so hand it a pool that
// already contains ours. `loadBackends` reuses a cached instance whose key
// matches its own derivation (`id:JSON.stringify(entry)`), so the key has to be
// computed from the *normalised* config entry rather than the raw one — a
// mismatch makes it spawn the real command instead.
function contextFor(backend, cfg) {
  const pool = new Map();
  const entry = cfg.backends.fake;
  pool.set('fake', { key: `fake:${JSON.stringify(entry)}`, backend });
  return { pool, dataDir: mkdtempSync(join(tmpdir(), 'bridge-rotate-e2e-')) };
}

async function run(backend, cfg, options) {
  return converse({
    config: cfg,
    target: 'fake',
    prompt: 'do the thing',
    guard: false,
    context: contextFor(backend, cfg),
    ...options,
  });
}

test('a grown conversation is replaced and the answer comes from the new one', async () => {
  const backend = fakeBackend({ seeded: { 'old-conv': 10 } });
  const state = { sessionConversations: { fake: { 'sess-1': 'old-conv' } } };

  const result = await run(backend, config({ maxConversationTurns: 5 }), {
    sessionKey: 'sess-1',
    state,
  });

  assert.equal(result.conversationRotated, true);
  assert.equal(result.previousConversationId, 'old-conv');
  assert.notEqual(result.conversationId, 'old-conv');
  assert.equal(result.reply.text, 'ok', 'the answer is the new conversation’s');
  assert.equal(backend.started.length, 1);
});

test('rotation records the new conversation in state', async () => {
  const backend = fakeBackend({ seeded: { 'old-conv': 10 } });
  let latest = { sessionConversations: { fake: { 'sess-1': 'old-conv' } } };

  const result = await run(backend, config({ maxConversationTurns: 5 }), {
    sessionKey: 'sess-1',
    state: latest,
    onStateChange: (next) => { latest = next; },
  });

  // The mapping must point at the thread that will actually receive the next
  // message, not the one just retired.
  assert.equal(latest.sessionConversations.fake['sess-1'], result.conversationId);
  assert.notEqual(latest.sessionConversations.fake['sess-1'], 'old-conv');
});

test('the pending ticket is cleared against the new conversation', async () => {
  // A ticket keyed on the retired id is never redeemed, and would keep the
  // session thinking an answer is outstanding forever.
  const backend = fakeBackend({ seeded: { 'old-conv': 10 } });
  let latest = { sessionConversations: { fake: { 'sess-1': 'old-conv' } }, pending: [] };

  const result = await run(backend, config({ maxConversationTurns: 5 }), {
    sessionKey: 'sess-1',
    state: latest,
    onStateChange: (next) => { latest = next; },
  });

  assert.deepEqual(
    latest.pending.filter(p => p.conversationId === 'old-conv'),
    [],
    'nothing left pointing at the retired conversation',
  );
  assert.equal(latest.lastExchange.conversationId, result.conversationId);
});

test('a ticket left on the retired conversation is dropped', async () => {
  // A ticket keyed on the retired id can never be redeemed: `bridge_fetch` finds
  // tickets by conversation id and nothing will ever read that thread again. Left
  // in place it accumulates one per rotation, forever.
  const backend = fakeBackend({ seeded: { 'old-conv': 10 } });
  let latest = {
    sessionConversations: { fake: { 'sess-1': 'old-conv' } },
    pending: [{ conversationId: 'old-conv', backend: 'fake', fromIndex: 3 }],
  };

  await run(backend, config({ maxConversationTurns: 5 }), {
    sessionKey: 'sess-1',
    state: latest,
    onStateChange: (next) => { latest = next; },
  });

  assert.deepEqual(
    latest.pending.filter(p => p.conversationId === 'old-conv'),
    [],
    'the retired thread must not leave a ticket behind',
  );
});

test('a small conversation is reused, not rotated', async () => {
  const backend = fakeBackend({ seeded: { 'small': 2 } });
  const state = { sessionConversations: { fake: { 'sess-1': 'small' } } };

  const result = await run(backend, config({ maxConversationTurns: 20 }), {
    sessionKey: 'sess-1',
    state,
  });

  assert.equal(result.conversationRotated, false);
  assert.equal(result.conversationId, 'small');
  assert.equal(backend.started.length, 0);
});

test('an explicitly named conversation is never rotated', async () => {
  // The caller asked for this thread by id — a follow-up question. Rotating it
  // would answer in a different conversation than the one asked about.
  const backend = fakeBackend({ seeded: { 'named': 500 } });

  const result = await run(backend, config({ maxConversationTurns: 5 }), {
    conversationId: 'named',
    state: {},
  });

  assert.equal(result.conversationRotated, false);
  assert.equal(result.conversationId, 'named');
  assert.equal(backend.started.length, 0);
});

test('a conversation pinned in config is never rotated', async () => {
  // A pin is a deliberate choice and must survive size thresholds.
  const backend = fakeBackend({ seeded: { 'pinned': 500 } });
  const cfg = config({
    maxConversationTurns: 5,
    selections: { fake: { conversationId: 'pinned' } },
  });

  const result = await run(backend, cfg, { state: {} });

  assert.equal(result.conversationRotated, false);
  assert.equal(result.conversationId, 'pinned');
});

test('rotation is disabled when both limits are zero', async () => {
  const backend = fakeBackend({ seeded: { huge: 1000 } });
  const state = { sessionConversations: { fake: { 'sess-1': 'huge' } } };

  const result = await run(backend, config({ maxConversationTurns: 0, maxConversationChars: 0 }), {
    sessionKey: 'sess-1',
    state,
  });

  assert.equal(result.conversationRotated, false);
  assert.equal(result.conversationId, 'huge');
});

test('chars alone can trigger rotation', async () => {
  // Few turns, each enormous: the case a turn limit cannot see. The seeded turns
  // are widened in place before the exchange, then the turn limit is set high
  // enough that only the character limit can be responsible.
  const backend = fakeBackend({ seeded: { bloated: 2 } });
  const seedTurns = (await backend.read({ conversationId: 'bloated' })).turns;
  for (const t of seedTurns) t.text = 'y'.repeat(1000);

  const result = await run(backend, config({ maxConversationTurns: 100, maxConversationChars: 1500 }), {
    sessionKey: 'sess-1',
    state: { sessionConversations: { fake: { 'sess-1': 'bloated' } } },
  });

  assert.equal(result.conversationRotated, true);
  assert.equal(result.previousConversationId, 'bloated');
});

test('an onRotate handler is called with both ids and a reason', async () => {
  const backend = fakeBackend({ seeded: { 'old-conv': 10 } });
  const seen = [];

  await run(backend, config({ maxConversationTurns: 5 }), {
    sessionKey: 'sess-1',
    state: { sessionConversations: { fake: { 'sess-1': 'old-conv' } } },
    onRotate: (info) => { seen.push(info); },
  });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].from, 'old-conv');
  assert.ok(seen[0].to);
  assert.match(seen[0].reason, /turns/);
});

test('a failing onRotate handler does not abort the exchange', async () => {
  // The rotation already succeeded; failing to copy a model binding is not a
  // reason to lose the answer.
  const backend = fakeBackend({ seeded: { 'old-conv': 10 } });

  const result = await run(backend, config({ maxConversationTurns: 5 }), {
    sessionKey: 'sess-1',
    state: { sessionConversations: { fake: { 'sess-1': 'old-conv' } } },
    onRotate: () => { throw new Error('config write failed'); },
  });

  assert.equal(result.reply.text, 'ok');
  assert.equal(result.conversationRotated, true);
});
