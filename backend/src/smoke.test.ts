import './env';
import assert from 'node:assert/strict';
import { MongoMemoryReplSet } from 'mongodb-memory-server';


const unit = (v: number[]) => { const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)); return v.map(x => x / n); };
const emb = (seed: number) => unit(Array.from({ length: 192 }, (_, i) => Math.sin(i * seed + seed)));
const mix = (a: number[], b: number[], w: number) => unit(a.map((x, i) => x + w * b[i])); // vector at a known distance from a
const reg = (e: number[] | number, n = 6) => Array.from({ length: n }, () => (typeof e === 'number' ? emb(e) : e));
let base = '', tok = '';
async function punchCall(b: any, token: string) {
  const ch = await call('GET', `/me/punch-challenge?type=${b.type}`, undefined, token);
  const { embedding, frames, actions, nonce, ...rest } = b;
  return call('POST', '/punch', { ...rest, nonce: nonce ?? ch.json.nonce, frames: frames ?? [embedding, embedding], actionsDone: actions ?? ch.json.actions }, token);
}
async function call(method: string, path: string, body?: any, token?: string) {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json };
}

(async () => {
  // isolated throw-away database: never touches the real one
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.DATABASE_URL = mongo.getUri('attendance_test');
  const { execSync } = await import('node:child_process');
  execSync('npx prisma db push --skip-generate --accept-data-loss', { stdio: 'ignore', env: process.env });
  const { app } = await import('./index');
  const { prisma } = await import('./db');
  const { ensureOwner } = await import('./bootstrap');
  // tests must never depend on (or call) the real ERP settings in .env (Prisma loads .env itself on import)
  for (const k of Object.keys(process.env)) if (k.startsWith('ERP_')) delete process.env[k];
  await ensureOwner();
  const srv = app.listen(0); base = `http://localhost:${(srv.address() as any).port}/api`;

  // ---- accounts live in the User collection ----
  assert.equal((await call('POST', '/auth/login', { identifier: 'asha', password: 'Pass1234' })).json.code, 'BAD_CREDENTIALS', 'unknown user');
  const o = await call('POST', '/auth/login', { identifier: 'owner', password: 'owner123' }); // dev default owner
  assert.equal(o.status, 200); const ot = o.json.token;
  assert.equal((await call('POST', '/auth/login', { identifier: 'OWNER', password: 'owner123' })).status, 200, 'usernames are case-insensitive');
  assert.equal((await call('POST', '/auth/login', { identifier: 'owner', password: 'wrong' })).json.code, 'BAD_CREDENTIALS');
  assert.equal(await prisma.user.count({ where: { role: 'OWNER' } }), 1);
  await call('PUT', '/owner/settings', { officeLat: 12.9716, officeLng: 77.5946, radiusM: 100, workStart: '00:00', workEnd: '23:59', graceMinutes: 0, workDays: '0,1,2,3,4,5,6', lunchStart: '00:00', lunchEnd: '00:01', lunchMinutes: 60 }, ot);

  // owner creates employees (profile + sign-in account)
  const bcrypt = (await import('bcryptjs')).default;
  const { DEMO_EMPLOYEES } = await import('./demoData');
  const mk = await call('POST', '/owner/employees', { name: 'Asha Kumar', username: 'Asha', password: 'Pass1234', department: 'Sales' }, ot);
  assert.equal(mk.status, 200, JSON.stringify(mk.json)); assert.equal(mk.json.username, 'asha'); assert.equal(mk.json.employee.externalId, 'E001', 'next employee id is automatic');
  assert.equal(mk.json.password, undefined, 'a password the owner typed is not echoed back');
  assert.equal((await call('POST', '/owner/employees', { name: 'Dup', username: 'asha', password: 'Pass1234' }, ot)).json.code, 'USERNAME_TAKEN');
  assert.equal((await call('POST', '/owner/employees', { name: 'Short', username: 'shorty', password: '123' }, ot)).status, 400, 'password too short');
  assert.equal((await call('POST', '/owner/employees', { name: 'Bad Name', username: 'a b', password: 'Pass1234' }, ot)).status, 400, 'username characters');
  assert.equal((await call('POST', '/owner/employees', { name: 'Same Id', username: 'sameid', password: 'Pass1234', externalId: 'E001' }, ot)).json.code, 'ID_TAKEN');
  assert.equal((await call('POST', '/owner/employees', { name: 'Nobody', username: 'nobody', password: 'Pass1234' }, tok)).status, 401, 'employees cannot create accounts');
  // the rest of the demo staff, straight into the database (as the seed script does)
  for (const m of DEMO_EMPLOYEES.filter(x => x.username !== 'asha')) {
    const e = await prisma.employee.create({ data: { externalId: m.id, name: m.name, email: m.email, department: m.department } });
    await prisma.user.create({ data: { username: m.username, passwordHash: await bcrypt.hash('Pass1234', 4), role: 'EMPLOYEE', employeeId: e.id } });
  }
  assert.equal((await call('POST', '/owner/sync', {}, ot)).status, 404, 'manual sync endpoint is gone');
  assert.equal((await call('POST', '/auth/login', { identifier: 'boss', password: 'admin123' })).json.code, 'BAD_CREDENTIALS', 'there are no built-in demo accounts');
  assert.equal((await call('GET', '/mock-erp/login')).status, 404, 'mock ERP is gone');

  // generated passwords, reset and deactivate
  const gen = await call('POST', '/owner/employees', { name: 'Temp Person', username: 'temp.person' }, ot);
  assert.equal(gen.status, 200); assert.equal(gen.json.password.length, 10, 'a generated password is shown once');
  assert.equal((await call('POST', '/auth/login', { identifier: 'temp.person', password: gen.json.password })).status, 200);
  const rp = await call('POST', `/owner/employees/${gen.json.employee.id}/reset-password`, {}, ot);
  assert.equal(rp.status, 200); assert.notEqual(rp.json.password, gen.json.password);
  assert.equal((await call('POST', '/auth/login', { identifier: 'temp.person', password: gen.json.password })).json.code, 'BAD_CREDENTIALS', 'old password stops working');
  assert.equal((await call('POST', '/auth/login', { identifier: 'temp.person', password: rp.json.password })).status, 200);
  assert.equal((await call('POST', `/owner/employees/${gen.json.employee.id}/active`, { active: false }, ot)).status, 200);
  assert.equal((await call('POST', '/auth/login', { identifier: 'temp.person', password: rp.json.password })).json.code, 'INACTIVE', 'deactivated accounts cannot sign in');
  assert.equal((await call('POST', `/owner/employees/${gen.json.employee.id}/active`, { active: true }, ot)).status, 200);
  assert.equal((await call('POST', '/auth/login', { identifier: 'temp.person', password: rp.json.password })).status, 200);
  assert.equal((await call('POST', `/owner/employees/${gen.json.employee.id}/active`, { active: false }, ot)).status, 200); // keep the absent count below unchanged
  const list = await call('GET', '/owner/employees', undefined, ot);
  assert.equal(list.json.find((x: any) => x.externalId === 'E001').username, 'asha', 'owner list shows usernames');
  assert.equal((await call('GET', '/owner/dashboard', undefined, (await call('POST', '/auth/login', { identifier: 'asha', password: 'Pass1234' })).json.token)).status, 401, 'employee cannot use owner API');

  const l = await call('POST', '/auth/login', { identifier: 'asha', password: 'Pass1234' });
  assert.equal(l.status, 200); tok = l.json.token;
  const here = { lat: 12.9716, lng: 77.5946, accuracy: 10, isMock: false };

  assert.equal((await punchCall({ type: 'IN', ...here, embedding: emb(1) }, tok)).json.code, 'FACE_NOT_REGISTERED');
  // registration needs the owner's approval
  assert.equal((await call('POST', '/me/face/reset-request', { reason: 'x' }, tok)).json.code, 'NOT_REGISTERED');
  assert.equal((await call('POST', '/me/face/register', { embeddings: reg(1), photo: 'AAAA' }, tok)).json.status, 'PENDING');
  assert.equal((await call('POST', '/me/face/register', { embeddings: reg(1) }, tok)).json.code, 'FACE_PENDING');
  assert.equal((await punchCall({ type: 'IN', ...here, embedding: emb(1) }, tok)).json.code, 'FACE_PENDING');
  const regs = await call('GET', '/owner/face-registrations', undefined, ot);
  assert.equal(regs.json.length, 1); assert.equal(regs.json[0].photo, 'AAAA');
  assert.equal((await call('GET', '/owner/face-registrations', undefined, tok)).status, 401);
  // owner rejects once -> employee sees the reason and can register again
  assert.equal((await call('POST', `/owner/face-registrations/${regs.json[0].id}/reject`, { note: 'too dark' }, ot)).status, 200);
  assert.equal((await call('GET', '/me', undefined, tok)).json.faceNote, 'too dark');
  assert.equal((await call('POST', '/me/face/register', { embeddings: reg(1), photo: 'BBBB' }, tok)).status, 200);
  assert.equal((await call('POST', `/owner/face-registrations/${regs.json[0].id}/approve`, {}, ot)).status, 200);
  assert.equal((await call('POST', `/owner/face-registrations/${regs.json[0].id}/approve`, {}, ot)).json.code, 'RESOLVED');
  assert.equal((await call('POST', '/me/face/register', { embeddings: reg(1) }, tok)).json.code, 'FACE_EXISTS');

  // ---- registration quality rules ----
  const imran = (await call('POST', '/auth/login', { identifier: 'imran', password: 'Pass1234' })).json.token;
  assert.equal((await call('POST', '/me/face/register', { embeddings: reg(5, 3) }, imran)).status, 400, 'needs at least 4 samples');
  assert.equal((await call('POST', '/me/face/register', { embeddings: [...reg(5, 3), ...reg(9, 3)] }, imran)).json.code, 'REGISTRATION_INCONSISTENT', 'mixed people');
  assert.equal((await call('POST', '/me/face/register', { embeddings: reg(emb(5).map(x => x * 2)) }, imran)).json.code, 'BAD_FACE_DATA', 'not a unit vector');
  assert.equal((await call('POST', '/me/face/register', { embeddings: reg([1, 2, 3]) }, imran)).json.code, 'BAD_FACE_DATA', 'wrong length');
  const raviT = (await call('POST', '/auth/login', { identifier: 'ravi', password: 'Pass1234' })).json.token;
  assert.equal((await call('POST', '/me/face/register', { embeddings: reg(3) }, raviT)).status, 200);
  const raviRow = await prisma.employee.findUniqueOrThrow({ where: { externalId: 'E002' } });
  assert.equal((await call('POST', `/owner/face-registrations/${raviRow.id}/approve`, {}, ot)).status, 200);

  assert.equal((await punchCall({ type: 'IN', ...here, isMock: true, embedding: emb(1) }, tok)).json.code, 'MOCK_LOCATION');
  assert.equal((await punchCall({ type: 'IN', ...here, accuracy: 200, embedding: emb(1) }, tok)).json.code, 'GPS_ACCURACY');
  assert.equal((await punchCall({ type: 'IN', ...here, lat: 12.99, embedding: emb(1) }, tok)).json.code, 'OUTSIDE_GEOFENCE');
  assert.equal((await punchCall({ type: 'IN', ...here, embedding: emb(7) }, tok)).json.code, 'FACE_MISMATCH');
  assert.equal((await punchCall({ type: 'OUT', ...here, embedding: emb(1) }, tok)).json.code, 'NOT_IN');

  // ---- face check protections ----
  // number of liveness actions per punch is a setting: 1 by default, 2 = stricter, other values refused
  assert.equal((await call('GET', '/me/punch-challenge?type=IN', undefined, tok)).json.actions.length, 1, 'default: one action');
  assert.equal((await call('PUT', '/owner/settings', { livenessActions: 3 }, ot)).status, 400);
  assert.equal((await call('PUT', '/owner/settings', { livenessActions: 2 }, ot)).status, 200);
  assert.equal((await call('GET', '/me/punch-challenge?type=IN', undefined, tok)).json.actions.length, 2, 'stricter: two actions');
  assert.equal((await call('PUT', '/owner/settings', { livenessActions: 1 }, ot)).status, 200);
  assert.equal((await punchCall({ type: 'IN', ...here, embedding: emb(1), actions: [] }, tok)).json.code, 'LIVENESS_FAILED', 'wrong challenge actions');
  assert.equal((await punchCall({ type: 'IN', ...here, frames: [[1, 2, 3], [1, 2, 3]] }, tok)).json.code, 'BAD_FACE_DATA');
  assert.equal((await punchCall({ type: 'IN', ...here, frames: [emb(1).map(x => x * 3), emb(1)] }, tok)).json.code, 'BAD_FACE_DATA', 'tampered vector');
  assert.equal((await punchCall({ type: 'IN', ...here, frames: [emb(1), emb(7)] }, tok)).json.code, 'FACE_INCONSISTENT', 'two different faces in one check');
  const ch = (await call('GET', '/me/punch-challenge?type=IN', undefined, tok)).json;
  const replay = { type: 'IN', ...here, nonce: ch.nonce, frames: [emb(7), emb(7)], actionsDone: ch.actions };
  assert.equal((await call('POST', '/punch', replay, tok)).json.code, 'FACE_MISMATCH');
  assert.equal((await call('POST', '/punch', replay, tok)).json.code, 'CHALLENGE_INVALID', 'a challenge works only once');
  assert.equal((await call('POST', '/punch', { ...replay, nonce: 'deadbeefdeadbeef' }, tok)).json.code, 'CHALLENGE_INVALID', 'unknown challenge');
  // someone else's face on my account is recognised as that person
  assert.equal((await punchCall({ type: 'IN', ...here, embedding: emb(3) }, tok)).json.code, 'FACE_OTHER_PERSON');
  const fa = await call('GET', '/owner/face-attempts?failedOnly=true', undefined, ot);
  assert.ok(fa.json.length >= 4 && fa.json.some((x: any) => x.reason.startsWith('LOOKS_LIKE_OTHER')), 'failed checks are logged');
  assert.equal((await call('GET', '/owner/face-attempts', undefined, tok)).status, 401);

  const pin1 = await punchCall({ type: 'IN', ...here, embedding: emb(1) }, tok);
  assert.equal(pin1.status, 200, JSON.stringify(pin1.json));
  assert.equal((await punchCall({ type: 'IN', ...here, embedding: emb(1) }, tok)).json.code, 'ALREADY_IN');
  // lunch break
  const P = (type: string, extra: any = {}) => punchCall({ type, ...here, embedding: emb(1), ...extra }, tok);
  assert.equal((await P('LUNCH_IN')).json.code, 'NO_LUNCH_OUT');
  assert.equal((await P('LUNCH_OUT')).json.code, 'LUNCH_WINDOW', 'outside the lunch window');
  await call('PUT', '/owner/settings', { lunchStart: '00:01', lunchEnd: '23:58' }, ot);
  assert.equal((await P('LUNCH_OUT')).status, 200);
  assert.equal((await P('LUNCH_OUT')).json.code, 'LUNCH_ALREADY');
  const li = await P('LUNCH_IN'); assert.equal(li.status, 200); assert.ok(li.json.attendance.lunchIn);
  assert.equal((await P('LUNCH_IN')).json.code, 'LUNCH_DONE');
  const out = await P('OUT');
  assert.equal(out.status, 200); assert.ok(out.json.attendance.earlyMinutes > 0, 'early exit flagged');
  assert.equal((await P('LUNCH_OUT')).json.code, 'ALREADY_OUT');

  // face reset flow
  assert.equal((await call('POST', '/me/face/reset-request', { reason: 'beard' }, tok)).status, 200);
  const reqs = await call('GET', '/owner/face-requests', undefined, ot);
  assert.equal(reqs.json.length, 1);
  await call('POST', `/owner/face-requests/${reqs.json[0].id}/approve`, {}, ot);
  assert.equal((await call('GET', '/me', undefined, tok)).json.faceStatus, 'NONE');

  // after approval of a reset, a new registration goes back to PENDING
  assert.equal((await call('POST', '/me/face/register', { embeddings: reg(1) }, tok)).json.status, 'PENDING');

  // ---- leave ----
  const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const ravi = (await call('POST', '/auth/login', { identifier: 'ravi', password: 'Pass1234' })).json.token;
  const L = (b: any, t = ravi) => call('POST', '/me/leaves', b, t);
  assert.equal((await L({ fromDate: day(5), toDate: day(4), reason: 'trip' })).status, 400, 'end before start');
  assert.equal((await L({ fromDate: day(3), toDate: day(4), reason: 'a' })).status, 400, 'reason required');
  assert.equal((await L({ fromDate: day(-30), toDate: day(-29), reason: 'old' })).status, 400, 'too far in the past');
  const lv = await L({ fromDate: day(3), toDate: day(4), reason: 'family function', type: 'CASUAL' });
  assert.equal(lv.status, 200);
  assert.equal((await L({ fromDate: day(4), toDate: day(5), reason: 'again' })).json.code, 'LEAVE_OVERLAP');
  assert.equal((await call('GET', '/owner/leaves', undefined, ot)).json.length, 1);
  assert.equal((await call('POST', `/owner/leaves/${lv.json.id}/reject`, {}, ot)).status, 400, 'reject needs a reason');
  assert.equal((await call('POST', `/owner/leaves/${lv.json.id}/approve`, { note: 'ok' }, ot)).status, 200);
  assert.equal((await call('POST', `/owner/leaves/${lv.json.id}/approve`, {}, ot)).json.code, 'RESOLVED');
  assert.equal((await call('POST', `/me/leaves/${lv.json.id}/cancel`, {}, ravi)).status, 200, 'future approved leave can be cancelled');
  assert.equal((await L({ fromDate: day(3), toDate: day(4), reason: 'family function' })).status, 200, 'dates free again after cancel');
  const asha = tok;
  assert.equal((await call('GET', '/me/leaves', undefined, ravi)).json.length, 2);
  assert.equal((await L({ fromDate: day(0), toDate: day(0), reason: 'already here' }, asha)).json.code, 'ALREADY_WORKED');
  assert.equal((await call('POST', `/me/leaves/${lv.json.id}/cancel`, {}, asha)).status, 404, "cannot touch someone else's leave");

  // leave covering a future day -> nightly job writes LEAVE instead of ABSENT
  const { markAbsentees } = await import('./punch');
  const lv2 = (await call('GET', '/owner/leaves', undefined, ot)).json[0];
  await call('POST', `/owner/leaves/${lv2.id}/approve`, {}, ot);
  await markAbsentees(day(3));
  const raviEmp = await prisma.employee.findUniqueOrThrow({ where: { externalId: 'E002' } });
  assert.equal((await prisma.attendance.findUniqueOrThrow({ where: { employeeId_date: { employeeId: raviEmp.id, date: day(3) } } })).status, 'LEAVE');
  // revoke: the not-yet-happened LEAVE row disappears
  await call('POST', `/owner/leaves/${lv2.id}/revoke`, { note: 'needed at work' }, ot);
  assert.equal(await prisma.attendance.count({ where: { employeeId: raviEmp.id, date: day(3) } }), 0, 'revoke removes the not-yet-happened LEAVE row');
  // a person on leave today cannot punch
  const meena = (await call('POST', '/auth/login', { identifier: 'meena', password: 'Pass1234' })).json.token;
  await call('POST', '/me/face/register', { embeddings: reg(2) }, meena);
  const meenaEmp = await prisma.employee.findUniqueOrThrow({ where: { externalId: 'E003' } });
  await call('POST', `/owner/face-registrations/${meenaEmp.id}/approve`, {}, ot);
  const todayStr = (await call('GET', '/me/today', undefined, meena)).json.date;
  const ml = await L({ fromDate: todayStr, toDate: todayStr, reason: 'unwell', type: 'SICK' }, meena);
  assert.equal(ml.status, 200);
  await call('POST', `/owner/leaves/${ml.json.id}/approve`, {}, ot);
  assert.equal((await call('GET', '/me/today', undefined, meena)).json.onLeave, true);
  assert.equal((await punchCall({ type: 'IN', ...here, embedding: emb(2) }, meena)).json.code, 'ON_LEAVE');
  assert.equal((await prisma.attendance.findUniqueOrThrow({ where: { employeeId_date: { employeeId: meenaEmp.id, date: todayStr } } })).status, 'LEAVE', 'approved leave for today shows as LEAVE');

  // ---- leave quota + half day ----
  const divya = (await call('POST', '/auth/login', { identifier: 'divya', password: 'Pass1234' })).json.token;
  const D = (b: any, t = divya) => call('POST', '/me/leaves', b, t);
  const bal = async () => (await call('GET', '/me/leave-balance', undefined, divya)).json;
  assert.equal((await bal()).quotaEnabled, false, 'quota is off by default');
  assert.equal((await bal()).balances[0].available, null, 'unlimited without quota');
  assert.equal((await call('PUT', '/owner/settings', { leaveQuotaEnabled: true, leaveQuotaCasual: 2, leaveQuotaSick: 1, leaveQuotaOther: 0, leaveYearStartMonth: 1 }, ot)).status, 200);
  assert.equal((await bal()).balances[0].available, 2);
  const c2 = await D({ fromDate: day(10), toDate: day(11), reason: 'wedding', type: 'CASUAL' });
  assert.equal(c2.status, 200); assert.equal(c2.json.days, 2);
  assert.equal((await bal()).balances[0].available, 0, 'pending leave is reserved');
  assert.equal((await D({ fromDate: day(15), toDate: day(15), reason: 'one more', type: 'CASUAL' })).json.code, 'QUOTA_EXCEEDED');
  assert.equal((await D({ fromDate: day(16), toDate: day(16), reason: 'other', type: 'OTHER' })).json.code, 'QUOTA_EXCEEDED', 'quota 0 = not allowed');
  assert.equal((await D({ fromDate: day(16), toDate: day(17), reason: 'half', type: 'SICK', halfDay: true, halfSession: 'FIRST' })).status, 400, 'half day must be one day');
  assert.equal((await D({ fromDate: day(16), toDate: day(16), reason: 'half', type: 'SICK', halfDay: true })).status, 400, 'half day needs a session');
  const sh = await D({ fromDate: day(16), toDate: day(16), reason: 'dentist', type: 'SICK', halfDay: true, halfSession: 'SECOND' });
  assert.equal(sh.status, 200); assert.equal(sh.json.days, 0.5);
  assert.equal((await bal()).balances[1].available, 0.5, 'half a sick day left');
  assert.equal((await D({ fromDate: day(16), toDate: day(16), reason: 'again', type: 'SICK', halfDay: true, halfSession: 'FIRST' })).json.code, 'LEAVE_OVERLAP');
  const pend = (await call('GET', '/owner/leaves', undefined, ot)).json.find((x: any) => x.id === c2.json.id);
  assert.equal(pend.balance.quota, 2); assert.equal(pend.balance.available, 2, 'owner sees what was left before this request');
  await call('POST', `/owner/leaves/${c2.json.id}/approve`, {}, ot);
  assert.equal((await bal()).balances[0].used, 2, 'approved leave counts as used');
  assert.equal((await call('POST', `/me/leaves/${c2.json.id}/cancel`, {}, divya)).status, 200);
  assert.equal((await bal()).balances[0].available, 2, 'cancel gives the days back');
  await call('PUT', '/owner/settings', { holidays: day(9) }, ot);
  assert.equal((await D({ fromDate: day(8), toDate: day(10), reason: 'holiday inside', type: 'CASUAL' })).json.days, 2, 'holiday on day(9) is not counted');
  await call('PUT', '/owner/settings', { leaveQuotaEnabled: false }, ot);
  assert.equal((await D({ fromDate: day(20), toDate: day(22), reason: 'long break', type: 'OTHER' })).status, 200, 'no quota = unlimited');

  // half-day punch: morning off -> expected from lunch end, so arriving "now" is late
  await call('PUT', '/owner/settings', { lunchStart: '00:01', lunchEnd: '00:02' }, ot);
  const raviEmp2 = await prisma.employee.findUniqueOrThrow({ where: { externalId: 'E002' } });
  await call('POST', '/me/face/register', { embeddings: reg(3) }, ravi);
  await call('POST', `/owner/face-registrations/${raviEmp2.id}/approve`, {}, ot);
  const hl = await L({ fromDate: todayStr, toDate: todayStr, reason: 'morning appointment', halfDay: true, halfSession: 'FIRST' });
  assert.equal(hl.status, 200);
  await call('POST', `/owner/leaves/${hl.json.id}/approve`, {}, ot);
  const ts = (await call('GET', '/me/today', undefined, ravi)).json;
  assert.equal(ts.onLeave, false); assert.equal(ts.halfLeave, 'FIRST');
  const hp = await punchCall({ type: 'IN', ...here, embedding: emb(3) }, ravi);
  assert.equal(hp.status, 200, JSON.stringify(hp.json)); assert.equal(hp.json.attendance.halfLeave, 'FIRST');
  assert.equal(hp.json.attendance.status, 'LATE', 'half-day (morning off) is measured from lunch end');
  assert.equal(await prisma.attendance.count({ where: { employeeId: raviEmp2.id, date: todayStr, status: 'LEAVE' } }), 0, 'half day never makes a LEAVE row');

  // slow appearance change: a confident-but-different look is remembered (7 templates), a near-identical one is not
  assert.equal(JSON.parse((await prisma.employee.findUniqueOrThrow({ where: { id: raviEmp2.id } })).faceData).length, 6);
  const newLook = mix(emb(3), emb(9), 0.6); // ~0.86 similar to the enrolled face
  assert.equal((await punchCall({ type: 'OUT', ...here, embedding: newLook }, ravi)).status, 200);
  assert.equal(JSON.parse((await prisma.employee.findUniqueOrThrow({ where: { id: raviEmp2.id } })).faceData).length, 7, 'new look stored');

  // ---- look-alikes: two employees whose faces are almost identical ----
  const sneha = (await call('POST', '/auth/login', { identifier: 'sneha', password: 'Pass1234' })).json.token;
  const arjun = (await call('POST', '/auth/login', { identifier: 'arjun', password: 'Pass1234' })).json.token;
  await call('POST', '/me/face/register', { embeddings: reg(11) }, sneha);
  const snehaRow = await prisma.employee.findUniqueOrThrow({ where: { externalId: 'E007' } });
  await call('POST', `/owner/face-registrations/${snehaRow.id}/approve`, {}, ot);
  const twin = mix(emb(11), emb(13), 0.2);
  assert.equal((await call('POST', '/me/face/register', { embeddings: reg(twin) }, arjun)).status, 200);
  const regs2 = await call('GET', '/owner/face-registrations', undefined, ot);
  const arjunReg = regs2.json.find((x: any) => x.externalId === 'E008');
  assert.equal(arjunReg.similarTo, 'Sneha Reddy', 'owner is warned about a look-alike'); assert.ok(arjunReg.similarScore > 0.9);
  await call('POST', `/owner/face-registrations/${arjunReg.id}/approve`, {}, ot);
  assert.equal((await punchCall({ type: 'IN', ...here, embedding: emb(11) }, sneha)).json.code, 'FACE_AMBIGUOUS', 'too close to call -> refuse');
  assert.equal((await call('PUT', '/owner/settings', { faceThreshold: 0.2 }, ot)).status, 400, 'threshold sanity');
  // settings validation
  assert.equal((await call('PUT', '/owner/settings', { lunchStart: '15:00', lunchEnd: '14:00' }, ot)).status, 400);
  assert.equal((await call('PUT', '/owner/settings', { holidays: 'tomorrow' }, ot)).status, 400);
  assert.equal((await call('PUT', '/owner/settings', { holidays: day(9) }, ot)).status, 200);
  assert.equal(await markAbsentees(day(9)), 0, 'holiday: nobody marked absent');

  // absent marking for today: everyone without a record (asha + ravi punched, meena on leave) -> 9
  assert.equal(await markAbsentees(), 9);

  // ---- nightly absent job follows the ORGANISATION timezone (test org tz = Asia/Kolkata) ----
  {
    const { nightlyAbsentCheck } = await import('./punch');
    const emp2 = await prisma.employee.create({ data: { externalId: 'NIGHT1', name: 'Night Test' } });
    const lateNight = new Date('2031-03-04T18:26:00Z'); // 23:56 on 4 Mar 2031 in Kolkata, but 18:26 UTC
    assert.equal(await nightlyAbsentCheck(new Date('2031-03-04T12:00:00Z')), 0, '17:30 in Kolkata: too early, nothing happens');
    assert.ok((await nightlyAbsentCheck(lateNight)) >= 1, '23:56 in Kolkata: marks the day');
    const row = await prisma.attendance.findUnique({ where: { employeeId_date: { employeeId: emp2.id, date: '2031-03-04' } } });
    assert.equal(row?.status, 'ABSENT', 'absent is written for the local date, not the UTC date');
    assert.equal(await nightlyAbsentCheck(lateNight), 0, 'running again changes nothing');
    await prisma.employee.update({ where: { id: emp2.id }, data: { active: false } });
  }

  // ---- main ERP login + token validation (stand-in that follows the ERP's published API) ----
  {
    const http = await import('node:http');
    const { forgetValidations } = await import('./erpSession');
    const people: Record<string, any> = {
      'emp-9': { id: '1042', user_type: 'staff', name: 'Zed Staff', active: true, employee_code: 'EMP-9', email: null, phone: '900' },
      boss: { id: '1', user_type: 'admin', name: 'Erp Admin', active: true, employee_code: null, email: 'a@x.com', phone: null },
      mgr: { id: '7', user_type: 'manager', name: 'Erp Manager', active: true, employee_code: 'M7', email: null, phone: null },
      gone: { id: '8', user_type: 'staff', name: 'Gone', active: false, employee_code: null, email: null, phone: null },
    };
    const tokens = new Map<string, any>();
    let mode = 'ok', validateCalls = 0, n = 0;
    const erp = http.createServer((rq, rs) => {
      let body = ''; rq.on('data', d => (body += d));
      rq.on('end', () => {
        const send = (status: number, json: any, headers: any = {}) => { rs.writeHead(status, { 'content-type': 'application/json', ...headers }); rs.end(JSON.stringify(json)); };
        if (rq.headers['x-api-key'] !== 'test-key') return send(401, { error: 'invalid_api_key' });
        if (mode === 'down') return send(503, { error: 'service_unavailable' });
        if (mode === 'ip') return send(403, { error: 'ip_not_allowed' });
        if (rq.method === 'POST' && rq.url === '/api/external/v1/auth/login') {
          const { username, password } = JSON.parse(body);
          if (username === 'locked') return send(429, { success: false, retryAfter: 900 }, { 'retry-after': '900' });
          const u = people[username];
          if (!u || password !== 'erp-pass') return send(401, { error: 'invalid_credentials' });
          if (!u.active) return send(200, { user: u });
          const token = `erp-token-${++n}`; tokens.set(token, u);
          return send(200, { user: u, token, expires_in: 3600 });
        }
        if (rq.method === 'GET' && rq.url === '/api/external/v1/auth/validate') {
          validateCalls++;
          const u = tokens.get(String(rq.headers.authorization).replace('Bearer ', ''));
          return u ? send(200, { valid: true, user: { id: u.id, user_type: u.user_type, active: true } }) : send(401, { valid: false });
        }
        send(404, {});
      });
    }).listen(0);
    const login = (identifier: string, password = 'erp-pass') => call('POST', '/auth/login', { identifier, password });
    const localAsha = (await login('asha', 'Pass1234')).json.token; // local session from before the ERP is switched on
    process.env.ERP_BASE_URL = `http://localhost:${(erp.address() as any).port}/`;
    process.env.ERP_API_KEY = 'test-key';

    const zed = await login('EMP-9');
    assert.equal(zed.status, 200, JSON.stringify(zed.json));
    assert.equal(zed.json.role, 'employee'); assert.equal(zed.json.userType, 'staff'); assert.equal(zed.json.expiresIn, 3600);
    assert.equal(zed.json.user.employeeCode, 'EMP-9'); assert.equal(zed.json.user.phone, '900'); assert.equal(zed.json.user.email, '', 'null from the ERP stays empty');
    assert.ok(!Buffer.from(zed.json.token.split('.')[1], 'base64').toString().includes('erp-token'), 'the ERP token never reaches the phone');
    assert.ok(!(await prisma.erpSession.findFirstOrThrow()).token.includes('erp-token'), 'stored encrypted');
    const zt = zed.json.token;
    assert.equal((await call('GET', '/me', undefined, zt)).json.employeeCode, 'EMP-9');
    assert.equal(validateCalls, 0, 'a fresh login is trusted for 60 seconds');
    forgetValidations();
    const both = await Promise.all([call('GET', '/me', undefined, zt), call('GET', '/me/today', undefined, zt)]);
    assert.deepEqual(both.map(x => x.status), [200, 200]); assert.equal(validateCalls, 1, 'parallel requests share one check');

    assert.equal((await login('boss')).json.role, 'owner');
    const bossT = (await login('boss')).json.token;
    assert.equal((await call('GET', '/owner/dashboard', undefined, bossT)).status, 200);
    assert.equal((await call('GET', '/me', undefined, bossT)).status, 401);
    assert.equal((await call('GET', '/owner/dashboard', undefined, zt)).status, 401, 'staff cannot use the owner API');
    assert.equal((await login('mgr')).json.role, 'employee', 'manager is an employee');
    assert.equal((await login('gone')).json.code, 'INACTIVE');
    assert.equal((await login('emp-9', 'nope')).json.code, 'BAD_CREDENTIALS');
    assert.equal((await login('locked')).status, 429);

    // local accounts: employees are no longer checked here, the backup owner still is
    assert.equal((await login('asha', 'Pass1234')).json.code, 'BAD_CREDENTIALS', 'the ERP decides, not the local account');
    assert.equal((await call('GET', '/me', undefined, localAsha)).status, 401, 'old local sessions stop working');
    assert.equal((await login('owner', 'owner123')).status, 200);
    assert.equal((await call('GET', '/owner/dashboard', undefined, ot)).status, 200);
    assert.equal((await call('POST', '/owner/employees', { name: 'No', username: 'nope', password: 'Pass1234' }, bossT)).json.code, 'ERP_MANAGED');

    // ERP trouble is never reported as a wrong password and never signs people out
    forgetValidations();
    for (const m of ['down', 'ip']) { mode = m; assert.equal((await call('GET', '/me', undefined, zt)).status, 503); assert.equal((await login('emp-9')).status, 503); }
    mode = 'ok';
    process.env.ERP_API_KEY = 'wrong';
    assert.equal((await call('GET', '/me', undefined, zt)).json.code, 'ERP_CONFIG');
    process.env.ERP_API_KEY = 'test-key';
    assert.equal((await call('GET', '/me', undefined, zt)).status, 200, 'session survived the outage');

    // deactivated / password changed in the ERP: stopped at the next check
    tokens.clear(); forgetValidations();
    assert.equal((await call('GET', '/me', undefined, zt)).status, 401);
    assert.equal((await call('GET', '/me', undefined, zt)).status, 401, 'session is gone');

    erp.close(); delete process.env.ERP_BASE_URL; delete process.env.ERP_API_KEY;
    // keep the assertions about the local owner session shape
    assert.equal(o.json.userType, 'owner'); assert.equal(o.json.user.username, 'owner'); assert.equal(o.json.user.passwordHash, undefined);
  }

  const csv = await call('GET', `/owner/report/export.csv?month=${new Date().toISOString().slice(0, 7)}`, undefined, ot);
  assert.equal(csv.status, 200);
  // ---- daily attendance copied into the ERP's MySQL table (stand-in table that mimics the statements used) ----
  {
    const sync = await import('./erpAttendance');
    process.env.ERP_DB_TABLE = 'attendance_report';
    const table: any[] = []; let nextId = 1, writes = 0, down = false;
    const fake = {
      async execute(sql: string, p: any[]): Promise<[any]> {
        if (down) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        assert.ok(sql.includes('`attendance_report`'), 'only the configured table is used');
        if (sql.startsWith('SELECT')) return [table.filter(r => r.source === p[0] && r.source_record_id === p[1]).map(r => ({ id: r.id, version: r.version }))];
        writes++;
        if (sql.startsWith('INSERT')) { const [employee_ref, report_date, status, first_in_time, last_out_time, worked_minutes, late_minutes, early_exit_minutes, leave_type, leave_reason, leave_duration, source_record_id, version] = p; table.push({ id: nextId++, employee_ref, report_date, status, first_in_time, last_out_time, worked_minutes, late_minutes, early_exit_minutes, leave_type, leave_reason, leave_duration, source: 'FACE_APP', source_record_id, version }); }
        else { const row = table.find(r => r.id === p[p.length - 1])!; Object.assign(row, { employee_ref: p[0], report_date: p[1], status: p[2], first_in_time: p[3], last_out_time: p[4], worked_minutes: p[5], late_minutes: p[6], early_exit_minutes: p[7], leave_type: p[8], leave_reason: p[9], leave_duration: p[10], version: p[11] }); }
        return [{ affectedRows: 1 }];
      },
    };
    const mk = (ref: string, name: string) => prisma.employee.create({ data: { externalId: ref, name } });
    const e1 = await mk('2001', 'Sync One'), e2 = await mk('2002', 'Sync Two'), e3 = await mk('2003', 'Sync Three'), bad = await mk('EMP-X', 'Not Numeric');
    const D1 = '2032-05-03', D2 = '2032-05-04', D3 = '2032-05-05';       // D1, D2 closed; D3 is "today"
    const at = (employeeId: string, date: string, data: any = {}) => prisma.attendance.create({ data: { employeeId, date, ...data } });
    const worked = await at(e1.id, D1, { status: 'LATE', punchIn: new Date('2032-05-03T04:10:00Z'), punchOut: new Date('2032-05-03T12:30:00Z'), lateMinutes: 20, earlyMinutes: 15, workedMinutes: 440 });
    await at(e1.id, D2, { status: 'ABSENT', note: 'Auto: no punch in' });
    const halfDay = await at(e2.id, D1, { status: 'PRESENT', punchIn: new Date('2032-05-03T08:00:00Z'), halfLeave: 'FIRST', workedMinutes: 240 });
    const fullLeave = await at(e3.id, D1, { status: 'LEAVE', note: 'Approved leave' });
    await at(e3.id, D3, { status: 'PRESENT', punchIn: new Date('2032-05-05T03:30:00Z') });
    await at(bad.id, D1, { status: 'PRESENT', punchIn: new Date('2032-05-03T03:30:00Z') });
    await prisma.leaveRequest.create({ data: { employeeId: e2.id, fromDate: D1, toDate: D1, type: 'SICK', halfDay: true, halfSession: 'FIRST', days: 0.5, reason: 'Doctor, morning', status: 'APPROVED' } });
    await prisma.leaveRequest.create({ data: { employeeId: e3.id, fromDate: D1, toDate: D1, type: 'CASUAL', days: 1, reason: 'Family function', status: 'APPROVED' } });
    await prisma.leaveRequest.create({ data: { employeeId: e1.id, fromDate: D1, toDate: D1, type: 'OTHER', days: 1, reason: 'still pending, never sent', status: 'PENDING' } });

    const now = new Date('2032-05-05T10:00:00Z'); // 15:30 on 5 May in Kolkata: past the 03:00 cut-off, so D1 and D2 are closed
    assert.equal(sync.closedThrough(now, 'Asia/Kolkata'), D2);
    assert.equal(sync.closedThrough(new Date('2032-05-04T21:00:00Z'), 'Asia/Kolkata'), D1, 'at 02:30 the cut-off has not passed: yesterday is still open');
    const mine = (r: any) => table.filter(x => [e1.id, e2.id, e3.id, bad.id].includes(Object.keys({})[0] as any) || true).length; void mine;

    const r1 = await sync.syncClosedDays({ now, ex: fake });
    assert.equal(r1.error, undefined, JSON.stringify(r1));
    const row = (id: string) => table.find(x => x.source_record_id === id);
    assert.equal(row(worked.id).status, 'LATE'); assert.equal(row(worked.id).employee_ref, '2001');
    assert.equal(row(worked.id).first_in_time, '2032-05-03 04:10:00', 'UTC by default'); assert.equal(row(worked.id).last_out_time, '2032-05-03 12:30:00');
    assert.deepEqual([row(worked.id).worked_minutes, row(worked.id).late_minutes, row(worked.id).early_exit_minutes], [440, 20, 15]);
    assert.equal(row(worked.id).leave_type, null, 'a pending leave is never sent');
    assert.deepEqual([row(halfDay.id).leave_type, row(halfDay.id).leave_duration, row(halfDay.id).leave_reason, row(halfDay.id).status], ['SICK', 'FIRST_HALF', 'Doctor, morning', 'PRESENT']);
    assert.deepEqual([row(fullLeave.id).status, row(fullLeave.id).leave_type, row(fullLeave.id).leave_duration, row(fullLeave.id).first_in_time], ['LEAVE', 'CASUAL', 'FULL_DAY', null]);
    assert.equal(table.filter(x => x.report_date === D3).length, 0, 'the open day is not sent');
    assert.equal(table.filter(x => x.employee_ref === 'EMP-X').length, 0);
    const badRow = await prisma.attendance.findFirstOrThrow({ where: { employeeId: bad.id } });
    assert.match(badRow.erpSyncError ?? '', /not a number/); assert.equal(badRow.erpSyncAttempts, 1);
    assert.ok(r1.failed >= 1 && r1.sent >= 4);

    // nothing changed: nothing is written, versions stay
    const before = writes;
    await sync.syncClosedDays({ now, ex: fake });
    assert.equal(writes, before - 0 + 0, 'an unchanged row is never re-sent'); assert.equal(row(worked.id).version, 1);

    // an administrator corrects the day: the ERP row is updated with version 2, not duplicated
    await prisma.attendance.update({ where: { id: worked.id }, data: { punchOut: new Date('2032-05-03T13:30:00Z'), workedMinutes: 500, earlyMinutes: 0, manual: true } });
    const rows0 = table.length;
    await sync.syncClosedDays({ now, ex: fake });
    assert.equal(table.length, rows0, 'no duplicate row'); assert.equal(row(worked.id).version, 2); assert.equal(row(worked.id).worked_minutes, 500); assert.equal(row(worked.id).last_out_time, '2032-05-03 13:30:00');

    // the ERP database is down: the run stops, rows are not blamed, and it recovers on its own
    await prisma.attendance.update({ where: { id: halfDay.id }, data: { workedMinutes: 250 } });
    down = true;
    const rDown = await sync.syncClosedDays({ now, ex: fake });
    assert.match(rDown.error ?? '', /not usable/);
    assert.equal((await prisma.attendance.findUniqueOrThrow({ where: { id: halfDay.id } })).erpSyncAttempts ?? 0, 0, 'an outage does not count as a failed attempt');
    down = false;
    await sync.syncClosedDays({ now, ex: fake });
    assert.equal(row(halfDay.id).worked_minutes, 250);

    // time zone of the DATETIME columns is configurable
    assert.equal(sync.mysqlDateTime(new Date('2032-05-03T04:10:00Z'), 'Asia/Kolkata'), '2032-05-03 09:40:00');
    // the table name is checked, never concatenated blindly
    process.env.ERP_DB_TABLE = 'x`; DROP TABLE y; --';
    assert.match((await sync.syncClosedDays({ now, ex: fake })).error ?? '', /ERP_DB_TABLE/);
    delete process.env.ERP_DB_TABLE;
    // owner endpoints
    assert.equal((await call('GET', '/owner/erp-sync', undefined, ot)).json.enabled, false, 'off when ERP_DB_HOST is not set');
    assert.equal((await call('POST', '/owner/erp-sync/run', {}, ot)).json.code, 'ERP_DB_OFF');
    assert.ok(((await call('GET', '/owner/erp-sync', undefined, ot)).json.failedRows as any[]).some(x => x.employee.externalId === 'EMP-X'));
    for (const id of [e1.id, e2.id, e3.id, bad.id]) await prisma.employee.update({ where: { id }, data: { active: false } });
  }

  // ---- app download page + in-app update (GitHub is faked) ----
  {
    assert.equal((await call('GET', '/app/update')).json.version, null, 'updates off without GITHUB_REPO');
    process.env.GITHUB_REPO = 'acme/app';
    const realFetch = globalThis.fetch;
    const rel = (tag: string, id: number, extra: any = {}) => ({ tag_name: tag, published_at: '2032-01-0' + id + 'T00:00:00Z', body: '## What\'s new\n* <b>fix</b>\n**Full Changelog**: x', assets: [{ id, name: `attendance-${tag}.apk`, size: 4 }], ...extra });
    globalThis.fetch = (async (u: any, init?: any) => {
      const url = String(u);
      if (!url.startsWith('https://api.github.com/')) return realFetch(u, init);
      if (url.includes('/releases?')) return new Response(JSON.stringify([rel('v1.0.1', 1), rel('v1.0.3', 3), rel('v1.0.2', 2, { draft: true }), rel('v1.0.0', 4, { assets: [] }), rel('v0.9.0', 5)]), { status: 200 });
      if (url.endsWith('/releases/assets/3')) return new Response(null, { status: 302, headers: { location: 'https://files.example/apk3' } });
      if (url.endsWith('/releases/assets/1')) return new Response(null, { status: 302, headers: { location: 'https://files.example/apk1' } });
      return new Response('{}', { status: 404 });
    }) as any;
    try {
      assert.deepEqual((await call('GET', '/app/update')).json.version, '1.0.3', 'newest release is offered');
      const page = await (await fetch(base.replace('/api', '') + '/download')).text();
      assert.ok(page.includes('Version 1.0.3') && page.includes('Version 1.0.1') && !page.includes('Version 0.9.0') && !page.includes('Version 1.0.2') && !page.includes('Version 1.0.0'), 'two newest APK releases, no drafts / no-APK');
      assert.ok(page.indexOf('1.0.3') < page.indexOf('Version 1.0.1'), 'newest first');
      assert.ok(!page.includes('<b>fix</b>') && page.includes('&lt;b&gt;fix&lt;/b&gt;') && !page.includes('Full Changelog'), 'notes are escaped and tidied');
      const a = await realFetch(base + '/app/update/apk?v=1.0.1', { redirect: 'manual' });
      assert.equal(a.status, 302); assert.equal(a.headers.get('location'), 'https://files.example/apk1');
      assert.equal((await realFetch(base + '/app/update/apk', { redirect: 'manual' })).headers.get('location'), 'https://files.example/apk3', 'default is the newest');
      assert.equal((await call('GET', '/app/update/apk?v=0.9.0')).json.code, 'NO_UPDATE', 'only the listed versions can be downloaded');
      assert.equal((await call('GET', '/app/update/apk?v=../../x')).status, 404);
    } finally { globalThis.fetch = realFetch; delete process.env.GITHUB_REPO; }
  }

  // ---- production start: never crashes, never leaves owner/owner123 open ----
  const { ensureOwner: boot2 } = await import('./bootstrap');
  const oldEnv = process.env.NODE_ENV, oldPw = process.env.OWNER_PASSWORD;
  process.env.NODE_ENV = 'production'; delete process.env.OWNER_PASSWORD;
  await boot2(); // no OWNER_PASSWORD: must still start
  assert.equal((await call('POST', '/auth/login', { identifier: 'owner', password: 'owner123' })).json.code, 'OWNER_LOCKED', 'default owner password is refused in production');
  process.env.OWNER_PASSWORD = 'a-much-stronger-pw-1';
  await boot2(); // strong password given: stored password is updated and login re-enabled
  assert.equal((await call('POST', '/auth/login', { identifier: 'owner', password: 'a-much-stronger-pw-1' })).status, 200, 'owner can log in with OWNER_PASSWORD');
  assert.equal((await call('POST', '/auth/login', { identifier: 'owner', password: 'owner123' })).status, 401, 'old default no longer works');
  process.env.NODE_ENV = oldEnv; if (oldPw === undefined) delete process.env.OWNER_PASSWORD; else process.env.OWNER_PASSWORD = oldPw;
  console.log('ALL SMOKE TESTS PASSED'); srv.close(); await prisma.$disconnect(); await mongo.stop();
})().catch(e => { console.error(e); process.exit(1); });
