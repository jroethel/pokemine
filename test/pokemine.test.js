const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pokemine-'));

// Parse SSE stream and extract the 'done' event data (for tests that expect JSON from /api/pokemon)
async function parseSseResponse(res) {
  const text = await res.text();
  const events = text.split('\n\n').filter(Boolean).map(block => {
    const ev = {};
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) ev.event = line.slice(7);
      if (line.startsWith('data: ')) ev.data = JSON.parse(line.slice(6));
    }
    return ev;
  });
  const done = events.find(e => e.event === 'done');
  if (done) return done.data.record;
  const error = events.find(e => e.event === 'error');
  if (error) throw new Error(error.data.message);
  throw new Error('No done event in SSE response');
}

async function parseResponseBody(res) {
  const ct = res.headers.get('content-type');
  if (ct && ct.includes('text/event-stream')) return await parseSseResponse(res);
  return await res.json();
}

const store = require('../lib/store');
store.init(process.env.DATA_DIR);

test('store: create/list/get/save round trip', () => {
  const rec = store.create({ backstory: 'b', stages: [{ name: 'Gyatt!', hp: 70 }] });
  assert.match(rec.id, /^gyatt-/);
  assert.equal(rec.number, 1);
  assert.equal(store.get(rec.id).stages[0].hp, 70);
  rec.stages[0].hp = 80;
  store.save(rec);
  assert.equal(store.get(rec.id).stages[0].hp, 80);
  const rec2 = store.create({ backstory: '', stages: [{ name: '???' }] });
  assert.equal(rec2.number, 2);
  assert.match(rec2.id, /^pokemon-/); // punctuation-only name falls back to 'pokemon'
  assert.equal(store.list().length, 2);
  assert.deepEqual(store.list().map(r => r.number), [1, 2]);
});

test('store: art save/read/backup', () => {
  const rec = store.create({ backstory: '', stages: [{ name: 'Arty' }] });
  store.saveArt(rec.id, 'stage-1.jpg', Buffer.from('AAA'));
  assert.equal(store.readArt(rec.id, 'stage-1.jpg').toString(), 'AAA');
  store.backupArt(rec.id, 'stage-1.jpg');
  store.saveArt(rec.id, 'stage-1.jpg', Buffer.from('BBB'));
  assert.equal(store.readArt(rec.id, 'stage-1.v1.jpg').toString(), 'AAA');
  assert.equal(store.readArt(rec.id, 'stage-1.jpg').toString(), 'BBB');
});

test('store: archive moves a pokemon out of list into a hidden archive folder', () => {
  const rec = store.create({ backstory: '', stages: [{ name: 'Goner' }] });
  assert.ok(store.list().some(p => p.id === rec.id));
  store.archive(rec.id);
  assert.ok(!store.list().some(p => p.id === rec.id));
  assert.ok(fs.existsSync(path.join(store.root(), '..', 'archive', rec.id, 'pokemon.json')));
});

test('store: remove hard-deletes an orphan card dir off disk', () => {
  const rec = store.create({ backstory: '', stages: [{ name: 'Orphan' }] });
  assert.ok(fs.existsSync(path.join(store.root(), rec.id, 'pokemon.json')));
  store.remove(rec.id);
  assert.ok(!fs.existsSync(path.join(store.root(), rec.id)));
  assert.ok(!store.list().some(p => p.id === rec.id));
});

test('store: renameFor follows a stage-0 name edit, sanitizes bad chars, keeps the suffix', () => {
  const rec = store.create({ backstory: '', stages: [{ name: 'Original' }] });
  const suffix = rec.id.slice(rec.id.lastIndexOf('-') + 1);
  // bad chars + spaces collapse to dashes, uppercase lowercases
  const renamed = store.renameFor(rec.id, 'Sparky!! The Great ');
  assert.equal(renamed, `sparky-the-great-${suffix}`);
  assert.ok(!fs.existsSync(path.join(store.root(), rec.id)));      // old dir gone
  assert.ok(fs.existsSync(path.join(store.root(), renamed, 'pokemon.json')));
  assert.equal(store.renameFor(renamed, 'Sparky!! The Great '), renamed); // no-op when unchanged
});

test('store: per-stage numbers - create stamps, nextNumber continues, migrateNumbers is ordered and idempotent', () => {
  const a = store.create({ stages: [{ name: 'Aaastage' }] });
  assert.ok(a.stages[0].number >= 1); // create stamps stage 1
  const b = store.create({ stages: [{ name: 'Bbbstage' }] });
  assert.equal(b.stages[0].number, a.stages[0].number + 1);
  assert.equal(store.nextNumber(), b.stages[0].number + 1); // continues past max

  // simulate legacy records: strip numbers, add unstamped evolution stages
  a.stages.push({ name: 'Aaastage2' }, { name: 'Aaastage3' });
  delete a.stages[0].number;
  store.save(a);
  delete b.stages[0].number;
  store.save(b);

  store.migrateNumbers();
  const a2 = store.get(a.id), b2 = store.get(b.id);
  const nums = [...a2.stages.map(s => s.number), b2.stages[0].number];
  // stamped in (record.number, stage index) order: a1 < a2 < a3 < b1, sequential
  assert.deepEqual(nums, [nums[0], nums[0] + 1, nums[0] + 2, nums[0] + 3]);
  // idempotent: a second run changes nothing
  store.migrateNumbers();
  assert.deepEqual(store.get(a.id).stages.map(s => s.number), a2.stages.map(s => s.number));
  assert.equal(store.get(b.id).stages[0].number, b2.stages[0].number);
  assert.equal(store.nextNumber(), nums[3] + 1);
});

