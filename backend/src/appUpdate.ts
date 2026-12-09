/**
 * In-app updates. The newest GitHub Release of GITHUB_REPO holds the signed APK (built by the
 * "Release Android app" workflow). The app asks this server, never GitHub, so a private repository
 * works and no token is ever put inside the APK.
 *   GITHUB_REPO   e.g. owner/repo   (empty = updates off)
 *   GITHUB_TOKEN  only for a private repository (read-only "Contents" permission)
 */
import type { Response } from 'express';
import { HttpError } from './util';

type Release = { version: string; notes: string; assetId: number; size: number; name: string; date: string };
let cache: { at: number; list: Release[] } | null = null;

export const updatesEnabled = () => /^[\w.-]+\/[\w.-]+$/.test(process.env.GITHUB_REPO?.trim() ?? '');

const gh = (path: string, accept = 'application/vnd.github+json', redirect: 'follow' | 'manual' = 'follow') => {
  const headers: Record<string, string> = { Accept: accept, 'User-Agent': 'attendance-server', 'X-GitHub-Api-Version': '2022-11-28' };
  if (process.env.GITHUB_TOKEN?.trim()) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN.trim()}`;
  return fetch(`https://api.github.com/repos/${process.env.GITHUB_REPO!.trim()}${path}`, { headers, redirect, signal: AbortSignal.timeout(20000) });
};

/** Newest releases that carry an APK (newest first, at most 2). */
async function releases(): Promise<Release[]> {
  if (!updatesEnabled()) return [];
  if (cache && Date.now() - cache.at < 5 * 60_000) return cache.list;
  const r = await gh('/releases?per_page=10');
  if (!r.ok) throw new HttpError(502, 'UPDATE_CHECK_FAILED', 'Could not check for updates right now.');
  const list: Release[] = [];
  for (const j of (await r.json()) as any[]) {
    if (j.draft || j.prerelease) continue;
    const asset = (j.assets ?? []).find((a: any) => /\.apk$/i.test(a.name));
    const version = String(j.tag_name ?? '').replace(/^v/i, '');
    if (!asset || !/^\d+\.\d+\.\d+$/.test(version)) continue;
    list.push({ version, notes: String(j.body ?? '').slice(0, 1000), assetId: asset.id, size: asset.size, name: asset.name, date: String(j.published_at ?? '').slice(0, 10) });
  }
  const cmp = (a: string, b: string) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
  list.sort((a, b) => cmp(b.version, a.version));
  cache = { at: Date.now(), list: list.slice(0, 2) };
  return cache.list;
}

export async function updateInfo() {
  const l = (await releases())[0];
  return l ? { version: l.version, notes: l.notes, size: l.size } : { version: null };
}

/** Sends the phone to GitHub's short-lived signed download link for [version] (default: newest). Only listed versions work. */
export async function streamApk(res: Response, version?: string) {
  const list = await releases();
  const l = version ? list.find(x => x.version === version) : list[0];
  if (!l) throw new HttpError(404, 'NO_UPDATE', 'That version is not available.');
  // the server never carries the 50 MB itself (no timeouts, no memory use); the token (if any) stays here
  const r = await gh(`/releases/assets/${l.assetId}`, 'application/octet-stream', 'manual');
  const to = r.headers.get('location');
  if (r.status !== 302 || !to?.startsWith('https://')) {
    console.error(`app download: GitHub answered ${r.status} for asset ${l.assetId}`);
    throw new HttpError(502, 'UPDATE_DOWNLOAD_FAILED', 'Could not download the update right now.');
  }
  res.redirect(302, to);
}

const esc = (t: string) => t.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const plainNotes = (n: string) => n.split('\n').map(l => l.replace(/[*#`]/g, '').trim()).filter(l => l && !/^full changelog/i.test(l)).slice(0, 6).join('\n');

/** Public download page: the two newest versions. */
export async function downloadPage(): Promise<string> {
  let list: Release[] = [], problem = '';
  try { list = await releases(); } catch { problem = 'Could not load the versions right now. Please try again in a minute.'; }
  const card = (r: Release, i: number) => `
    <section class="card">
      <div class="top"><h2>Version ${esc(r.version)}</h2><span class="tag ${i ? 'old' : ''}">${i ? 'Previous version' : 'Latest'}</span></div>
      <p class="meta">${esc(r.date)} &middot; ${(r.size / 1048576).toFixed(0)} MB &middot; Android</p>
      ${plainNotes(r.notes) ? `<pre>${esc(plainNotes(r.notes))}</pre>` : ''}
      <a class="btn ${i ? 'ghost' : ''}" href="/api/app/update/apk?v=${encodeURIComponent(r.version)}">Download ${esc(r.name)}</a>
    </section>`;
  const body = problem ? `<p class="note">${problem}</p>` : list.length ? list.map(card).join('') : '<p class="note">No version has been published yet.</p>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Attendance app - download</title><style>
body{margin:0;background:#f4f5f7;color:#14181f;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:480px;margin:0 auto;padding:28px 18px 48px}h1{font-size:26px;margin:0 0 4px}.sub{color:#5b6472;margin:0 0 22px}
.card{background:#fff;border-radius:16px;padding:18px;margin-bottom:14px;box-shadow:0 1px 3px rgba(0,0,0,.06)}
.top{display:flex;justify-content:space-between;align-items:center;gap:8px}h2{font-size:19px;margin:0}
.tag{background:#e4edf4;color:#10367d;border-radius:99px;padding:2px 10px;font-size:13px;font-weight:600}.tag.old{background:#e5e7eb;color:#5b6472}
.meta{color:#5b6472;font-size:14px;margin:4px 0 10px}pre{white-space:pre-wrap;font:inherit;font-size:14px;margin:0 0 12px}
.btn{display:block;text-align:center;background:#10367d;color:#fff;text-decoration:none;border-radius:12px;padding:12px;font-weight:600}
.btn.ghost{background:#fff;color:#10367d;border:1.5px solid #10367d}.note{background:#fff;border-radius:12px;padding:14px}
ol{padding-left:20px;color:#3b4350;font-size:14px}h3{font-size:16px;margin:24px 0 6px}</style></head><body><main>
<h1>Attendance app</h1><p class="sub">Download the Android app.</p>${body}
<h3>How to install</h3><ol><li>Open this page on your phone and tap Download.</li><li>Open the downloaded file. If Android asks, allow installs from this browser.</li><li>Tap Install. A new version installs over the old one and keeps you signed in.</li></ol>
</main></body></html>`;
}
