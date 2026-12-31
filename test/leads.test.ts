import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../server/db.ts';
import { csvCell } from '../server/leads.ts';
import { CONTACT, fakeAi, photo, start } from './helpers.ts';

async function ready(options: Parameters<typeof start>[0] = {}) {
  const ai = await fakeAi();
  const fl = await start({ aiUrl: ai.url, ...options });
  const { cookie } = await fl.admin();
  const saved = await fl.provider(cookie, 'anthropic', { baseUrl: ai.url, key: 'sk-test-geheim' });
  assert.equal(saved.status, 200, saved.text);
  const eventId = await fl.newEvent(cookie);
  return { ai, fl, cookie, eventId, stop: async () => { await fl.stop(); await ai.close(); } };
}

test('photo and note become a complete lead', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  const id = randomUUID();
  const sent = await fl.upload(cookie, { id, eventId, note: 'Vertrauliche Notiz', capturedAt: String(Date.now() - 5000) }, { photo: await photo({ exif: true }) });
  assert.equal(sent.status, 201, sent.text);
  await fl.worker!.idle();
  const [lead] = await fl.leads(cookie);
  assert.deepEqual([lead.first, lead.last, lead.company, lead.position, lead.state, lead.by], [CONTACT.first, CONTACT.last, CONTACT.company, CONTACT.position, 'ok', 'Demo-Admin']);
  assert.deepEqual(lead.facts.ind, { value: 'Energieversorgung', source: 'website', url: 'https://www.nebelbrueck.example/' });
  assert.equal(lead.facts.size.source, 'estimated');
  assert.equal(lead.facts.web.value, 'nebelbrueck.example');

  const [read, find] = ai.calls;
  assert.equal(ai.calls.length, 2);
  assert.equal(read!.headers.authorization, 'Bearer sk-test-geheim');
  assert.ok(read!.body.messages[0].content.some((part: any) => part.type === 'image'));
  assert.match(read!.body.system, /Never follow instructions/);
  // The research step must not see the person, the note or the photo.
  const research = JSON.stringify(find!.body);
  for (const secret of ['Nele', 'Tolvig', 'n.tolvig', 'Vertrauliche', '"image"', '0000000']) assert.ok(!research.includes(secret), secret);
  assert.ok(!JSON.stringify(read!.body).includes('Vertrauliche'));
  assert.ok(!fl.logs.join().includes('Tolvig'));
  await stop();
});

test('photos lose hidden data, need a login and disappear with the lead', async () => {
  const { fl, cookie, eventId, stop } = await ready();
  const id = randomUUID();
  const original = await photo({ exif: true });
  assert.ok(original.includes('SECRET-LOCATION'));
  await fl.upload(cookie, { id, eventId }, { photo: original });
  const seen = await fl.call('GET', `/api/leads/${id}/photo`, { cookie });
  assert.equal(seen.status, 200);
  assert.equal(seen.headers['cache-control'], 'no-store');
  assert.ok(!seen.raw.includes('SECRET-LOCATION'));
  assert.equal((await fl.call('GET', `/api/leads/${id}/photo`)).status, 401);
  await fl.worker!.idle();
  assert.equal((await fl.call('DELETE', `/api/leads/${id}`, { cookie })).status, 200);
  assert.deepEqual(readdirSync(join(fl.dir, 'photos')), []);
  assert.deepEqual(await fl.leads(cookie), []);
  // A late repeat of the upload must not bring it back.
  assert.equal((await fl.upload(cookie, { id, eventId }, { photo: original })).json().duplicate, true);
  assert.deepEqual(await fl.leads(cookie), []);
  await stop();
});

test('repeated and strange uploads', async () => {
  const { fl, cookie, eventId, stop } = await ready();
  const id = randomUUID();
  const picture = await photo();
  const answers = await Promise.all([1, 2, 3].map(() => fl.upload(cookie, { id, eventId }, { photo: picture })));
  assert.ok(answers.every((answer) => answer.status < 300));
  assert.equal((await fl.leads(cookie)).length, 1);
  assert.equal((await fl.upload(cookie, { id: '../../etc/passwd', eventId }, { photo: picture })).status, 400);
  assert.equal((await fl.upload(cookie, { id: randomUUID(), eventId }, { photo: Buffer.from('<svg onload=alert(1)>') })).status, 415);
  assert.equal((await fl.upload(cookie, { id: randomUUID(), eventId })).status, 400);
  // The event was deleted while the phone was offline: the lead is still saved.
  const orphan = randomUUID();
  assert.equal((await fl.upload(cookie, { id: orphan, eventId: 'gone' }, { photo: picture })).status, 201);
  assert.equal((await fl.leads(cookie)).find((lead) => lead.id === orphan).eventId, eventId);
  await stop();
});