test('store: trainer create/list/avatar round trip', () => {
  const t = store.trainerCreate({ name: 'Ellie Ketchum', description: 'red cap' });
  assert.match(t.slug, /^ellie-ketchum/);
  assert.ok(t.createdAt);
  store.trainerSaveAvatar(t.slug, 'avatar.png', Buffer.from('IMG'));
  const found = store.trainersList().find(x => x.slug === t.slug);
  assert.equal(found.name, 'Ellie Ketchum');
  assert.equal(found.description, 'red cap');
  assert.equal(found.avatar, 'avatar.png');
  assert.ok(fs.existsSync(path.join(store.trainersRoot(), t.slug, 'trainer.json')));
});

test('store: rejects traversal ids', () => {
  assert.throws(() => store.get('../../etc/passwd'), /invalid id/);
  assert.throws(() => store.archive('..%2f..'), /invalid id/);
  assert.throws(() => store.trainerGet('../x'), /invalid id/);
});

test('store: accepts normal slug ids', () => {
  const rec = store.create({ stages: [{ name: 'Safey' }] });
  assert.doesNotThrow(() => store.get(rec.id));
});

test('store: list skips a corrupt record instead of throwing', () => {
  const rec = store.create({ stages: [{ name: 'Corruptible' }] });
  const p = path.join(process.env.DATA_DIR, 'pokemon', rec.id, 'pokemon.json');
  fs.writeFileSync(p, '{ not valid json');
  assert.doesNotThrow(() => store.list());             // does not throw
  assert.ok(!store.list().some(r => r.id === rec.id)); // bad record dropped
});

test('store: list scans skip stray non-slug entries like .DS_Store', () => {
  fs.writeFileSync(path.join(process.env.DATA_DIR, 'pokemon', '.DS_Store'), 'stray');
  fs.writeFileSync(path.join(process.env.DATA_DIR, 'trainers', '.DS_Store'), 'stray');
  let list, trainers;
  assert.doesNotThrow(() => { list = store.list(); });
  assert.doesNotThrow(() => { trainers = store.trainersList(); });
  assert.ok(!list.some(r => r.id === '.DS_Store'));
  assert.ok(!trainers.some(t => t.slug === '.DS_Store'));
});

test('store: get returns null for a missing id', () => {
  assert.equal(store.get('nope-does-not-exist'), null);
});

test('GET /api/pokemon/:id returns 404 for missing id', async () => {
  const app = require('../server');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const res = await fetch(`${base}/api/pokemon/nope-missing`);
    assert.equal(res.status, 404);
  } finally {
    srv.close();
  }
});

const { getProvider, withContinuity, listProviders, extFor } = require('../lib/providers');

test('providers: mock generates, stubs throw, unknown throws', async () => {
  const img = await getProvider('mock').generate({ prompt: 'x' });
  assert.ok(img.data.length > 0);
  assert.equal(img.mime, 'image/png');
  await assert.rejects(getProvider('local').generate({}), /local: not implemented/);
  assert.throws(() => getProvider('nope'), /unknown provider/);
  assert.deepEqual(listProviders().map(p => p.name).sort(),
    ['bridge', 'gemini', 'local', 'mock', 'zai']);
});

test('providers: withContinuity injects description only when provider lacks reference support', () => {
  assert.equal(withContinuity('gemini', 'p', 'desc'), 'p');
  assert.match(withContinuity('zai', 'p', 'desc'), /desc/);
  assert.equal(withContinuity('zai', 'p', ''), 'p');
});

const { bridgeJobsDir } = require('../lib/providers');
const PIXEL_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('providers: bridge writes a job file and returns art a fake driver fulfills', async () => {
  process.env.BRIDGE_POLL_MS = '30';
  const dir = bridgeJobsDir();
  // fake driver: as soon as the job JSON lands, write the png
  const driver = (async () => {
    for (let i = 0; i < 100; i++) {
      const job = fs.readdirSync(dir).find(f => f.endsWith('.json'));
      if (job) { fs.writeFileSync(path.join(dir, job.replace('.json', '.png')), Buffer.from(PIXEL_B64, 'base64')); return; }
      await new Promise(r => setTimeout(r, 10));
    }
  })();
  const art = await getProvider('bridge').generate({ prompt: 'a butt pokemon' });
  await driver;
  assert.equal(art.mime, 'image/png');
  assert.ok(art.data.length > 0);
  // provider tidies the Drive-synced folder afterward
  assert.equal(fs.readdirSync(dir).filter(f => !f.startsWith('.')).length, 0);
});

test('providers: bridge surfaces a driver .error and cleans up', async () => {
  process.env.BRIDGE_POLL_MS = '30';
  const dir = bridgeJobsDir();
  const driver = (async () => {
    for (let i = 0; i < 100; i++) {
      const job = fs.readdirSync(dir).find(f => f.endsWith('.json'));
      if (job) { fs.writeFileSync(path.join(dir, job.replace('.json', '.error')), 'gemini tab not signed in'); return; }
      await new Promise(r => setTimeout(r, 10));
    }
  })();
  await assert.rejects(getProvider('bridge').generate({ prompt: 'x' }), /gemini tab not signed in/);
  await driver;
  assert.equal(fs.readdirSync(dir).filter(f => !f.startsWith('.')).length, 0);
});

test('providers: withContinuity injects description for bridge (no reference support)', () => {
  assert.match(withContinuity('bridge', 'p', 'desc'), /desc/);
});

test('providers: extFor maps mime to extension', () => {
  assert.equal(extFor('image/jpeg'), 'jpg');
  assert.equal(extFor('image/png'), 'png');
  assert.equal(extFor('image/webp'), 'webp');
});

