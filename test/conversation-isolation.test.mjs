// Cross-talk is the bug this suite exists for: two ZCode windows asking about
// two unrelated projects ended up sharing one Antigravity conversation, so both
// topics landed in one context window. Every test here fails if that comes back.
//
// These call `resolveConversation` directly. Going through `converse` would also
// exercise routing, leases and the backend registry — each already tested
// elsewhere — and would obscure which function is actually responsible.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveConversation, normalizePath } from '../src/core/session.mjs';

/**
 * A backend that remembers its conversations, with the list and the truth kept
 * separate on purpose.
 *
 * The live failure was a gap between them: `GetAllCascadeTrajectories` indexed 45
 * threads while the server still served at least 11 more that were not in it. So
 * `listed` controls what `listConversations` reports, and `readable` controls what
 * `read()` can actually open. A resolver that trusts the list alone cannot pass
 * the tests below.
 *
 * `existing` is the ordinary case: listed and readable.
 */
function fakeBackend({ existing = [], listed = null, readable = null } = {}) {
  let counter = 0;
  const created = [];
  const live = new Set([...existing, ...(readable || [])]);
  // Explicit `listed` replaces the index entirely; otherwise the index is truthful.
  const indexed = new Set(listed || [...existing]);

  return {
    id: 'fake',
    created,
    async listConversations() { return [...indexed].map(id => ({ id, workspaces: [] })); },
    // The authority on whether a conversation still exists.
    async read({ conversationId } = {}) {
      if (!live.has(conversationId)) {
        const err = new Error(`GetCascadeTrajectorySteps failed: not_found: trajectory not found: ${conversationId}`);
        err.code = 'bridge_error';
        throw err;
      }
      return { turns: [], errors: [], tools: [] };
    },
    async start({ workspace } = {}) {
      counter += 1;
      const id = `new-${counter}`;
      live.add(id);
      indexed.add(id);
      created.push({ id, workspace });
      return { backend: 'fake', id, workspaces: workspace ? [workspace] : [] };
    },
  };
}

const EMPTY_CONFIG = { selections: {}, roles: {} };

// Resolve once, applying whatever the resolver recorded so the next call sees it
// — the same way the real callers persist through onStateChange.
async function resolve(backend, { state = {}, config = EMPTY_CONFIG, sessionKey = null, workspace = null, conversationId = null } = {}) {
  let merged = state;
  const result = await resolveConversation(backend, config, {
    conversationId,
    role: null,
    workspace,
    model: null,
    sessionKey,
    state,
    onStateChange: (next) => { merged = next; },
  });
  return { ...result, state: merged };
}

test('two sessions never share a conversation, even in one workspace', async () => {
  const backend = fakeBackend();
  // Same workspace is the hardest case: a workspace mapping is a legitimate
  // shortcut for a script, so it must not outrank a session's own identity.
  const ws = 'I:\\projects\\app';

  const a = await resolve(backend, { workspace: ws, sessionKey: 'sess-A' });
  const b = await resolve(backend, { workspace: ws, sessionKey: 'sess-B', state: a.state });

  assert.notEqual(b.id, a.id, 'two windows on one project must not share a thread');
  assert.equal(backend.created.length, 2, 'each session got its own conversation');
});

test('the same session reuses its conversation across turns', async () => {
  const backend = fakeBackend();
  const first = await resolve(backend, { workspace: 'I:\\p', sessionKey: 'sess-A' });
  const second = await resolve(backend, { workspace: 'I:\\p', sessionKey: 'sess-A', state: first.state });

  assert.equal(second.id, first.id);
  assert.equal(backend.created.length, 1, 'a second turn must not spawn a new thread');
});

test('sessions in different workspaces stay apart', async () => {
  const backend = fakeBackend();
  const a = await resolve(backend, { workspace: 'I:\\alpha', sessionKey: 'sess-A' });
  const b = await resolve(backend, { workspace: 'I:\\beta', sessionKey: 'sess-B', state: a.state });

  assert.notEqual(a.id, b.id, 'two projects must not share one conversation');
  assert.equal(backend.created.length, 2);
});

test('pre-existing agent conversations are never adopted by guesswork', async () => {
  // The original bug, exactly: with conversations already in the agent, a fresh
  // session was handed `existing[0]` — someone else's thread.
  const backend = fakeBackend({ existing: ['someone-elses-1', 'someone-elses-2'] });
  const result = await resolve(backend, { workspace: 'I:\\fresh', sessionKey: 'sess-new' });

  assert.ok(!['someone-elses-1', 'someone-elses-2'].includes(result.id),
    'must create a new conversation rather than reuse an unrelated one');
  assert.equal(backend.created.length, 1);
});

test('a workspace mapping is keyed exactly, not by substring', async () => {
  const backend = fakeBackend();
  const parent = await resolve(backend, { workspace: 'I:\\projects', sessionKey: 'sess-parent' });
  const child = await resolve(backend, {
    workspace: 'I:\\projects\\marble',
    sessionKey: 'sess-child',
    state: parent.state,
  });

  // `I:\projects` must not adopt `I:\projects\marble`'s thread, and a substring
  // test gets this wrong in both directions.
  assert.notEqual(child.id, parent.id);
  assert.equal(backend.created.length, 2);
});

