import jwt from 'jsonwebtoken';
import { Request, Response, NextFunction } from 'express';
import { HttpError } from './util';
import { erpEnabled } from './erp';
import { checkErpSession } from './erpSession';

// Production must never fall back to a known signing key: anyone could forge an owner token with it.
if (process.env.NODE_ENV === 'production' && (process.env.JWT_SECRET ?? '').length < 32)
  throw new Error('JWT_SECRET must be set to a random string of at least 32 characters in production');
const SECRET = process.env.JWT_SECRET || 'dev-secret';
// sid = ERP session (set for people who signed in through the ERP)
export type Claims = { role: 'owner' | 'employee'; id: string; sid?: string };

export const sign = (c: Claims, expiresInSeconds = 7 * 86400) => jwt.sign(c, SECRET, { expiresIn: expiresInSeconds });

export function requireRole(role: 'owner' | 'employee') {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const denied = () => new HttpError(401, 'UNAUTHORIZED', 'Please log in again');
    let c: Claims;
    try {
      c = jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), SECRET) as Claims;
      if (c.role !== role) throw new Error();
    } catch { return next(denied()); }
    try {
      if (c.sid) {
        if (!erpEnabled()) throw denied();
        await checkErpSession(c.sid, c.role); // asks the ERP (cached for 60 s)
      } else if (erpEnabled() && (c.role !== 'owner' || c.id.startsWith('erp:'))) {
        throw denied(); // with the ERP on, only the local backup owner may work without an ERP session
      }
      (req as any).user = c;
      next();
    } catch (e) { next(e); }
  };
}
export const uid = (req: Request) => ((req as any).user as Claims).id;