// A hung outbound image fetch crashed the whole server (undici body-timeout race, 2026-09-02)
// because nothing bounded it. Assert every image-provider fetch carries an abort signal so a
// hang fails that one request instead of the process.
test('providers: gemini and zai image calls all pass an AbortSignal (2026-09-02 crash)', async () => {
  const realFetch = global.fetch;
  const signals = [];
  global.fetch = async (url, opts) => {
    signals.push(opts?.signal);
    if (String(url).includes('generativelanguage')) {
      return { json: async () => ({ candidates: [{ content: { parts: [
        { inlineData: { data: 'AA==', mimeType: 'image/png' } }] } }] }) };
    }
    return { json: async () => ({ data: [{ url: 'https://img.example/x.png' }] }),
      headers: { get: () => 'image/png' }, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  try {
    await getProvider('gemini').generate({ prompt: 'p' });
    await getProvider('zai').generate({ prompt: 'p' });
    assert.equal(signals.length, 3); // gemini call, zai call, zai's image-url fetch
    for (const s of signals) assert.ok(s instanceof AbortSignal, 'fetch call missing a timeout signal');
  } finally { global.fetch = realFetch; }
});

const { callJSON, extractJSON, validateStage } = require('../lib/text');

test('text: callJSON retries once on malformed JSON, succeeds', async () => {
  const realFetch = global.fetch;
  let n = 0;
  const good = { candidates: [{ content: { parts: [{ text: '{"ok":1}' }] } }] };
  const garbage = { candidates: [{ content: { parts: [{ text: 'not json' }] } }] };
  global.fetch = async () => ({ json: async () => (n++ === 0 ? garbage : good) });
  try {
    assert.deepEqual(await callJSON('p'), { ok: 1 });
    assert.equal(n, 2);
  } finally { global.fetch = realFetch; }
});

test('text: callJSON throws when JSON is malformed twice', async () => {
  const realFetch = global.fetch;
  const garbage = { candidates: [{ content: { parts: [{ text: 'not json' }] } }] };
  global.fetch = async () => ({ json: async () => garbage });
  try {
    await assert.rejects(callJSON('p'), /JSON/);
  } finally { global.fetch = realFetch; }
});

test('text: callJSON falls back to a sibling provider on a transient error (issue #18)', async () => {
  const realFetch = global.fetch;
  let n = 0;
  global.fetch = async url => {
    n++;
    if (String(url).includes('generativelanguage')) {
      const e = new Error('The operation was aborted due to timeout');
      e.name = 'TimeoutError';
      throw e;
    }
    return { json: async () => ({ content: [{ type: 'text', text: '{"ok":2}' }] }) };
  };
  try {
    const hops = [];
    const result = await callJSON('p', { textProvider: 'gemini', onFallback: (from, to) => hops.push([from, to]) });
    assert.deepEqual(result, { ok: 2 });
    assert.equal(n, 2); // one failed gemini attempt, one successful anthropic fallback
    assert.deepEqual(hops, [['gemini', 'anthropic']]); // soft note fires exactly once
  } finally { global.fetch = realFetch; }
});

test('text: callJSON parses a reply wrapped in a ```json fence', async () => {
  const realFetch = global.fetch;
  global.fetch = async () => ({ json: async () => ({ content: [{ type: 'text', text: '```json\n{"ok":3}\n```' }] }) });
  try {
    assert.deepEqual(await callJSON('p', { textProvider: 'anthropic' }), { ok: 3 });
  } finally { global.fetch = realFetch; }
});

test('text: callJSON does not fall back on a non-transient error', async () => {
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('boom'); };
  try {
    await assert.rejects(callJSON('p', { textProvider: 'gemini' }), /boom/);
  } finally { global.fetch = realFetch; }
});

test('text: callJSON injects CANON_FILE contents into the system prompt', async () => {
  const realFetch = global.fetch;
  const canon = path.join(process.env.DATA_DIR, 'canon.md');
  fs.writeFileSync(canon, 'SECRET_CANON_MARKER');
  process.env.CANON_FILE = canon;
  let sent;
  global.fetch = async (url, opts) => {
    sent = JSON.parse(opts.body).system_instruction.parts[0].text;
    return { json: async () => ({ candidates: [{ content: { parts: [{ text: '{}' }] } }] }) };
  };
  try {
    await callJSON('p');
    assert.match(sent, /## Universe canon/);
    assert.match(sent, /SECRET_CANON_MARKER/);
  } finally {
    global.fetch = realFetch;
    delete process.env.CANON_FILE;
  }
});

test('text: extractJSON parses gemini response text parts', () => {
  const api = { candidates: [{ content: { parts: [{ text: '{"a":' }, { text: '1}' }] } }] };
  assert.deepEqual(extractJSON(api), { a: 1 });
});

test('text: validateStage rejects incomplete stages', () => {
  assert.throws(() => validateStage({ name: 'x' }), /missing field: category/);
  const ok = { name: 'x', category: 'c', types: ['Fire'], hp: 50, flavor: 'f',
    moves: [], artPrompt: 'a', description: 'd', backstory: 'b' };
  assert.equal(validateStage(ok), ok);
});

test('text: validateStage rejects bare-string moves, newPokemon retries once on bad shape', async () => {
  const base = { name: 'x', category: 'c', types: ['Fire'], hp: 50, flavor: 'f',
    artPrompt: 'a', description: 'd', backstory: 'b' };
  assert.throws(() => validateStage({ ...base, moves: ['Salsa Squirt', 'Shell Slam'] }),
    /missing field: moves shape/);
  assert.throws(() => validateStage({ ...base, moves: [{ name: 'm', damage: 10 }] }),
    /missing field: moves shape/);

  // bad shape on first generation, good on second -> newPokemon succeeds
  const { newPokemon } = require('../lib/text');
  const realFetch = global.fetch;
  let calls = 0;
  const respond = payload => ({ json: async () => ({
    candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }) });
  global.fetch = async () => {
    calls++;
    const moves = calls === 1 ? ['bare string'] : [{ name: 'm', damage: 10, text: 't' }];
    return respond({ ...base, moves });
  };
  try {
    const data = await newPokemon('test');
    assert.equal(calls, 2);
    assert.equal(data.moves[0].name, 'm');
  } finally {
    global.fetch = realFetch;
  }
});

const { clampStage, rollSpecial, STAGES } = require('../lib/text');

test('text: clampStage clamps into the stage band, rounds to 10, enforces prevHp+10', () => {
  // stage 1: hp [30,120], dmg [10,60]
  const s = { hp: 999, moves: [{ damage: 4 }, { damage: 73 }] };
  clampStage(s, 1, null);
  assert.equal(s.hp, 120);            // ceiling
  assert.equal(s.moves[0].damage, 10); // floor
  assert.equal(s.moves[1].damage, 60); // rounded to 70, then ceiling 60
  const r = { hp: 87, moves: [] };
  clampStage(r, 1, null);
  assert.equal(r.hp, 90);             // rounds to a multiple of 10
  // evolution must beat prior HP by 10 even when the model regresses
  const e = { hp: 90, moves: [] };
  clampStage(e, 3, null, 150);
  assert.equal(e.hp, 160);
  // a variant's own [floor, ceiling] band replaces the stage band
  const m = { hp: 500, moves: [{ damage: 250 }] };
  clampStage(m, 3, 'Mega', 160);
  assert.equal(m.hp, 340);             // Mega ceiling
  assert.equal(m.moves[0].damage, 260); // lifted to the Mega floor
  // a low roll still lands a special above any normal stage 3
  const low = { hp: 100, moves: [{ damage: 60 }] };
  clampStage(low, 3, 'Mega');
  assert.equal(low.hp, 260);
  assert.equal(low.moves[0].damage, 260);
});

test('text: rollSpecial rolls only into stage 3 and honors the odds table', () => {
  assert.equal(rollSpecial(1), null);
  assert.equal(rollSpecial(2), null);
  const saved = STAGES.special.odds;
  try {
    STAGES.special.odds = { Mega: 1 };
    assert.equal(rollSpecial(3).tier, 'Mega');
    STAGES.special.odds = { VMAX: 0, EX: 0, Mega: 0 };
    const miss = rollSpecial(3);
    assert.equal(miss.tier, null);
    assert.ok(miss.roll >= 0 && miss.roll < 1); // the raw roll comes back even on a miss
  } finally {
    STAGES.special.odds = saved;
  }
});

test('text: rollSpecial returns the raw roll and maps the real odds boundaries (VMAX .15, EX .27, Mega .35)', () => {
  const realRandom = Math.random;
  try {
    const at = r => { Math.random = () => r; return rollSpecial(3); };
    assert.deepEqual(at(0.1499), { roll: 0.1499, tier: 'VMAX' });
    assert.equal(at(0.15).tier, 'EX'); // r < acc is exclusive, so the boundary rolls into the next tier
    assert.equal(at(0.2699).tier, 'EX');
    assert.equal(at(0.27).tier, 'Mega');
    assert.equal(at(0.3499).tier, 'Mega');
    assert.deepEqual(at(0.3501), { roll: 0.3501, tier: null }); // 0.15+0.12+0.08 sums to 0.35000000000000003, so test just past it
  } finally {
    Math.random = realRandom;
  }
});

test('api: create, evolve, alter, patch lifecycle', async () => {
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).includes('generativelanguage')) {
      const stage = { name: 'Gyatt', category: 'The Butt Pokemon', types: ['Fairy'], hp: 70,
        flavor: 'f', moves: [{ name: 'Toot', damage: 30, text: 't' }], artPrompt: 'a', description: 'd' };
      const isNew = JSON.parse(opts.body).contents[0].parts[0].text.includes('A kid wants a new Pokemon');
      const payload = isNew
        ? { ...stage, backstory: 'born in a gym sock' }
        : { ...stage, name: 'Gyattzilla', hp: 120, backstory: 'still growing in a gym sock' };
      return { json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }) };
    }
    return realFetch(url, opts);
  };

  const app = require('../server');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (path, method = 'GET', body) => fetch(`${base}${path}`, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async r => ({ status: r.status, body: await parseResponseBody(r) }));

  // spy on the prompt/reference the mock artist receives so we can assert the no-text rule
  // is present and whether a reference image was attached
  const mock = getProvider('mock');
  const realGen = mock.generate;
  let lastPrompt = '', lastReference;
  mock.generate = async a => { lastPrompt = a.prompt; lastReference = a.reference; return realGen(a); };

  try {
    let r = await call('/api/pokemon', 'POST', { prompt: '', provider: 'mock' });
    assert.equal(r.status, 400);

    r = await call('/api/pokemon', 'POST', { prompt: 'a butt pokemon', provider: 'mock' });
    assert.equal(r.status, 200);
    const rec = r.body;
    assert.equal(rec.stages[0].name, 'Gyatt');
    assert.equal(rec.stages[0].art, 'stage-1.png');
    assert.equal(rec.stages[0].backstory, 'born in a gym sock'); // backstory lives on the stage now
    assert.ok(rec.stages[0].number >= 1); // per-stage collector number
    assert.ok(store.readArt(rec.id, 'stage-1.png').length > 0);

    r = await call(`/api/pokemon/${rec.id}/evolve`, 'POST', { instruction: 'make it a dragon', provider: 'mock' });
    assert.match(lastPrompt, /Do not write/); // no-text rule on the evolve prompt
    assert.match(lastPrompt, /make it a dragon/); // evolve steering reaches the image prompt
    assert.equal(r.body.stages.length, 2);
    assert.equal(r.body.stages[1].name, 'Gyattzilla');
    assert.equal(r.body.stages[1].art, 'stage-2.png');
    assert.equal(r.body.stages[1].prompt, 'make it a dragon'); // per-stage Born from
    assert.ok(r.body.stages[1].number > r.body.stages[0].number);
    assert.equal(r.body.stages[1].variant, undefined); // stage 2 never rolls a special
    assert.equal(r.body.stages[1].specialRoll, undefined); // ...and records no roll
    const rollLog = path.join(process.env.DATA_DIR, 'special-rolls.log');
    assert.equal(fs.existsSync(rollLog), false); // nothing logged until a stage 3 roll happens

    // second evolution works (3 stages total), a third is refused: TCG rule
    r = await call(`/api/pokemon/${rec.id}/evolve`, 'POST', { provider: 'mock' });
    assert.equal(r.body.stages.length, 3);
    // the stage 3 roll is recorded on the stage and in the log, and agrees with the variant
    const { roll, tier } = r.body.stages[2].specialRoll;
    assert.ok(roll >= 0 && roll < 1);
    assert.equal(tier, r.body.stages[2].variant ?? null);
    assert.equal(store.get(rec.id).stages[2].specialRoll.roll, roll); // persisted, not just returned
    assert.match(fs.readFileSync(rollLog, 'utf8'), new RegExp(`id=${rec.id} stage=3 roll=${roll} tier=${tier ?? 'none'}\\n$`));
    r = await call(`/api/pokemon/${rec.id}/evolve`, 'POST', { provider: 'mock' });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /fully evolved/i);
    assert.equal(store.get(rec.id).stages.length, 3);

    // delete stage: only the most recent stage may go, earlier stages stay untouched
    r = await call(`/api/pokemon/${rec.id}/stage/0`, 'DELETE');
    assert.equal(r.status, 400);
    assert.match(r.body.error, /most recent/i);
    assert.equal(store.get(rec.id).stages.length, 3); // untouched

    r = await call(`/api/pokemon/${rec.id}/stage/2`, 'DELETE');
    assert.equal(r.status, 200);
    assert.equal(r.body.stages.length, 2);
    assert.equal(r.body.stages[1].name, 'Gyattzilla'); // stage 1 (evolution) survives
    assert.ok(!fs.existsSync(path.join(process.env.DATA_DIR, 'pokemon', rec.id, 'stage-3.png'))); // art cleaned up

    r = await call(`/api/pokemon/${rec.id}/stage/1`, 'DELETE');
    assert.equal(r.status, 200);
    assert.equal(r.body.stages.length, 1);
    assert.equal(r.body.stages[0].name, 'Gyatt'); // back to the basic stage

    r = await call(`/api/pokemon/${rec.id}/stage/0`, 'DELETE'); // can't delete the only stage
    assert.equal(r.status, 400);
    assert.match(r.body.error, /release it into the wild/i);
    assert.equal(store.get(rec.id).stages.length, 1);

    r = await call(`/api/pokemon/${rec.id}/alter`, 'POST', { instruction: 'angrier', stage: 0, provider: 'mock' });
    assert.ok(store.readArt(rec.id, 'stage-1.v1.png').length > 0);
    assert.match(r.body.stages[0].description, /angrier/);
    assert.match(lastPrompt, /Do not write/); // no-text rule on the alter prompt

    // blank Redraw = "draw my original idea again": no 400, art re-saved, backup kept
    fs.rmSync(path.join(process.env.DATA_DIR, 'pokemon', rec.id, 'stage-1.v1.png'));
    r = await call(`/api/pokemon/${rec.id}/alter`, 'POST', { stage: 0, provider: 'mock' });
    assert.equal(r.status, 200);
    assert.equal(r.body.stages[0].art, 'stage-1.png');
    assert.ok(store.readArt(rec.id, 'stage-1.v1.png').length > 0);

    r = await call(`/api/pokemon/${rec.id}`, 'PATCH', { stage: 0, name: 'Sir Gyatt', hp: 90 });
    assert.equal(r.body.stages[0].name, 'Sir Gyatt');
    // editing the stage-0 name renames the dir to follow it; the new id is in the body
    assert.notEqual(r.body.id, rec.id);
    assert.match(r.body.id, /^sir-gyatt-/);
    const renamedId = r.body.id; // old rec.id dir is gone; use the renamed id from here on
    assert.equal(store.get(renamedId).stages[0].hp, 90);

    r = await call('/api/pokemon');
    assert.ok(r.body.some(p => p.id === renamedId));

    r = await call(`/api/pokemon/${renamedId}`, 'DELETE');
    assert.deepEqual(r.body, { ok: true });
    r = await call('/api/pokemon');
    assert.ok(!r.body.some(p => p.id === renamedId)); // released -> gone from the dex

    // A provider error on a non-SSE route must surface the REAL message so the client's
    // friendlyError can map it (e.g. "high demand" -> "The lab is busy"), not a generic mask.
    const re = await call('/api/pokemon', 'POST', { prompt: 'another', provider: 'mock' });
    mock.generate = async () => { throw new Error('gemini: This model is currently experiencing high demand.'); };
    r = await call(`/api/pokemon/${re.body.id}/alter`, 'POST', { stage: 0, provider: 'mock' });
    assert.equal(r.status, 500);
    assert.match(r.body.error, /high demand/);
    mock.generate = realGen;
  } finally {
    srv.close();
    global.fetch = realFetch;
    mock.generate = realGen;
  }
});