test('trailing separators and case do not defeat the mapping', () => {
  assert.equal(normalizePath('I:\\Projects\\App\\'), normalizePath('i:/projects/app'));
  assert.notEqual(normalizePath('I:\\projects'), normalizePath('I:\\projects\\marble'));
});

test('a stale mapping is discarded rather than used', async () => {
  // The agent garbage-collected the thread. Reusing the id would make every
  // later call fail with "trajectory not found".
  const backend = fakeBackend({ existing: ['still-here'] });
  const stale = { sessionConversations: { fake: { 'sess-A': 'gone' } } };

  const result = await resolve(backend, { sessionKey: 'sess-A', workspace: 'I:\\p', state: stale });

  assert.notEqual(result.id, 'gone');
  assert.equal(backend.created.length, 1);
});

test('a conversation missing from the list is not assumed dead', async () => {
  // The live failure. `GetAllCascadeTrajectories` does not index every thread the
  // server can actually serve: 11 of 15 mapped conversations were absent from the
  // 45-entry list while `GetCascadeTrajectory` answered 200 for each of them.
  //
  // The old `alive()` treated "absent from the list" as "gone", so every turn
  // decided its own mapping was stale, started a new conversation and overwrote
  // the mapping — a fresh thread per review, each re-reading the project. That is
  // a false negative, and the cost of getting it wrong is unbounded.
  const backend = fakeBackend({
    listed: ['indexed-other'],
    readable: ['unlisted-but-alive'],
  });
  const state = { sessionConversations: { fake: { 'sess-A': 'unlisted-but-alive' } } };

  const result = await resolve(backend, { sessionKey: 'sess-A', workspace: 'I:\\p', state });

  assert.equal(result.id, 'unlisted-but-alive',
    'a mapping absent from the list must still be reused');
  assert.equal(backend.created.length, 0, 'no new conversation');
});

test('a mapping the backend rejects outright is replaced', async () => {
  // The other half: a genuinely dead id must still be replaced. `listConversations`
  // cannot answer this, so the resolver probes the conversation itself.
  const backend = fakeBackend({ listed: ['indexed-other'], readable: [] });
  const state = { sessionConversations: { fake: { 'sess-A': 'gone' } } };

  const result = await resolve(backend, { sessionKey: 'sess-A', workspace: 'I:\\p', state });

  assert.notEqual(result.id, 'gone');
  assert.equal(backend.created.length, 1);
  assert.equal(result.replaced, 'gone', 'the caller is told which pin to repair');
});

test('a transient read failure does not cost the user their thread', async () => {
  // Only a definite "not found" may discard a mapping. If the agent restarts or a
  // read times out, starting over would throw away a working thread and re-scan
  // the whole project — the expensive outcome, triggered by a blip.
  const backend = fakeBackend({ listed: ['other'], readable: ['unlisted'] });
  backend.read = async () => { throw new Error('fetch failed: ECONNRESET'); };

  const state = { sessionConversations: { fake: { 'sess-A': 'unlisted' } } };
  const result = await resolve(backend, { sessionKey: 'sess-A', workspace: 'I:\\p', state });

  assert.equal(result.id, 'unlisted', 'keep the mapping when the probe is inconclusive');
  assert.equal(backend.created.length, 0);
});

test('an explicit conversationId always wins', async () => {
  const backend = fakeBackend({ existing: ['explicit-one'] });
  const result = await resolve(backend, {
    conversationId: 'explicit-one',
    sessionKey: 'sess-A',
    workspace: 'I:\\p',
  });

  assert.equal(result.id, 'explicit-one');
  assert.equal(backend.created.length, 0);
});

test('automatic choices are recorded in state, not in config', async () => {
  const backend = fakeBackend();
  const { state } = await resolve(backend, { sessionKey: 'sess-A', workspace: 'I:\\p' });

  assert.equal(state.sessionConversations.fake['sess-A'], 'new-1');
  assert.equal(state.workspaceConversations.fake[normalizePath('I:\\p')], 'new-1');
  // config.selections is shared by every window; writing there is precisely how
  // all windows ended up merged into one thread.
  assert.equal(state.selections, undefined);
});

test('a config pin applies only when there is no session or workspace', async () => {
  const backend = fakeBackend({ existing: ['pinned'] });
  const config = { selections: { fake: { conversationId: 'pinned' } }, roles: {} };

  // With a pin and nothing narrower, the pin is the user's deliberate choice.
  const withPin = await resolve(backend, { config });
  assert.equal(withPin.id, 'pinned');

  // With a session, the pin must be ignored: honouring it would collapse every
  // window back into one conversation, which is the bug.
  const withSession = await resolve(backend, { config, sessionKey: 'sess-A', workspace: 'I:\\p' });
  assert.notEqual(withSession.id, 'pinned');
  assert.equal(backend.created.length, 1);
});
