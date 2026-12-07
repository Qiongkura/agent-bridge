// A conversation replays its whole history to the model on every turn, so the
// cost of a long-running session grows with the accumulated transcript rather
// than with the prompt just sent. One real session reached 68 turns / 225k
// characters — every new review re-read all of it.
//
// Rotating caps that. The rules that matter are: it must only happen for
// conversations the bridge adopted automatically, it must carry the model
// binding forward, and nothing downstream may keep writing to the old id.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { shouldRotateConversation } from '../src/core/session.mjs';
import { normalize, resolveModelChoice } from '../src/core/config.mjs';

// -------------------------------------------------------------- the predicate

const turns = (count, charsEach = 10) =>
  Array.from({ length: count }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'x'.repeat(charsEach) }));

test('a short conversation is left alone', () => {
  const verdict = shouldRotateConversation(turns(4), { maxTurns: 20, maxChars: 80000 });
  assert.equal(verdict.rotate, false);
});

test('too many turns rotates', () => {
  const verdict = shouldRotateConversation(turns(20), { maxTurns: 20, maxChars: 80000 });
  assert.equal(verdict.rotate, true);
  assert.match(verdict.reason, /turns/);
});

test('too many characters rotates even with few turns', () => {
  // The case a turn limit cannot see: three enormous turns.
  const verdict = shouldRotateConversation(turns(3, 30000), { maxTurns: 20, maxChars: 80000 });
  assert.equal(verdict.rotate, true);
  assert.match(verdict.reason, /chars/);
});

test('a zero limit disables that limit rather than rotating everything', () => {
  // 0 means "no limit", which is not the same as "limit of zero". Treating it as
  // a threshold would rotate on an empty conversation.
  const many = shouldRotateConversation(turns(100), { maxTurns: 0, maxChars: 80000 });
  assert.equal(many.rotate, false, 'turns limit disabled');

  const huge = shouldRotateConversation(turns(3, 30000), { maxTurns: 20, maxChars: 0 });
  assert.equal(huge.rotate, false, 'chars limit disabled');

  const both = shouldRotateConversation(turns(100, 30000), { maxTurns: 0, maxChars: 0 });
  assert.equal(both.rotate, false, 'rotation can be turned off entirely');
});

test('a turn with no text does not crash the character count', () => {
  // ACP and CLI backends can return entries without text; a single undefined used
  // to be enough to throw inside the send path.
  const verdict = shouldRotateConversation(
    [{ role: 'user' }, { role: 'assistant', text: undefined }, null, { text: 'hello' }],
    { maxTurns: 20, maxChars: 100 },
  );
  assert.equal(verdict.rotate, false);
  assert.equal(verdict.chars, 5);
});

test('an empty or missing conversation never rotates', () => {
  assert.equal(shouldRotateConversation([], { maxTurns: 20, maxChars: 80 }).rotate, false);
  assert.equal(shouldRotateConversation(undefined, { maxTurns: 20, maxChars: 80 }).rotate, false);
});

// ------------------------------------------------------------- configuration

function config(raw) {
  return normalize({ backends: { ag: { type: 'antigravity' } }, ...raw });
}

test('rotation is off by default and accepts overrides', () => {
  // Off by default on purpose. A new thread has to re-read the project, which can
  // cost more than the replay it avoids; and a rotation caused by a bug is
  // indistinguishable from one caused by design, so an on-by-default rotation
  // would mask a resolver that recreates conversations every turn.
  const defaults = config({});
  assert.equal(defaults.maxConversationTurns, 0);
  assert.equal(defaults.maxConversationChars, 0);

  const custom = config({ maxConversationTurns: 5, maxConversationChars: 1000 });
  assert.equal(custom.maxConversationTurns, 5);
  assert.equal(custom.maxConversationChars, 1000);
});

test('an explicit zero survives normalisation', () => {
  // A truthiness default would silently replace 0 with the default, making the
  // documented way to disable rotation impossible.
  const c = config({ maxConversationTurns: 0, maxConversationChars: 0 });
  assert.equal(c.maxConversationTurns, 0);
  assert.equal(c.maxConversationChars, 0);
});

test('a malformed limit falls back instead of poisoning the check', () => {
  const c = config({ maxConversationTurns: 'abc', maxConversationChars: -5 });
  assert.equal(c.maxConversationTurns, 0);
  assert.equal(c.maxConversationChars, 0);
});

// -------------------------------------------------------- binding handover

test('a bound model can be carried to the rotated conversation', () => {
  // Rotation replaces the id, and a binding is keyed by id. Without copying it,
  // the next turn silently falls back to the default model.
  const c = config({
    selections: { ag: { model: 'DEFAULT' } },
    conversationModels: { ag: { 'old-conv': 'BOUND' } },
  });

  const rotated = {
    ...c,
    conversationModels: { ag: { ...c.conversationModels.ag, 'new-conv': c.conversationModels.ag['old-conv'] } },
  };

  assert.equal(resolveModelChoice(rotated, 'ag', { conversationId: 'new-conv' }), 'BOUND');
  assert.equal(resolveModelChoice(rotated, 'ag', { conversationId: 'old-conv' }), 'BOUND',
    'the old binding is left in place: the old thread is still readable');
});
