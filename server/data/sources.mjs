/**
 * The three AN open-data archives Hémicycle is built from. Shared by refresh-data.mjs (download)
 * and poll.mjs (cheap HEAD check every 15 min).
 */
// The AN's shared cache answers « force cache » with a copy up to a few hours old (seen 31/10/2026: a HEAD
// returned the 17:25 file at 02:00 while the 23:25 one existed), and its nodes disagree: even with no-cache,
// one request in three still got the old copy. So: no-cache, a cache-busting query, and isNewer() below —
// an answer older than the copy we hold is never taken for a change.
export const NO_CACHE = { 'Cache-Control': 'no-cache' };

/** The archive URL with a throwaway query string, so the AN's cache cannot match it. */
export const freshUrl = (url) => `${url}?nc=${Date.now()}`;

/**
 * The archive URL keyed to ONE publication (its Last-Modified), or null when the date does not parse.
 * 26/12: a throwaway address is new to the AN's cache at every request, and a ranged request on it brought nothing
 * 179 times out of 188 over two outages, while the plain address served the previous publication for about six hours.
 * This address is the same for every request and every run of one publication, so the cache can keep the file and
 * serve the rest by range; it cannot hold an older copy, because nobody could ask for it before that publication existed.
 */
export function versionUrl(url, lastModified) {
  const t = Date.parse(lastModified || '');
  return Number.isFinite(t) ? `${url}?v=${Math.floor(t / 1000)}` : null;
}

/**
 * Is the remote copy newer than the one we hold? Last-Modified decides when both parse;
 * otherwise a different ETag counts. A remote that failed (null) is never newer.
 */
export function isNewer(remote, cached) {
  if (!remote) return false;
  if (!cached) return true;
  if ((remote.etag && remote.etag === cached.etag) || (remote.lastModified && remote.lastModified === cached.lastModified)) return false;
  const r = Date.parse(remote.lastModified || '');
  const c = Date.parse(cached.lastModified || '');
  if (Number.isFinite(r) && Number.isFinite(c)) return r > c;
  if (remote.etag && cached.etag) return remote.etag !== cached.etag;
  return true;
}
/**
 * Time budget of the archive download (whole refresh-data run) and of the pipeline step that runs it.
 * 26/12: the host served the 32,4 Mo scrutins archive at 28,5 ko/s in one uncut request, and the 12-min budget stopped
 * it at 16,5 Mo, run after run (at that speed the file needs 19 min; the ranged resume of the kept half brought nothing).
 * 26 min covers that speed; the step keeps 4 min to save the bytes and rebuild the indexes. The poll holds the shared
 * lock meanwhile: the backfills skip their turn, as they do during any pipeline run.
 */
export const DOWNLOAD_DEADLINE_MS = 26 * 60_000;
export const OPEN_DATA_STEP_TIMEOUT_MS = 30 * 60_000;

const BASE = 'https://data.assemblee-nationale.fr/static/openData/repository/17';
export const SOURCES = [
  { key: 'scrutins', file: 'Scrutins.json.zip', url: `${BASE}/loi/scrutins/Scrutins.json.zip` },
  {
    key: 'dossiers',
    file: 'Dossiers_Legislatifs.json.zip',
    url: `${BASE}/loi/dossiers_legislatifs/Dossiers_Legislatifs.json.zip`,
  },
  {
    key: 'organes',
    file: 'AMO10_deputes_actifs_mandats_actifs_organes.json.zip',
    url: `${BASE}/amo/deputes_actifs_mandats_actifs_organes/AMO10_deputes_actifs_mandats_actifs_organes.json.zip`,
  },
];
