import { HttpError } from './util';

/**
 * Client for the main ERP's login and token-validation APIs (v1). Server to server only.
 * Configuration comes from the environment, never from the database or the app:
 *   ERP_BASE_URL  e.g. https://erp.example.com      (empty = ERP login off, local accounts are used)
 *   ERP_API_KEY   sent as X-API-Key on every request
 * Never log request bodies, tokens or the API key.
 */
export const erpEnabled = () => !!process.env.ERP_BASE_URL?.trim();

const LOGIN_PATH = '/api/external/v1/auth/login';
const VALIDATE_PATH = '/api/external/v1/auth/validate';

export type ErpUser = {
  externalId: string; name: string; email: string; phone: string; employeeCode: string;
  userType: string; active: boolean; isOwner: boolean;
};

/** admin and owner become the Owner here; manager and staff are employees. */
const OWNER_TYPES = ['admin', 'owner'];

const unavailable = () => new HttpError(503, 'ERP_UNAVAILABLE', 'The company system is not reachable. Please try again shortly.');

function setupError(detail: string) {
  console.error('ERP configuration problem:', detail);
  return new HttpError(503, 'ERP_CONFIG', 'Sign-in with the company system is not set up correctly. Contact the administrator.');
}

async function request(path: string, init: { method: string; headers?: Record<string, string>; body?: string; timeoutMs: number }) {
  const base = (process.env.ERP_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const apiKey = (process.env.ERP_API_KEY ?? '').trim();
  if (!apiKey) throw setupError('ERP_API_KEY is not set');
  if (process.env.NODE_ENV === 'production' && !base.startsWith('https://')) throw setupError('ERP_BASE_URL must start with https://');

  let res: Response;
  try {
    res = await fetch(base + path, {
      method: init.method, body: init.body, redirect: 'error', signal: AbortSignal.timeout(init.timeoutMs),
      headers: { accept: 'application/json', 'x-api-key': apiKey, ...init.headers },
    });
  } catch { throw unavailable(); }

  let body: any = null;
  try { body = await res.json(); } catch { /* handled by the caller */ }

  // problems that are ours (or the allow-list's), not the user's: never report them as a wrong password
  if (body?.error === 'invalid_api_key') throw setupError('the ERP rejected the API key');
  if (res.status === 403) throw setupError(body?.error === 'ip_not_allowed' ? "this server's IP address is not on the ERP allow-list" : 'the ERP refused the request (403)');
  if (res.status === 429) {
    const wait = Number(res.headers.get('retry-after') || body?.retryAfter || 900);
    throw new HttpError(429, 'TOO_MANY_ATTEMPTS', `Too many attempts. Try again in ${Math.max(1, Math.ceil(wait / 60))} minute(s).`);
  }
  if (res.status >= 500) throw unavailable();
  return { status: res.status, body };
}

const text = (v: unknown) => (v == null || typeof v === 'object' ? '' : String(v).trim());

function toUser(u: any): ErpUser {
  const externalId = text(u?.id);
  if (!externalId || typeof u.active !== 'boolean') throw new HttpError(502, 'ERP_BAD_RESPONSE', 'The company system sent an unexpected response');
  const userType = text(u.user_type).toLowerCase();
  return {
    externalId, userType, active: u.active, isOwner: OWNER_TYPES.includes(userType),
    name: text(u.name) || externalId, email: text(u.email), phone: text(u.phone), employeeCode: text(u.employee_code),
  };
}

/** Checks the password with the ERP. A deactivated user comes back with active=false and no token. */
export async function erpLogin(username: string, password: string): Promise<ErpUser & { token: string; expiresIn: number }> {
  const { status, body } = await request(LOGIN_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }), timeoutMs: 15000,
  });
  if (status === 401) throw new HttpError(401, 'BAD_CREDENTIALS', 'Wrong username or password');
  if (status !== 200) throw new HttpError(502, 'ERP_BAD_RESPONSE', `The company system sent an unexpected response (${status})`);
  const user = toUser(body?.user);
  const token = text(body?.token), expiresIn = Number(body?.expires_in);
  if (user.active && (!token || !(expiresIn > 0))) throw new HttpError(502, 'ERP_BAD_RESPONSE', 'The company system did not return a session token');
  return { ...user, token, expiresIn };
}

/** null = the token is no longer valid (expired, revoked, password changed or user deactivated). Throws when it cannot be checked. */
export async function erpValidate(token: string): Promise<{ id: string; userType: string } | null> {
  const { status, body } = await request(VALIDATE_PATH, { method: 'GET', headers: { authorization: `Bearer ${token}` }, timeoutMs: 5000 });
  if (status === 401 || body?.valid === false) return null;
  if (status !== 200 || body?.valid !== true) throw unavailable();
  if (body.user?.active === false) return null;
  return { id: text(body.user?.id), userType: text(body.user?.user_type).toLowerCase() };
}

// simple in-memory brute-force guard: 8 failures / 15 min per ip+username (the ERP also locks a username after 5)
const fails = new Map<string, { n: number; t: number }>();
export function checkLoginAllowed(key: string) {
  const f = fails.get(key);
  if (f && Date.now() - f.t < 15 * 60_000 && f.n >= 8) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed attempts. Try again in 15 minutes.');
}
export function recordLoginFail(key: string) {
  const f = fails.get(key);
  fails.set(key, !f || Date.now() - f.t >= 15 * 60_000 ? { n: 1, t: Date.now() } : { n: f.n + 1, t: f.t });
}
export const clearLoginFails = (key: string) => fails.delete(key);
