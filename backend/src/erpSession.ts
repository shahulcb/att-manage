import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { prisma } from './db';
import { erpValidate } from './erp';
import { HttpError } from './util';

// The ERP token stays on this server (encrypted at rest). The phone only holds our own token, which names the session.
const key = () => createHash('sha256').update(`erp-token:${process.env.JWT_SECRET || 'dev-secret'}`).digest();

function seal(plain: string) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map(b => b.toString('base64')).join('.');
}
function open(sealed: string) {
  const [iv, tag, data] = sealed.split('.').map(s => Buffer.from(s, 'base64'));
  const d = createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

const VALID_FOR_MS = 60_000; // the ERP allows a "valid" answer to be remembered for up to 60 seconds
const validatedAt = new Map<string, number>();
const inflight = new Map<string, Promise<void>>(); // parallel requests share one validation call

export async function createErpSession(s: { externalId: string; isOwner: boolean; token: string; expiresIn: number }) {
  const row = await prisma.erpSession.create({
    data: { externalId: s.externalId, isOwner: s.isOwner, token: seal(s.token), expiresAt: new Date(Date.now() + s.expiresIn * 1000) },
  });
  validatedAt.set(row.id, Date.now()); // the ERP has just issued it
  return row.id;
}

const ended = () => new HttpError(401, 'UNAUTHORIZED', 'Your session has ended. Please log in again.');

async function end(id: string) {
  validatedAt.delete(id);
  await prisma.erpSession.deleteMany({ where: { id } });
}

/** Run on every request: the session must exist, be unexpired, and have been confirmed by the ERP in the last 60 s. */
export async function checkErpSession(id: string, role: 'owner' | 'employee') {
  const row = await prisma.erpSession.findUnique({ where: { id } });
  if (!row || row.isOwner !== (role === 'owner')) throw ended();
  if (row.expiresAt.getTime() <= Date.now()) { await end(id); throw ended(); }
  if (Date.now() - (validatedAt.get(id) ?? 0) < VALID_FOR_MS) return;

  let running = inflight.get(id);
  if (!running) {
    running = (async () => {
      // if the ERP cannot be reached this throws: the action is refused, the session is kept
      const result = await erpValidate(open(row.token));
      const wasOwner = result && ['admin', 'owner'].includes(result.userType);
      if (!result || result.id !== row.externalId || !!wasOwner !== row.isOwner) { await end(id); throw ended(); } // includes a changed role
      validatedAt.set(id, Date.now());
    })().finally(() => inflight.delete(id));
    inflight.set(id, running);
  }
  await running;
}

export const removeExpiredErpSessions = () => prisma.erpSession.deleteMany({ where: { expiresAt: { lt: new Date() } } });
/** test helper: force the next request to ask the ERP again */
export const forgetValidations = () => validatedAt.clear();
