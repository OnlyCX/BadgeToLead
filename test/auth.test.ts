import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Device, ORIGIN, start } from './helpers.ts';

test('every route is closed without a login, except the ones a login needs', async () => {
  const fl = await start({ worker: false });
  const open = ['/api/health', '/api/auth/login/options', '/api/auth/login/verify', '/api/auth/link', '/api/auth/register/options', '/api/auth/register/verify'];
  const routes = [
    ['GET', '/api/sync'], ['GET', '/api/leads.csv'], ['POST', '/api/leads'], ['PATCH', '/api/leads/x'], ['DELETE', '/api/leads/x'], ['GET', '/api/leads/x/photo'], ['GET', '/api/leads/x/audio'],
    ['POST', '/api/leads/x/retry'], ['POST', '/api/transcribe'], ['GET', '/api/users'], ['POST', '/api/users'], ['POST', '/api/users/x/link'], ['POST', '/api/users/x/blocked'], ['DELETE', '/api/users/x'],
    ['GET', '/api/me/passkeys'], ['POST', '/api/me/passkeys/options'], ['POST', '/api/me/passkeys/verify'], ['DELETE', '/api/me/passkeys/x'], ['POST', '/api/auth/logout'],
    ['POST', '/api/events'], ['PUT', '/api/events/x'], ['DELETE', '/api/events/x'], ['GET', '/api/settings'], ['PUT', '/api/settings'],
    ['POST', '/api/fields'], ['PUT', '/api/fields/x'], ['DELETE', '/api/fields/x'], ['GET', '/api/providers'], ['PUT', '/api/providers/x'], ['POST', '/api/providers/x/test'], ['GET', '/api/unknown'],
  ] as const;
  for (const [method, url] of routes) assert.equal((await fl.call(method, url)).status, 401, `${method} ${url}`);
  for (const url of ['/%61pi/sync', '/api/%73ync', '/%61pi/leads.csv']) assert.notEqual((await fl.call('GET', url)).status, 200, url);
  // Fails when someone adds a route and forgets this list.
  const known = new Set([...open, ...routes.map(([, url]) => url.replace('/x', '/:id')), '/api/*']);
  const tree = fl.app.printRoutes({ commonPrefix: false });
  for (const [, url] of tree.matchAll(/(?:^|\s)(\/api\/[^\s]+) \(/gm)) assert.ok(known.has(url!), `untested route ${url}`);
  await fl.stop();
});

test('first admin: link works once and only while there is no admin', async () => {
  const fl = await start({ worker: false });
  const link = fl.setupLink();
  assert.match(link, /^https:\/\/leads\.example\.com\/setup#/);
  const first = await fl.register(link, new Device(), { name: 'Demo-Admin' });
  assert.equal(first.status, 200);
  assert.deepEqual([first.setCookie!.name, (first.setCookie as any).httpOnly, (first.setCookie as any).secure, (first.setCookie as any).sameSite], ['__Host-badgetolead', true, true, 'Strict']);
  assert.equal((await fl.call('GET', '/api/sync', { cookie: first.cookie })).json().user.role, 'admin');
  assert.equal((await fl.register(link, new Device(), { name: 'Eve' })).status, 410);
  assert.equal((await fl.register(fl.setupLink(), new Device(), { name: 'Eve' })).status, 410);
  await fl.stop();
});

test('login checks key, origin, user verification and single use', async () => {
  const fl = await start({ worker: false });
  const { device } = await fl.admin();
  assert.equal((await fl.login(device)).status, 200);

  const options = async () => (await fl.call('POST', '/api/auth/login/options')).json();
  const verify = (flow: string, response: object) => fl.call('POST', '/api/auth/login/verify', { body: { flow, response } });
  let step = await options();
  assert.equal((await verify(step.flow, device.get(step.options, 'https://evil.example'))).status, 401);
  step = await options();
  const good = device.get(step.options);
  assert.equal((await verify(step.flow, good)).status, 200);
  assert.equal((await verify(step.flow, good)).status, 400, 'replay');
  step = await options();
  const fake = new Device();
  fake.id = device.id;
  assert.equal((await verify(step.flow, fake.get(step.options))).status, 401, 'wrong key');
  step = await options();
  device.userVerified = false;
  assert.equal((await verify(step.flow, device.get(step.options))).status, 401, 'no Face ID or PIN');
  await fl.stop();
});

test('requests from other sites are refused', async () => {
  const fl = await start({ worker: false });
  const { cookie } = await fl.admin();
  for (const origin of ['https://evil.example', '', 'null']) {
    assert.equal((await fl.call('POST', '/api/events', { cookie, body: { name: 'x' }, headers: { origin } })).status, 403);
  }
  assert.equal((await fl.call('POST', '/api/events', { cookie, body: { name: 'x' } })).status, 200);
  await fl.stop();
});

test('users cannot reach admin functions, blocking ends sessions at once', async () => {
  const fl = await start({ worker: false });
  const { cookie: admin } = await fl.admin();
  const user = await fl.invite(admin);
  for (const [method, url, body] of [
    ['GET', '/api/users'], ['POST', '/api/users', { name: 'x', email: '', role: 'admin' }], ['GET', '/api/providers'], ['GET', '/api/settings'], ['PUT', '/api/settings', { keepDays: 0 }],
    ['POST', '/api/events', { name: 'x' }], ['POST', '/api/fields', { label: 'x' }], ['POST', '/api/providers/anthropic/test'],
  ] as const) assert.equal((await fl.call(method, url, { cookie: user.cookie, body })).status, 403, `${method} ${url}`);

  assert.equal((await fl.call('POST', `/api/users/${user.id}/blocked`, { cookie: admin, body: { blocked: true } })).status, 200);
  assert.equal((await fl.call('GET', '/api/sync', { cookie: user.cookie })).status, 401);
  assert.equal((await fl.login(user.device)).status, 401);
  await fl.stop();
});

test('a new link replaces lost devices, expired links do nothing', async () => {
  const fl = await start({ worker: false });
  const { cookie: admin } = await fl.admin();
  const user = await fl.invite(admin);
  assert.equal((await fl.register(user.link)).status, 410, 'already used');
  const { link } = (await fl.call('POST', `/api/users/${user.id}/link`, { cookie: admin })).json();
  assert.equal((await fl.login(user.device)).status, 200, 'old device works until the link is used');
  const fresh = await fl.register(link);
  assert.equal(fresh.status, 200);
  assert.equal((await fl.login(user.device)).status, 401);
  assert.equal((await fl.call('GET', '/api/sync', { cookie: user.cookie })).status, 401);

  const late = (await fl.call('POST', `/api/users/${user.id}/link`, { cookie: admin })).json().link;
  fl.db.exec('UPDATE links SET expires_at = 1');
  assert.equal((await fl.register(late)).status, 410);
  await fl.stop();
});

test('new logins need a recent passkey check, the last passkey stays', async () => {
  const fl = await start({ worker: false });
  const { cookie } = await fl.admin();
  const [only] = (await fl.call('GET', '/api/me/passkeys', { cookie })).json();
  assert.equal(only.current, true);
  assert.equal((await fl.call('DELETE', `/api/me/passkeys/${only.id}`, { cookie })).status, 409);

  const second = new Device();
  const { flow, options } = (await fl.call('POST', '/api/me/passkeys/options', { cookie })).json();
  assert.equal((await fl.call('POST', '/api/me/passkeys/verify', { cookie, body: { flow, response: second.create(options) } })).status, 200);
  assert.equal((await fl.login(second)).status, 200);

  fl.db.exec(`UPDATE sessions SET auth_at = ${Date.now() - 3_600_000}`);
  const old = await fl.call('POST', '/api/users', { cookie, body: { name: 'x', email: '', role: 'admin' } });
  assert.deepEqual([old.status, old.json().error], [403, 'reauth']);
  await fl.stop();
});

test('the database holds no usable session or link', async () => {
  const fl = await start({ worker: false });
  const { cookie } = await fl.admin();
  const { link } = (await fl.call('POST', '/api/users', { cookie, body: { name: 'x', email: '', role: 'user' } })).json();
  const dump = JSON.stringify([fl.db.prepare('SELECT * FROM sessions').all(), fl.db.prepare('SELECT * FROM links').all()]);
  assert.ok(!dump.includes(cookie.split('=')[1]!) && !dump.includes(link.split('#')[1]!));
  assert.equal(fl.ctx.config.origin, ORIGIN);
  await fl.stop();
});

test('deleting a user ends all access, the leads stay', async () => {
  const fl = await start({ worker: false });
  const { cookie: admin } = await fl.admin();
  const user = await fl.invite(admin, 'admin', 'Demo-Team');
  const eventId = await fl.newEvent(admin);
  assert.equal((await fl.upload(user.cookie, { id: randomUUID(), eventId, last: 'Tolvig' })).status, 201);
  const { link } = (await fl.call('POST', `/api/users/${user.id}/link`, { cookie: admin })).json();

  const me = (await fl.call('GET', '/api/sync', { cookie: admin })).json().user.id;
  assert.equal((await fl.call('DELETE', `/api/users/${me}`, { cookie: admin })).json().error, 'not_yourself');
  assert.equal((await fl.call('DELETE', `/api/users/${user.id}`, { cookie: admin })).status, 200);

  assert.equal((await fl.call('GET', '/api/sync', { cookie: user.cookie })).status, 401);
  assert.equal((await fl.login(user.device)).status, 401);
  assert.equal((await fl.call('POST', '/api/auth/link', { body: { token: link.split('#')[1] } })).status, 410);
  assert.deepEqual((await fl.call('GET', '/api/users', { cookie: admin })).json().map((entry: { id: string }) => entry.id), [me]);
  for (const path of ['link', 'blocked']) assert.equal((await fl.call('POST', `/api/users/${user.id}/${path}`, { cookie: admin, body: path === 'blocked' ? { blocked: false } : undefined })).status, 404);
  assert.deepEqual((await fl.leads(admin)).map((lead) => [lead.last, lead.by]), [['Tolvig', 'Demo-Team']]);
  assert.deepEqual({ ...fl.db.prepare('SELECT email, role FROM users WHERE id = ?').get(user.id) }, { email: '', role: 'user' });

  // Someone without leads leaves nothing behind.
  const other = await fl.invite(admin, 'user', 'Demo-Team 2');
  assert.equal((await fl.call('DELETE', `/api/users/${other.id}`, { cookie: other.cookie })).status, 403);
  await fl.call('DELETE', `/api/users/${other.id}`, { cookie: admin });
  assert.equal(fl.db.prepare('SELECT 1 FROM users WHERE id = ?').get(other.id), undefined);
  await fl.stop();
});
