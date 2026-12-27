import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDecisionRequest, parseDecision, prioritize, MAX_PRIORITY_MESSAGES, THRESHOLD } from '../priority.js';

const msgs = n => Array.from({ length: n }, (_, i) => ({ group: 'צוות', sender: `שולח ${i}`, text: `הודעה ${i}` }));
const answers = (pairs) => ({ answers: Object.fromEntries(pairs.flatMap(([imp, urg], i) => [[`i${i + 1}`, { type: 'noul', noul: imp }], [`u${i + 1}`, { type: 'noul', noul: urg }]])), usage: { total_tokens: 42 } });

test('request: two yes/no questions per message, keys valid for the API', () => {
  const req = buildDecisionRequest(msgs(3), '10.12.2026');
  assert.equal(req.model, 'gemini-decision-2');
  const keys = Object.keys(req.questions);
  assert.equal(keys.length, 6);
  for (const k of keys) assert.match(k, /^[A-Za-z0-9_-]{1,64}$/);
  for (const q of Object.values(req.questions)) { assert.equal(q.type, 'noul'); assert.ok(q.criteria.true_description && q.criteria.false_description); }
  // the model never sees the keys: each instruction names its message number, which appears in the input
  assert.ok(req.questions.u3.instructions.includes('[3]'));
  assert.ok(req.input.includes('[3] (צוות) שולח 2: הודעה 2'));
});

test('request: message text is flattened to one line and capped', () => {
  const req = buildDecisionRequest([{ group: 'g', sender: 's', text: 'a\nb\n' + 'x'.repeat(2000) }], 'd');
  const line = req.input.split('\n').find(l => l.startsWith('[1]'));
  assert.ok(!line.includes('a\nb'));
  assert.ok(line.length < 700);
});

test('tags: threshold decides, both = red', () => {
  const t = parseDecision(answers([[0.9, 0.9], [0.2, 0.8], [0.7, 0.1], [0.3, 0.3], [THRESHOLD, THRESHOLD - 0.01]]), 5);
  assert.deepEqual(t.map(x => x.tag), ['🔴', '🟠', '🟡', '', '🟡']);
});

test('tags: a missing or malformed answer throws (caller falls back to the ordinary summary)', () => {
  assert.throws(() => parseDecision({ answers: { i1: { noul: 0.9 } } }, 1), /missing answer/);
  assert.throws(() => parseDecision({}, 1), /no answers/);
});

test('prioritize: nothing to do, or too many messages -> null, no request made', async () => {
  let calls = 0; const fetchImpl = async () => { calls++; };
  assert.equal(await prioritize([], { apiKey: 'k', today: 'd', fetchImpl }), null);
  assert.equal(await prioritize(msgs(MAX_PRIORITY_MESSAGES + 1), { apiKey: 'k', today: 'd', fetchImpl }), null);
  assert.equal(calls, 0);
});

test('prioritize: sends key and body, returns tags and tokens', async () => {
  let seen;
  const fetchImpl = async (url, opts) => { seen = { url, opts }; return { ok: true, json: async () => answers([[0.9, 0.1], [0.1, 0.1]]) }; };
  const r = await prioritize(msgs(2), { apiKey: 'secret', today: 'd', fetchImpl });
  assert.equal(seen.url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.equal(seen.opts.headers['x-goog-api-key'], 'secret');
  assert.equal(Object.keys(JSON.parse(seen.opts.body).questions).length, 4);
  assert.deepEqual(r.tags.map(x => x.tag), ['🟡', '']);
  assert.equal(r.tokens, 42);
});

test('request: optional background context is included and capped', () => {
  const req = buildDecisionRequest(msgs(1), '28.12.2026', 'רינה היא מחנכת כיתה ג1');
  assert.ok(req.input.includes('רינה היא מחנכת כיתה ג1'));
  const big = buildDecisionRequest(msgs(1), '28.12.2026', 'א'.repeat(3000));
  assert.ok(big.input.length < 1800);
});

test('prioritize: API error (e.g. 429 free-tier limit) throws', async () => {
  const fetchImpl = async () => ({ ok: false, status: 429, text: async () => 'Rate limit exceeded' });
  await assert.rejects(prioritize(msgs(1), { apiKey: 'k', today: 'd', fetchImpl }), /decisions 429/);
});