test('api: evolve streams text then image phases (two ball swaps)', async () => {
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).includes('generativelanguage')) {
      const stage = { name: 'Gyatt', category: 'The Butt Pokemon', types: ['Fairy'], hp: 70,
        flavor: 'f', moves: [{ name: 'Toot', damage: 30, text: 't' }], artPrompt: 'a', description: 'd',
        backstory: 'b' };
      return { json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(stage) }] } }] }) };
    }
    return realFetch(url, opts);
  };

  const app = require('../server');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, b) => fetch(`${base}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b),
  });

  try {
    const created = await parseResponseBody(await post('/api/pokemon', { prompt: 'a butt pokemon', provider: 'mock' }));
    // Read the raw evolve stream so we can see every event, not just the done payload.
    const res = await post(`/api/pokemon/${created.id}/evolve`, { provider: 'mock' });
    const raw = (await res.text()).split('\n\n').filter(Boolean).map(block => {
      const ev = {};
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) ev.event = line.slice(7);
        if (line.startsWith('data: ')) ev.data = JSON.parse(line.slice(6));
      }
      return ev;
    });
    const phases = raw.filter(e => e.event === 'phase').map(e => e.data.name);
    assert.deepEqual(phases, ['text', 'image']); // two swaps, in order - one per ball
    assert.ok(raw.some(e => e.event === 'done'));
    // issue #19 live console events broadcast globally via /api/console, not on this stream
    assert.ok(!raw.some(e => e.event === 'log'));
  } finally {
    srv.close();
    global.fetch = realFetch;
  }
});

test('api: alter redraw of an evolved stage does not duplicate the description', async () => {
  const realFetch = global.fetch;
  const desc = 'A massive yellow bipedal Pokemon with a long S-curve neck';
  global.fetch = async (url, opts) => {
    if (String(url).includes('generativelanguage')) {
      const stage = { name: 'Zorg', category: 'The Big Pokemon', types: ['Normal'], hp: 70,
        flavor: 'f', moves: [{ name: 'Stomp', damage: 30, text: 't' }], artPrompt: 'a',
        description: desc, backstory: 'b' };
      return { json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(stage) }] } }] }) };
    }
    return realFetch(url, opts);
  };

  const app = require('../server');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, b) => fetch(`${base}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b),
  });
  const mock = getProvider('mock');
  const realGen = mock.generate;
  let lastPrompt = '';
  mock.generate = async a => { lastPrompt = a.prompt; return realGen(a); };

  try {
    const created = await parseResponseBody(await post('/api/pokemon', { prompt: 'a big pokemon', provider: 'mock' }));
    await parseResponseBody(await post(`/api/pokemon/${created.id}/evolve`, { provider: 'mock' })); // stage 1 exists
    // Redraw stage 1 with no instruction (bridge/zai path: mock art is a placeholder, so no reference).
    await parseResponseBody(await post(`/api/pokemon/${created.id}/alter`, { stage: 1, provider: 'mock' }));
    const count = lastPrompt.split(desc).length - 1;
    assert.equal(count, 1, `description should appear once, appeared ${count}`);
  } finally {
    srv.close();
    global.fetch = realFetch;
    mock.generate = realGen;
  }
});