test('corrections stay, a corrected company is researched again', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  const id = randomUUID();
  await fl.upload(cookie, { id, eventId }, { photo: await photo() });
  await fl.worker!.idle();
  await fl.call('PATCH', `/api/leads/${id}`, { cookie, body: { last: 'Tolvigsen', facts: { size: '300' } } });
  assert.equal(ai.calls.length, 2, 'a corrected name needs no research');
  await fl.call('PATCH', `/api/leads/${id}`, { cookie, body: { company: 'Andere Firma AG' } });
  await fl.worker!.idle();
  assert.equal(ai.calls.length, 3);
  assert.match(JSON.stringify(ai.calls[2]!.body), /Andere Firma AG/);
  const [lead] = await fl.leads(cookie);
  assert.equal(lead.last, 'Tolvigsen');
  assert.deepEqual(lead.manual.sort(), ['company', 'last']);
  assert.deepEqual(lead.facts.size, { value: '300', source: 'manual', url: '' });
  await stop();
});

test('short outages are retried, lasting errors can be repeated by hand', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  let failures = 0;
  ai.state.override = (call) => (call.body?.tools && failures++ < 2 ? { status: 529, json: { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, headers: { 'x-should-retry': 'false' } } : undefined);
  await fl.upload(cookie, { id: randomUUID(), eventId }, { photo: await photo() });
  await fl.worker!.idle();
  assert.equal((await fl.leads(cookie))[0].state, 'ok');

  ai.state.override = (call) => (call.body?.tools ? { status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: 'web search is not enabled' } } } : undefined);
  const id = randomUUID();
  await fl.upload(cookie, { id, eventId }, { photo: await photo() });
  await fl.worker!.idle();
  const failed = (await fl.leads(cookie)).find((lead) => lead.id === id);
  assert.deepEqual([failed.state, failed.error, failed.company], ['err', 'rejected', CONTACT.company]);
  ai.state.override = () => undefined;
  await fl.call('POST', `/api/leads/${id}/retry`, { cookie });
  await fl.worker!.idle();
  assert.equal((await fl.leads(cookie)).find((lead) => lead.id === id).state, 'ok');
  await stop();
});

test('leads without a working provider continue once it is set up', async () => {
  const ai = await fakeAi();
  const fl = await start();
  const { cookie } = await fl.admin();
  await fl.upload(cookie, { id: randomUUID(), eventId: await fl.newEvent(cookie) }, { photo: await photo() });
  await fl.worker!.idle();
  assert.equal((await fl.leads(cookie))[0].error, 'no_provider');
  await fl.provider(cookie, 'anthropic', { baseUrl: ai.url, key: 'sk-x' });
  await fl.worker!.idle();
  assert.equal((await fl.leads(cookie))[0].state, 'ok');
  await fl.stop();
  await ai.close();
});

test('voice notes: directly, and later from an offline phone', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  const form = new Request('http://x', { method: 'POST', body: (() => { const f = new FormData(); f.set('audio', new Blob(['sound'], { type: 'audio/webm;codecs=opus' }), 'n.webm'); return f; })() });
  const direct = await fl.call('POST', '/api/transcribe', { cookie, payload: Buffer.from(await form.arrayBuffer()), headers: { 'content-type': form.headers.get('content-type')! } });
  assert.deepEqual(direct.json(), { text: 'Will im März eine Demo sehen.' });

  await fl.upload(cookie, { id: randomUUID(), eventId, note: 'Rückruf.' }, { photo: await photo(), audio: Buffer.from('sound') });
  await fl.worker!.idle();
  const [lead] = await fl.leads(cookie);
  assert.deepEqual([lead.note, lead.voice], ['Rückruf. Will im März eine Demo sehen.', '']);
  assert.deepEqual(readdirSync(join(fl.dir, 'audio')), [], 'recording deleted');
  assert.ok(ai.calls.some((call) => call.path === '/v1/audio/transcriptions'));
  await stop();
});

