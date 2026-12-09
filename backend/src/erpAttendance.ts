import { createHash } from 'node:crypto';
import { prisma, getSettings, audit } from './db';
import { localParts } from './util';

/**
 * Sends one finished attendance row per employee per day to the main ERP's MySQL table.
 *
 * Configuration (environment only, never in the app or in git):
 *   ERP_DB_HOST, ERP_DB_PORT (3306), ERP_DB_NAME, ERP_DB_USER, ERP_DB_PASSWORD, ERP_DB_TABLE
 *   ERP_DB_SSL=true            use TLS to the database
 *   ERP_DATETIME_TZ=UTC        time zone for first_in_time / last_out_time (UTC or an IANA name, e.g. Asia/Kolkata)
 *   ERP_SYNC_CUTOFF_HOUR=0     a day is sent after this local hour of the next morning (0 = right after midnight; raise it to leave time to fix missing punch-outs)
 *   ERP_SYNC_DAYS=31           how many closed days back are checked for changes
 *
 * Only CLOSED days are sent. A changed row is sent again with a higher version and updates the ERP row; an unchanged row is never re-sent.
 */
export const erpDbEnabled = () => !!process.env.ERP_DB_HOST?.trim();

export type Executor = { execute(sql: string, params: any[]): Promise<[any, any?]> };

const MAX_ATTEMPTS = 10;

export type LedgerRow = {
  employee_ref: string; report_date: string; status: string; first_in_time: string | null; last_out_time: string | null;
  worked_minutes: number; late_minutes: number; early_exit_minutes: number;
  leave_type: string | null; leave_reason: string | null; leave_duration: string | null;
};

/** The ERP column is BIGINT UNSIGNED. */
export const isErpEmployeeId = (id: string) => /^\d{1,20}$/.test(id) && BigInt(id) <= 18446744073709551615n;

function tableName() {
  const t = (process.env.ERP_DB_TABLE ?? '').trim();
  if (!/^[A-Za-z0-9_]{1,64}$/.test(t)) throw new Error('ERP_DB_TABLE is missing or not a plain table name');
  return '`' + t + '`';
}

/** "YYYY-MM-DD HH:MM:SS" for a MySQL DATETIME (no time zone stored), written in ERP_DATETIME_TZ. */
export function mysqlDateTime(d: Date | null | undefined, tz = process.env.ERP_DATETIME_TZ || 'UTC'): string | null {
  if (!d) return null;
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(d)) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

type Att = { date: string; status: string; punchIn: Date | null; punchOut: Date | null; workedMinutes: number; lateMinutes: number; earlyMinutes: number };
type Leave = { type: string; reason: string; halfDay: boolean; halfSession: string };

export function buildLedgerRow(employeeRef: string, a: Att, leave: Leave | null): LedgerRow {
  return {
    employee_ref: employeeRef, report_date: a.date, status: a.status,
    first_in_time: mysqlDateTime(a.punchIn), last_out_time: mysqlDateTime(a.punchOut),
    worked_minutes: a.workedMinutes, late_minutes: a.lateMinutes, early_exit_minutes: a.earlyMinutes,
    leave_type: leave?.type ?? null, leave_reason: leave?.reason ?? null,
    leave_duration: !leave ? null : leave.halfDay ? (leave.halfSession === 'FIRST' ? 'FIRST_HALF' : 'SECOND_HALF') : 'FULL_DAY',
  };
}

const fingerprint = (r: LedgerRow) => createHash('sha256').update(JSON.stringify(r)).digest('hex');

const shiftDate = (d: string, days: number) => new Date(new Date(d + 'T00:00:00Z').getTime() + days * 86400000).toISOString().slice(0, 10);

/** Latest day that is closed: yesterday once the cut-off hour has passed, otherwise the day before. */
export function closedThrough(now: Date, tz: string) {
  const lp = localParts(now, tz);
  const cutoff = Number(process.env.ERP_SYNC_CUTOFF_HOUR ?? 0);
  return lp.minutes >= cutoff * 60 ? shiftDate(lp.date, -1) : shiftDate(lp.date, -2);
}

let pool: any = null;
async function realExecutor(): Promise<Executor> {
  if (!pool) {
    const mysql = await import('mysql2/promise');
    pool = mysql.createPool({
      host: process.env.ERP_DB_HOST, port: Number(process.env.ERP_DB_PORT || 3306), database: process.env.ERP_DB_NAME,
      user: process.env.ERP_DB_USER, password: process.env.ERP_DB_PASSWORD, connectionLimit: 2, connectTimeout: 10000,
      timezone: 'Z', dateStrings: true, ssl: process.env.ERP_DB_SSL === 'true' ? { rejectUnauthorized: true } : undefined,
    });
  }
  return pool;
}

/** The database could not be reached or refused us: stop the whole run (rows are not blamed). */
const isDown = (e: any) => ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', 'EHOSTUNREACH', 'EPIPE', 'PROTOCOL_CONNECTION_LOST', 'ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_BAD_DB_ERROR', 'ER_NO_SUCH_TABLE', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_HOST_NOT_PRIVILEGED', 'ER_CON_COUNT_ERROR'].includes(e?.code) || /ssl|tls|certificate/i.test(String(e?.message));