test('api: alter Start Fresh drops the reference image (issue #17)', async () => {
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).includes('generativelanguage')) {
      const stage = { name: 'Zorg', category: 'c', types: ['Normal'], hp: 50,
        flavor: 'f', moves: [{ name: 'Tag', damage: 20, text: 't' }], artPrompt: 'a', description: 'd', backstory: 'b' };
      return { json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(stage) }] } }] }) };
    }
    return realFetch(url, opts);
  };

  const app = require('../server');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, b) => fetch(`${base}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b),
  }).then(async r => ({ status: r.status, body: await parseResponseBody(r) }));

  const mock = getProvider('mock');
  const realGen = mock.generate;
  let lastReference;
  mock.generate = async a => { lastReference = a.reference; return realGen(a); };

  try {
    const created = (await post('/api/pokemon', { prompt: 'a pokemon', provider: 'mock' })).body;
    const artFile = path.join(process.env.DATA_DIR, 'pokemon', created.id, 'stage-1.png');
    fs.writeFileSync(artFile, Buffer.alloc(600)); // real-sized art, not mock's <500-byte placeholder

    await post(`/api/pokemon/${created.id}/alter`, { instruction: 'plain white background', stage: 0, provider: 'mock' });
    assert.ok(lastReference, 'reference should be attached by default when real art exists');

    fs.writeFileSync(artFile, Buffer.alloc(600)); // mock's own generate re-wrote the placeholder; restore it
    await post(`/api/pokemon/${created.id}/alter`, {
      instruction: 'plain white background', stage: 0, provider: 'mock', startFresh: true,
    });
    assert.equal(lastReference, undefined, 'Start Fresh should drop the reference');
  } finally {
    srv.close();
    global.fetch = realFetch;
    mock.generate = realGen;
  }
});

test('api: trainers create profile+avatar (mock), pokemon store createdBy', async () => {
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).includes('generativelanguage')) {
      const asked = JSON.parse(opts.body).contents[0].parts[0].text;
      const payload = asked.includes('A Pokemon trainer named')
        ? { region: 'Kanto', homeGym: 'Pewter City Rock Gym', backstory: 'Grew up hauling boulders near the Pewter City Rock Gym in Kanto.',
            favoritePokemon: 'Snorlax', finishingMove: 'Pulverizing Pancake (Normal, 210)' }
        : { name: 'Owned', category: 'The Owned Pokemon', types: ['Normal'], hp: 50,
            flavor: 'f', moves: [{ name: 'Tag', damage: 20, text: 't' }], artPrompt: 'a', description: 'd', backstory: 'b' };
      return { json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }) };
    }
    return realFetch(url, opts);
  };
  const app = require('../server');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (p, method = 'GET', body) => fetch(`${base}${p}`, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async r => ({ status: r.status, body: await parseResponseBody(r) }));

  try {
    // POST /api/trainers with mock provider -> profile JSON + avatar image file on disk + lore
    let r = await call('/api/trainers', 'POST', { name: 'Max Power', description: 'blue hoodie', provider: 'mock' });
    assert.equal(r.status, 200);
    assert.equal(r.body.name, 'Max Power');
    assert.match(r.body.avatar, /^\/avatars\/max-power\/avatar\.png$/);
    assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, 'trainers', r.body.slug, 'avatar.png')));
    assert.equal(r.body.region, 'Kanto');
    assert.equal(r.body.homeGym, 'Pewter City Rock Gym');

    // GET one trainer returns the persisted lore
    const one = (await call(`/api/trainers/${r.body.slug}`)).body;
    assert.equal(one.backstory, 'Grew up hauling boulders near the Pewter City Rock Gym in Kanto.');
    assert.equal(one.avatar, r.body.avatar);
    assert.equal(one.favoritePokemon, 'Snorlax');
    assert.match(one.finishingMove, /Pulverizing Pancake/);

    // a pre-profile trainer (no lore on disk) gets backfilled once on GET, then persisted
    const legacy = store.trainerCreate({ name: 'Old Timer', description: 'vintage cap' });
    const filled = (await call(`/api/trainers/${legacy.slug}`)).body;
    assert.equal(filled.region, 'Kanto');
    assert.equal(store.trainerGet(legacy.slug).homeGym, 'Pewter City Rock Gym');

    // archive soft-deletes: gone from the list, folder moved aside
    assert.equal((await call(`/api/trainers/${legacy.slug}/archive`, 'POST')).body.ok, true);
    assert.ok(!(await call('/api/trainers')).body.some(t => t.slug === legacy.slug));
    assert.ok(!fs.existsSync(path.join(process.env.DATA_DIR, 'trainers', legacy.slug)));

    // shows up in the listing with an avatar url
    const list = (await call('/api/trainers')).body;
    assert.ok(list.some(t => t.slug === r.body.slug && t.avatar === r.body.avatar));

    // blank name is rejected
    assert.equal((await call('/api/trainers', 'POST', { name: '', provider: 'mock' })).status, 400);

    // creating a pokemon with a trainer records createdBy; without one leaves it unset
    r = await call('/api/pokemon', 'POST', { prompt: 'a thing', provider: 'mock', trainer: 'Max Power' });
    assert.equal(r.body.createdBy, 'Max Power');
    assert.equal(store.get(r.body.id).createdBy, 'Max Power');
    r = await call('/api/pokemon', 'POST', { prompt: 'orphan', provider: 'mock' });
    assert.equal(r.body.createdBy, undefined);
  } finally {
    srv.close();
    global.fetch = realFetch;
  }
});

test('api: cost ledger tracks session and persists all-time', async () => {
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).includes('generativelanguage')) {
      const payload = { name: 'Penny', category: 'The Coin Pokemon', types: ['Steel'], hp: 40,
        flavor: 'f', moves: [{ name: 'Spend', damage: 10, text: 't' }], artPrompt: 'a', description: 'd',
        backstory: 'minted' };
      return { json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }) };
    }
    return realFetch(url, opts);
  };
  const app = require('../server');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (p, method = 'GET', body) => fetch(`${base}${p}`, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async r => ({ status: r.status, body: await parseResponseBody(r) }));

  try {
    // delta-based: the server process is shared across tests, so measure the change
    const before = (await call('/api/config')).body.cost;
    await call('/api/pokemon', 'POST', { prompt: 'a coin pokemon', provider: 'mock' });
    await call('/api/pokemon', 'POST', { prompt: 'another coin', provider: 'mock' });
    const after = (await call('/api/config')).body.cost;
    assert.equal(after.session.images - before.session.images, 2);
    assert.equal(after.session.cost - before.session.cost, 0); // mock is free
    const ledger = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'costs.json'), 'utf8'));
    assert.ok(ledger.images >= 2);
    assert.equal(ledger.images, after.total.images);
  } finally {
    srv.close();
    global.fetch = realFetch;
  }
});

test('api: suggestions (Ask the Professor) appends to a local markdown file', async () => {
  const app = require('../server');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (p, body) => fetch(`${base}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then(async r => ({ status: r.status, body: await parseResponseBody(r) }));

  try {
    let r = await call('/api/suggestions', { idea: '   ' });
    assert.equal(r.status, 400);

    r = await call('/api/suggestions', { idea: 'more Pokemon types please', trainer: 'Max Power' });
    assert.equal(r.status, 200);
    const md = fs.readFileSync(path.join(process.env.DATA_DIR, 'suggestions.md'), 'utf8');
    assert.match(md, /Max Power/);
    assert.match(md, /more Pokemon types please/);
  } finally {
    srv.close();
  }
});