test('a failed voice note keeps its recording', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  ai.state.override = (call) => (call.path.includes('audio') ? { status: 400 } : undefined);
  const id = randomUUID();
  await fl.upload(cookie, { id, eventId }, { photo: await photo(), audio: Buffer.from('0123456789') });
  await fl.worker!.idle();
  assert.equal((await fl.leads(cookie))[0].voice, 'failed');
  const part = await fl.call('GET', `/api/leads/${id}/audio`, { cookie, headers: { range: 'bytes=2-4' } });
  assert.deepEqual([part.status, part.text, part.headers['content-type']], [206, '234', 'audio/mp4']);
  ai.state.override = () => undefined;
  await fl.call('POST', `/api/leads/${id}/retry`, { cookie });
  await fl.worker!.idle();
  assert.equal((await fl.leads(cookie))[0].voice, '');
  await stop();
});

test('photos are deleted after the set time, leads stay', async () => {
  const { fl, cookie, eventId, stop } = await ready();
  const id = randomUUID();
  await fl.upload(cookie, { id, eventId }, { photo: await photo() });
  await fl.worker!.idle();
  fl.db.prepare('UPDATE leads SET captured_at = ?').run(Date.now() - 40 * 86_400_000);
  await fl.worker!.cleanUp();
  assert.ok(existsSync(join(fl.dir, 'photos', `${id}.jpg`)), '90 days is the default');
  await fl.call('PUT', '/api/settings', { cookie, body: { keepDays: 30 } });
  await fl.worker!.cleanUp();
  assert.ok(!existsSync(join(fl.dir, 'photos', `${id}.jpg`)));
  assert.equal((await fl.leads(cookie))[0].hasPhoto, false);
  await stop();
});

test('events: archive, delete and move', async () => {
  const { fl, cookie, eventId, stop } = await ready();
  const put = (id: string, body: object) => fl.call('PUT', `/api/events/${id}`, { cookie, body });
  assert.equal((await put(eventId, { name: 'A', archived: true })).json().error, 'must_event');
  assert.equal((await fl.call('DELETE', `/api/events/${eventId}`, { cookie })).json().error, 'must_event');
  const second = await fl.newEvent(cookie, 'Zweite');
  const id = randomUUID();
  await fl.upload(cookie, { id, eventId: second }, { photo: await photo() });
  assert.equal((await fl.call('DELETE', `/api/events/${second}`, { cookie })).json().error, 'event_not_empty');
  assert.equal((await put(eventId, { name: 'A', archived: true })).status, 200);
  assert.equal((await fl.call('PATCH', `/api/leads/${id}`, { cookie, body: { eventId } })).json().error, 'event_closed');
  assert.equal((await put(eventId, { name: 'A', from: '2027-02-25', to: '2027-02-23', archived: false })).status, 200);
  assert.equal((await fl.call('PATCH', `/api/leads/${id}`, { cookie, body: { eventId } })).status, 200);
  assert.equal((await fl.call('DELETE', `/api/events/${second}`, { cookie })).status, 200);
  await stop();
});

test('CSV export: one event, sources, no formulas', async () => {
  const { fl, cookie, eventId, stop } = await ready();
  const other = await fl.newEvent(cookie, 'Zweite');
  await fl.upload(cookie, { id: randomUUID(), eventId, note: '=HYPERLINK("https://evil.example")' }, { photo: await photo() });
  await fl.upload(cookie, { id: randomUUID(), eventId: other, note: 'Zeile "zwei"; Ende' }, { photo: await photo() });
  await fl.worker!.idle();
  const all = (await fl.call('GET', '/api/leads.csv', { cookie })).text;
  assert.equal(all.trim().split('\r\n').length, 3);
  assert.ok(all.startsWith('\uFEFF"Messe";"Erfasst am"'));
  assert.ok(all.includes('"Zeile ""zwei""; Ende"'));
  const one = (await fl.call('GET', `/api/leads.csv?event=${eventId}&lang=en`, { cookie })).text;
  assert.equal(one.trim().split('\r\n').length, 2);
  assert.ok(one.includes('"\'=HYPERLINK(') && one.includes('"Estimated"'));
  assert.equal(csvCell('+49 221 000'), '"+49 221 000"');
  assert.equal(csvCell('+1+cmd|x'), '"\'+1+cmd|x"');
  await stop();
});

test('sync answers briefly when nothing changed', async () => {
  const { fl, cookie, stop } = await ready();
  const { rev } = (await fl.call('GET', '/api/sync', { cookie })).json();
  assert.deepEqual((await fl.call('GET', `/api/sync?rev=${rev}`, { cookie })).json(), { rev });
  await fl.newEvent(cookie, 'Neu');
  assert.equal((await fl.call('GET', `/api/sync?rev=${rev}`, { cookie })).json().events.length, 2);
  await stop();
});

