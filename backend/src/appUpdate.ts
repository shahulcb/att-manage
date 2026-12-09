/**
 * In-app updates. The newest GitHub Release of GITHUB_REPO holds the signed APK (built by the
 * "Release Android app" workflow). The app asks this server, never GitHub, so a private repository
 * works and no token is ever put inside the APK.
 *   GITHUB_REPO   e.g. owner/repo   (empty = updates off)
 *   GITHUB_TOKEN  only for a private repository (read-only "Contents" permission)
 */
import { Readable } from 'node:stream';
import type { Response } from 'express';
import { HttpError } from './util';

type Release = { version: string; notes: string; assetId: number; size: number; name: string; at: number };
let cache: Release | null = null;

export const updatesEnabled = () => /^[\w.-]+\/[\w.-]+$/.test(process.env.GITHUB_REPO?.trim() ?? '');

const gh = (path: string, accept = 'application/vnd.github+json') => {
  const headers: Record<string, string> = { Accept: accept, 'User-Agent': 'attendance-server', 'X-GitHub-Api-Version': '2022-11-28' };
  if (process.env.GITHUB_TOKEN?.trim()) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN.trim()}`;
  return fetch(`https://api.github.com/repos/${process.env.GITHUB_REPO!.trim()}${path}`, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
};

async function latest(): Promise<Release | null> {
  if (!updatesEnabled()) return null;
  if (cache && Date.now() - cache.at < 5 * 60_000) return cache;
  const r = await gh('/releases/latest');
  if (r.status === 404) return null; // no release yet
  if (!r.ok) throw new HttpError(502, 'UPDATE_CHECK_FAILED', 'Could not check for updates right now.');
  const j: any = await r.json();
  const asset = (j.assets ?? []).find((a: any) => /\.apk$/i.test(a.name));
  const version = String(j.tag_name ?? '').replace(/^v/i, '');
  if (!asset || !/^\d+\.\d+\.\d+$/.test(version)) return null;
  return (cache = { version, notes: String(j.body ?? '').slice(0, 1000), assetId: asset.id, size: asset.size, name: asset.name, at: Date.now() });
}

export async function updateInfo() {
  const l = await latest();
  return l ? { version: l.version, notes: l.notes, size: l.size } : { version: null };
}

export async function streamApk(res: Response) {
  const l = await latest();
  if (!l) throw new HttpError(404, 'NO_UPDATE', 'No update available.');
  const r = await gh(`/releases/assets/${l.assetId}`, 'application/octet-stream');
  if (!r.ok || !r.body) throw new HttpError(502, 'UPDATE_DOWNLOAD_FAILED', 'Could not download the update right now.');
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', `attachment; filename="${l.name}"`);
  res.setHeader('Content-Length', String(l.size));
  Readable.fromWeb(r.body as any).pipe(res);
}