test('api: bridge create fulfilled by an HTTP-driver loop', async () => {
  process.env.BRIDGE_POLL_MS = '40';
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).includes('generativelanguage')) {
      const payload = { name: 'Bridgey', category: 'The Proxy Pokemon', types: ['Steel'], hp: 60,
        flavor: 'f', moves: [{ name: 'Relay', damage: 20, text: 't' }], artPrompt: 'a', description: 'd',
        backstory: 'routed through a browser tab' };
      return { json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }) };
    }
    return realFetch(url, opts);
  };

  const app = require('../server');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (p, method = 'GET', body) => fetch(`${base}${p}`, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async r => ({ status: r.status, body: await parseResponseBody(r) }));

  try {
    // Ping the bridge endpoint so the create handler doesn't reject with bridge-offline
    await call('/api/bridge/ping', 'POST', {});
    // driver: poll for the job, answer with a 1x1 png (mirrors the Brave extension loop)
    const driver = (async () => {
      for (let i = 0; i < 200; i++) {
        const { body: jobs } = await call('/api/bridge/jobs');
        if (jobs.length) {
          await call(`/api/bridge/jobs/${jobs[0].id}/result`, 'POST', { b64: PIXEL_B64, mime: 'image/png' });
          return jobs[0];
        }
        await new Promise(r => setTimeout(r, 20));
      }
    })();

    const created = await call('/api/pokemon', 'POST', { prompt: 'a proxy pokemon', provider: 'bridge' });
    const job = await driver;
    assert.ok(job, 'driver saw a job');
    assert.equal(created.status, 200);
    assert.equal(created.body.stages[0].art, 'stage-1.png');
    assert.ok(store.readArt(created.body.id, 'stage-1.png').length > 0);
  } finally {
    srv.close();
    global.fetch = realFetch;
  }
});