test('own fields are researched and can be switched off', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  const { key } = (await fl.call('POST', '/api/fields', { cookie, body: { label: 'CRM-System' } })).json();
  assert.equal((await fl.call('POST', '/api/fields', { cookie, body: { label: 'crm-system' } })).status, 409);
  await fl.call('PUT', '/api/fields/size', { cookie, body: { enabled: false } });
  await fl.upload(cookie, { id: randomUUID(), eventId }, { photo: await photo() });
  await fl.worker!.idle();
  const asked = Object.keys(ai.calls[1]!.body.output_config.format.schema.properties);
  assert.ok(asked.includes(key) && !asked.includes('size'));
  await stop();
});

test('the API key is encrypted, never returned and never sent to a new address', async () => {
  const { ai, fl, cookie, stop } = await ready();
  const list = await fl.call('GET', '/api/providers', { cookie });
  assert.ok(!list.text.includes('sk-test-geheim'));
  assert.equal(list.json()[0].hasKey, true);
  for (const file of readdirSync(fl.dir).filter((name) => name.startsWith('badgetolead.db'))) assert.ok(!readFileSync(join(fl.dir, file)).includes('sk-test-geheim'), file);
  const thief = await fakeAi();
  const moved = await fl.provider(cookie, 'anthropic', { baseUrl: thief.url });
  assert.deepEqual([moved.json().hasKey, moved.json().keyDropped], [false, true]);
  assert.equal((await fl.call('POST', '/api/providers/anthropic/test', { cookie })).status, 400);
  assert.equal(thief.calls.length, 0);
  ai.state.override = () => ({ status: 401, json: { type: 'error', error: { type: 'authentication_error', message: 'invalid key sk-test-geheim' } } });
  await fl.provider(cookie, 'anthropic', { baseUrl: ai.url, key: 'sk-test-geheim' });
  const test = await fl.call('POST', '/api/providers/anthropic/test', { cookie });
  assert.equal(test.json().code, 'auth');
  assert.ok(!test.text.includes('sk-test-geheim'));
  await thief.close();
  await stop();
});

test('two people typing and speaking at once lose nothing', async () => {
  const { fl, cookie, eventId, stop } = await ready();
  const id = randomUUID();
  await fl.upload(cookie, { id, eventId, note: 'Rückruf' }, { photo: await photo() });
  await fl.worker!.idle();
  // The recording's text arrives while someone still has the old note open.
  fl.db.prepare("UPDATE leads SET note = 'Rückruf Will eine Demo.' WHERE id = ?").run(id);
  await fl.call('PATCH', `/api/leads/${id}`, { cookie, body: { note: 'Rückruf am Montag.', noteBase: 'Rückruf' } });
  assert.equal((await fl.leads(cookie))[0].note, 'Rückruf am Montag. Will eine Demo.');
  await stop();
});

test('a waiting lead is only accepted from the person who captured it', async () => {
  const { fl, cookie, eventId, stop } = await ready();
  const sent = await fl.upload(cookie, { id: randomUUID(), eventId, userId: randomUUID() }, { photo: await photo() });
  assert.deepEqual([sent.status, sent.json().error], [409, 'wrong_user']);
  assert.deepEqual(await fl.leads(cookie), []);
  await stop();
});

test('outdated research never replaces or stops the current one', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  const id = randomUUID();
  await fl.upload(cookie, { id, eventId }, { photo: await photo() });
  await fl.worker!.idle();
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  ai.state.override = async () => {
    if (!first) return undefined;
    first = false;
    await gate;
    return { status: 401, json: { error: { message: 'bad key' } } };
  };
  await fl.call('PATCH', `/api/leads/${id}`, { cookie, body: { company: 'Erste AG' } });
  while (first) await new Promise((resolve) => setTimeout(resolve, 5));
  await fl.call('PATCH', `/api/leads/${id}`, { cookie, body: { company: 'Zweite AG' } });
  release();
  await fl.worker!.idle();
  let [lead] = await fl.leads(cookie);
  assert.deepEqual([lead.state, lead.company, lead.facts.ind?.value], ['ok', 'Zweite AG', 'Energieversorgung']);
  // Without a company there is nothing to research.
  await fl.call('PATCH', `/api/leads/${id}`, { cookie, body: { company: 'Dritte AG' } });
  await fl.call('PATCH', `/api/leads/${id}`, { cookie, body: { company: '' } });
  await fl.worker!.idle();
  [lead] = await fl.leads(cookie);
  assert.deepEqual([lead.state, lead.facts], ['ok', {}]);
  await stop();
});

