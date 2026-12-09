import './env';
import express from 'express';
import cors from 'cors';
import cron from 'node-cron';
import { router } from './routes';
import { downloadPage } from './appUpdate';
import { errorHandler } from './util';
import { ensureSettings } from './bootstrap';
import { getSettings, prisma } from './db';
import { nightlyAbsentCheck } from './punch';
import { removeExpiredErpSessions } from './erpSession';
import { syncClosedDays, erpDbEnabled } from './erpAttendance';

export const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.get('/health', (_q, r) => { r.json({ ok: true }); });
app.get('/download', async (_q, r) => { r.type('html').set('Cache-Control', 'no-cache').send(await downloadPage()); });
app.use('/api', router);
app.use(errorHandler);

if (require.main === module) {
  const port = Number(process.env.PORT || 4000);
  process.on('unhandledRejection', e => console.error('unhandled rejection (kept running):', (e as Error)?.message ?? e));
  // Atlas / DNS can blip at startup: retry instead of crashing
  const boot = async () => {
    for (let i = 1; ; i++) {
      try { await ensureSettings(); return; }
      catch (e: any) { if (/must be set/.test(String(e.message))) throw e; /* bad configuration: fail fast, do not retry */ console.error(`database not reachable (attempt ${i}):`, String(e.message).split('\n').pop()); if (i >= 20) throw e; await new Promise(r => setTimeout(r, 3000)); }
    }
  };
  boot().then(async () => {
    app.listen(port, process.env.HOST || '0.0.0.0', () => console.log(`API on :${port}`));
    // mark absentees every night at 23:55 for working days (uses org timezone date)
    cron.schedule('17 * * * *', async () => { try { await removeExpiredErpSessions(); } catch (e: any) { console.error('session cleanup failed:', e.message); } });
    // send closed days to the main ERP's attendance table (only when ERP_DB_HOST is set)
    // copy finished days to the ERP table once a night, just after midnight in the ORGANISATION's time zone (default 00:10)
    const syncTz = (await getSettings()).timezone;
    cron.schedule(process.env.ERP_SYNC_CRON?.trim() || '10 0 * * *', async () => { if (!erpDbEnabled()) return; const r = await syncClosedDays(); if (r.sent || r.failed || r.error) console.log('ERP attendance sync:', JSON.stringify(r)); }, { timezone: syncTz });
    // keep the face-check log for 90 days
    cron.schedule('58 23 * * *', async () => { const n = await prisma.faceAttempt.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 90 * 86400000) } } }); console.log('old face attempts removed', n.count); });
    // every 5 minutes; acts only after 23:55 in the ORGANISATION's timezone (Render's clock is UTC, so a fixed server-time cron would run at the wrong hour)
    cron.schedule('*/5 * * * *', async () => { try { const n = await nightlyAbsentCheck(); if (n) console.log('absent marked:', n); } catch (e: any) { console.error('nightly absent check failed:', e.message); } });
  }).catch(e => { console.error('FATAL: server could not start:', e.message); process.exit(1); });
}