test('text: evolvedStage passes kid guidance into the concept prompt', async () => {
  const { evolvedStage } = require('../lib/text');
  const realFetch = global.fetch;
  let captured;
  const stage = { name: 'x', category: 'c', types: ['Fire'], hp: 90, flavor: 'f',
    moves: [{ name: 'm', damage: 30, text: 't' }], artPrompt: 'a', description: 'd', backstory: 'b' };
  global.fetch = async (url, opts) => {
    captured = JSON.parse(opts.body).contents[0].parts[0].text;
    return { json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(stage) }] } }] }) };
  };
  try {
    await evolvedStage({ backstory: 'b', stages: [{ name: 'S', category: 'c', types: ['Normal'], hp: 70, description: 'sock' }] }, 'make it a dragon');
    assert.match(captured, /The kid wants the evolution to be: make it a dragon/);
    await evolvedStage({ backstory: 'b', stages: [{ name: 'S', category: 'c', types: ['Normal'], hp: 70, description: 'sock' }] });
    assert.doesNotMatch(captured, /The kid wants/);
  } finally { global.fetch = realFetch; }
});

test('autocrop: trims white padding, re-adds uniform margin, survives junk', async () => {
  const sharp = require('sharp');
  const { autocrop } = require('../lib/autocrop');
  // a 400x400 white field with a 100x60 red subject offset toward one corner
  const src = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#ffffff' } })
    .composite([{ input: await sharp({ create: { width: 100, height: 60, channels: 3, background: '#cc2222' } }).png().toBuffer(), left: 30, top: 250 }])
    .png().toBuffer();
  const out = await autocrop({ data: src, mime: 'image/png' });
  const meta = await sharp(out.data).metadata();
  // subject 100x60 + 5% of the short side (60) as margin on each side => 106x66
  assert.ok(Math.abs(meta.width - 106) <= 2, `width ${meta.width} ~ 106`);
  assert.ok(Math.abs(meta.height - 66) <= 2, `height ${meta.height} ~ 66`);
  // placeholder/junk inputs pass through untouched
  const tiny = { data: Buffer.from('notanimage'), mime: 'image/png' };
  assert.equal(await autocrop(tiny), tiny);
});