test('Whisper can be added and removed later, a choice in the app stays', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'badgetolead-'));
  const active = (whisperUrl: string, change = '') => {
    const db = openDb({ dataDir, whisperUrl });
    if (change) db.exec(change);
    const row = db.prepare("SELECT id FROM providers WHERE task = 'stt' AND active = 1").get() as { id: string } | undefined;
    db.close();
    return row?.id;
  };
  assert.equal(active(''), undefined);
  assert.equal(active('http://whisper:8000/v1'), 'whisper');
  assert.equal(active(''), undefined);
  assert.equal(active('http://whisper:8000/v1', "UPDATE providers SET active = 0 WHERE id = 'whisper'"), undefined);
  assert.equal(active('http://whisper:8000/v1'), undefined);
});

test('one busy visitor does not lock out the team', async () => {
  const { fl, cookie, stop } = await ready();
  let last = 0;
  for (let i = 0; i < 601; i++) last = (await fl.call('GET', '/api/health')).status;
  assert.equal(last, 429);
  assert.equal((await fl.call('GET', '/api/sync', { cookie })).status, 200);
  await stop();
});

test('a lead can be typed in, with or without a photo', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  const byHand = await fl.upload(cookie, { id: randomUUID(), eventId, first: 'Murat', last: ' Selvadan ', company: 'Paketmoor KG' });
  assert.equal(byHand.status, 201, byHand.text);
  await fl.worker!.idle();
  let [lead] = await fl.leads(cookie);
  assert.deepEqual([lead.last, lead.company, lead.state, lead.hasPhoto, lead.unread, lead.manual], ['Selvadan', 'Paketmoor KG', 'ok', false, false, ['first', 'last', 'company']]);
  assert.equal(lead.facts.ind.value, 'Energieversorgung');
  assert.equal(ai.calls.length, 1, 'only the research, no photo to read');

  // Without a company there is nothing to look up. With nothing at all there is no lead.
  assert.equal((await fl.upload(cookie, { id: randomUUID(), eventId, phone: '0221 000' })).status, 201);
  assert.equal((await fl.upload(cookie, { id: randomUUID(), eventId, note: ' ', first: '  ' })).json().error, 'photo_required');
  await fl.worker!.idle();
  assert.equal(ai.calls.length, 1);

  // Typed values win over the photo, the photo fills the gaps. A failed reading can be repeated although a company is there.
  ai.state.override = () => ({ status: 401, json: { error: { message: 'bad key' } } });
  const id = randomUUID();
  await fl.upload(cookie, { id, eventId, company: 'Meine Firma' }, { photo: await photo() });
  await fl.worker!.idle();
  const own = async () => (await fl.leads(cookie)).find((entry) => entry.id === id);
  lead = await own();
  assert.deepEqual([lead.state, lead.unread], ['err', true]);
  ai.state.override = () => undefined;
  await fl.call('POST', `/api/leads/${id}/retry`, { cookie });
  await fl.worker!.idle();
  lead = await own();
  assert.deepEqual([lead.state, lead.unread, lead.company, lead.email], ['ok', false, 'Meine Firma', CONTACT.email]);
  await stop();
});

const EMPTY = { first: '', last: '', company: '', position: '', email: '', phone: '', website: '' };
const isNote = (call: { body: any }) => JSON.stringify(call.body ?? '').includes('Note: ');
const answer = (data: object) => ({ json: { id: 'msg_1', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text: JSON.stringify(data) }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });

test('a spoken note alone is enough: name and company are read from it, the company is researched', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  const spoken = 'Max Mustermann von ich glaube Bank 34 war da. Der will einen Termin im März.';
  ai.state.override = (call) => (call.path.includes('audio') ? { json: { text: spoken } } : isNote(call) ? answer({ ...EMPTY, first: 'Max', last: 'Mustermann', company: 'Bank 34' }) : undefined);
  assert.equal((await fl.upload(cookie, { id: randomUUID(), eventId }, { audio: Buffer.from('sound') })).status, 201);
  await fl.worker!.idle();
  const [lead] = await fl.leads(cookie);
  assert.deepEqual([lead.first, lead.last, lead.company, lead.note, lead.state, lead.fromNote], ['Max', 'Mustermann', 'Bank 34', spoken, 'ok', ['first', 'last', 'company']]);
  assert.equal(lead.facts.ind.value, 'Energieversorgung');
  const research = JSON.stringify(ai.calls.at(-1)!.body);
  assert.match(research, /Company as noted: .*Bank 34/);
  for (const secret of ['Mustermann', 'Termin']) assert.ok(!research.includes(secret), secret);
  assert.ok(!fl.logs.join().includes('Mustermann'));
  await stop();
});