/** Inserts the row, or updates it when its version is higher. Safe to repeat. */
export async function writeLedgerRow(ex: Executor, sourceRecordId: string, r: LedgerRow, version: number) {
  const t = tableName();
  const [found] = await ex.execute(`SELECT id, version FROM ${t} WHERE source = ? AND source_record_id = ? LIMIT 1`, ['FACE_APP', sourceRecordId]);
  const values = [r.employee_ref, r.report_date, r.status, r.first_in_time, r.last_out_time, r.worked_minutes, r.late_minutes, r.early_exit_minutes, r.leave_type, r.leave_reason, r.leave_duration];
  if (!Array.isArray(found) || found.length === 0) {
    await ex.execute(
      `INSERT INTO ${t} (employee_ref, report_date, status, first_in_time, last_out_time, worked_minutes, late_minutes, early_exit_minutes, leave_type, leave_reason, leave_duration, source, source_record_id, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'FACE_APP', ?, ?)`,
      [...values, sourceRecordId, version]);
  } else if (Number(found[0].version) < version) {
    await ex.execute(
      `UPDATE ${t} SET employee_ref = ?, report_date = ?, status = ?, first_in_time = ?, last_out_time = ?, worked_minutes = ?, late_minutes = ?, early_exit_minutes = ?, leave_type = ?, leave_reason = ?, leave_duration = ?, version = ? WHERE id = ?`,
      [...values, version, found[0].id]);
  } // same or higher version already there: nothing to do
}

export type SyncResult = { enabled: boolean; checked: number; sent: number; failed: number; skipped: number; error?: string; closedThrough?: string; at: string };
export let lastRun: SyncResult | null = null;
let running = false;

export async function syncClosedDays(opts: { now?: Date; ex?: Executor; force?: boolean } = {}): Promise<SyncResult> {
  const now = opts.now ?? new Date();
  const res: SyncResult = { enabled: erpDbEnabled() || !!opts.ex, checked: 0, sent: 0, failed: 0, skipped: 0, at: now.toISOString() };
  if (!res.enabled) return (lastRun = res);
  if (running) return { ...res, error: 'a sync is already running' };
  running = true;
  try {
    tableName(); // fail early on a bad table name
    const ex = opts.ex ?? (await realExecutor());
    const s = await getSettings();
    const through = closedThrough(now, s.timezone);
    const days = Math.max(1, Number(process.env.ERP_SYNC_DAYS ?? 31));
    const from = shiftDate(through, -(days - 1));
    res.closedThrough = through;

    const rows = await prisma.attendance.findMany({ where: { date: { gte: from, lte: through } }, include: { employee: { select: { externalId: true } } }, orderBy: { date: 'asc' } });
    const leaves = await prisma.leaveRequest.findMany({ where: { status: 'APPROVED', fromDate: { lte: through }, toDate: { gte: from } } });

    for (const a of rows) {
      res.checked++;
      const ref = a.employee.externalId;
      const leave = leaves.find(l => l.employeeId === a.employeeId && l.fromDate <= a.date && l.toDate >= a.date) ?? null;
      const ledger = isErpEmployeeId(ref) ? buildLedgerRow(ref, a, leave) : null;
      const hash = ledger ? fingerprint(ledger) : 'invalid';
      if (a.erpSyncedHash === hash && !a.erpSyncError) { continue; }
      if (!opts.force && (a.erpSyncAttempts ?? 0) >= MAX_ATTEMPTS) { res.skipped++; continue; }
      try {
        if (!ledger) throw new Error(`employee id "${ref}" is not a number, so it cannot go into employee_ref`);
        const version = (a.erpSyncedVersion ?? 0) + 1;
        await writeLedgerRow(ex, a.id, ledger, version);
        await prisma.attendance.update({ where: { id: a.id }, data: { erpSyncedHash: hash, erpSyncedVersion: version, erpSyncedAt: new Date(), erpSyncError: '', erpSyncAttempts: 0 } });
        res.sent++;
      } catch (e: any) {
        if (isDown(e)) throw e; // not the row's fault
        const attempts = (opts.force ? 0 : a.erpSyncAttempts ?? 0) + 1;
        await prisma.attendance.update({ where: { id: a.id }, data: { erpSyncError: String(e.message).slice(0, 300), erpSyncAttempts: attempts } });
        if (attempts === MAX_ATTEMPTS) await audit('ATTENDANCE_SYNC_FAILED', { attendanceId: a.id, date: a.date, error: String(e.message).slice(0, 300) });
        res.failed++;
      }
    }
  } catch (e: any) {
    res.error = isDown(e) ? `ERP database not usable (${e.code || 'error'}): ${String(e.message).slice(0, 160)}` : String(e.message).slice(0, 200);
    console.error('ERP attendance sync stopped:', res.error);
  } finally { running = false; }
  return (lastRun = res);
}

export async function failedRows(limit = 20) {
  return prisma.attendance.findMany({
    where: { erpSyncAttempts: { gt: 0 } }, orderBy: { date: 'desc' }, take: limit,
    select: { id: true, date: true, erpSyncError: true, erpSyncAttempts: true, employee: { select: { name: true, externalId: true } } },
  });
}