test('api: concurrent evolves do not lose an update (re-read after await)', async () => {
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).includes('generativelanguage')) {
      const stage = { name: 'Evo', category: 'The Evo Pokemon', types: ['Fire'], hp: 70,
        flavor: 'f', moves: [{ name: 'Hit', damage: 30, text: 't' }], artPrompt: 'a', description: 'd', backstory: 'b' };
      return { json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(stage) }] } }] }) };
    }
    return realFetch(url, opts);
  };
  const app = require('../server');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, b) => fetch(`${base}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b),
  }).then(parseResponseBody);
  const mock = getProvider('mock');
  const realGen = mock.generate;

  try {
    const created = await post('/api/pokemon', { prompt: 'an evo pokemon', provider: 'mock' }); // 1 stage
    // Barrier: hold BOTH image generations until both evolve handlers have passed
    // store.get() and reached the image await, forcing the stale-read interleave.
    let release, arrived = 0;
    const gate = new Promise(r => (release = r));
    mock.generate = async a => { if (++arrived === 2) release(); await gate; return realGen(a); };

    await Promise.all([
      post(`/api/pokemon/${created.id}/evolve`, { provider: 'mock' }),
      post(`/api/pokemon/${created.id}/evolve`, { provider: 'mock' }),
    ]);
    // Both evolutions must persist: 1 -> 2 -> 3. Without the re-read the second save
    // clobbers the first and the record is stuck at 2 stages (a lost update).
    const final = store.get(created.id);
    assert.equal(final.stages.length, 3);
    const nums = final.stages.map(s => s.number);
    assert.equal(new Set(nums).size, nums.length); // collector numbers distinct
  } finally {
    srv.close();
    global.fetch = realFetch;
    mock.generate = realGen;
  }
});

test('store: number allocation is not reused when a record is transiently unreadable', () => {
  const a = store.create({ stages: [{ name: 'Keeper' }] });          // highest dex + collector so far
  const p = path.join(process.env.DATA_DIR, 'pokemon', a.id, 'pokemon.json');
  const good = fs.readFileSync(p);
  fs.writeFileSync(p, '{ transiently corrupt');                      // Drive stall: list() now skips a
  const b = store.create({ stages: [{ name: 'Newcomer' }] });        // must advance past a, not reuse it
  fs.writeFileSync(p, good);                                         // Drive settles: a reappears
  // Monotonic counter => b is strictly above a's numbers regardless of any gaps.
  // Lossy list() allocation => b <= a's numbers (a, the max, was skipped), so both fail.
  assert.ok(b.number > a.number, `dex ${b.number} must exceed ${a.number}`);
  assert.ok(b.stages[0].number > a.stages[0].number, 'collector number must advance');
  const dex = store.list().map(r => r.number);
  assert.equal(new Set(dex).size, dex.length, 'dex numbers unique after a reappears');
});