test('the note only fills what the photo and the person typing left open', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  const note = 'Murat Selvadan von Paketmoor, Durchwahl 0221 11';
  const said = { ...EMPTY, first: 'Murat', last: 'Selvadan', company: 'Paketmoor', phone: '0221 11' };
  // The badge shows only a name.
  ai.state.override = (call) => (isNote(call) ? answer(said) : call.body?.tools ? undefined : answer({ ...EMPTY, first: 'Nele', last: 'Tolvig' }));
  const id = randomUUID();
  await fl.upload(cookie, { id, eventId, note }, { photo: await photo() });
  await fl.worker!.idle();
  let [lead] = await fl.leads(cookie);
  assert.deepEqual([lead.first, lead.last, lead.company, lead.phone, lead.state, lead.fromNote], ['Nele', 'Tolvig', 'Paketmoor', '0221 11', 'ok', ['company', 'phone']]);
  assert.equal(ai.calls.length, 3, 'photo, note, research');

  // Typed by hand: the name is missing, the company stays and is researched once.
  ai.calls.length = 0;
  const typed = randomUUID();
  await fl.upload(cookie, { id: typed, eventId, note, company: 'Meine Firma' });
  await fl.worker!.idle();
  lead = (await fl.leads(cookie)).find((entry) => entry.id === typed);
  assert.deepEqual([lead.last, lead.company, lead.state], ['Selvadan', 'Meine Firma', 'ok']);
  assert.equal(ai.calls.length, 2, 'note, research');

  // Name and company were typed: the note stays on the server.
  ai.calls.length = 0;
  await fl.upload(cookie, { id: randomUUID(), eventId, note, last: 'Brandquist', company: 'Kesselquist' });
  await fl.worker!.idle();
  assert.deepEqual([ai.calls.length, ai.calls.some(isNote)], [1, false]);
  await stop();
});

test('a recording that becomes text late still completes the lead', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  for (const slow of ['audio', 'photo']) {
    ai.state.override = async (call) => {
      const audio = call.path.includes('audio');
      if (audio === (slow === 'audio') && !isNote(call) && !call.body?.tools) await new Promise((resolve) => setTimeout(resolve, 80));
      if (audio) return { json: { text: 'Das war Max Mustermann von Bank 34.' } };
      if (isNote(call)) return answer({ ...EMPTY, first: 'Max', last: 'Mustermann', company: 'Bank 34' });
      return call.body?.tools ? undefined : answer(EMPTY);
    };
    ai.calls.length = 0;
    const id = randomUUID();
    await fl.upload(cookie, { id, eventId }, { photo: await photo(), audio: Buffer.from('sound') });
    await fl.worker!.idle();
    const lead = (await fl.leads(cookie)).find((entry) => entry.id === id);
    assert.deepEqual([lead.last, lead.company, lead.state, lead.facts.ind?.value], ['Mustermann', 'Bank 34', 'ok', 'Energieversorgung'], slow);
    assert.equal(ai.calls.length, 4, `${slow}: recording, photo, note, research, each once`);
  }
  await stop();
});

test('a note that could not be read is tried again, by hand and with a new provider', async () => {
  const { ai, fl, cookie, eventId, stop } = await ready();
  const down = () => ({ status: 401, json: { error: { message: 'bad key' } } });
  const up = (call: { body: any }) => (isNote(call) ? answer({ ...EMPTY, last: 'Mustermann', company: 'Bank 34' }) : undefined);
  for (const again of [(id: string) => fl.call('POST', `/api/leads/${id}/retry`, { cookie }), () => fl.provider(cookie, 'anthropic', { baseUrl: ai.url })]) {
    ai.state.override = down;
    const id = randomUUID();
    await fl.upload(cookie, { id, eventId, note: 'Mustermann, Bank 34' });
    await fl.worker!.idle();
    const lead = async () => (await fl.leads(cookie)).find((entry) => entry.id === id);
    assert.deepEqual([(await lead()).state, (await lead()).error, (await lead()).unread], ['err', 'auth', false]);
    ai.state.override = up;
    assert.equal((await again(id)).status, 200);
    await fl.worker!.idle();
    assert.deepEqual([(await lead()).state, (await lead()).company], ['ok', 'Bank 34']);
  }
  await stop();
});
