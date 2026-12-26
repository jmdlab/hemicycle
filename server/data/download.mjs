/**
 * Download a whole file even when the server drops the connection mid-transfer.
 *
 * The AN open-data host (data.assemblee-nationale.fr) has been cutting large downloads at a random point
 * (0.4–5 MB of 29 MB, Nov 2026), so a single fetch fails every time. It supports byte ranges: keep what
 * arrived, ask for the rest with `Range`, and tie each resume to the same file version with `If-Range`
 * (a changed file answers 200 and the download restarts from zero). The result is checked against the
 * announced length before it is returned.
 *
 * Dec 2026: the host also stalls transfers (socket open, no bytes) and a run could hang until the pipeline's
 * 15-min step timeout killed it, losing everything. Now a request with no bytes for `stallMs` is aborted and
 * resumed, only attempts that bring no new bytes count against the budget, `deadlineMs` bounds the whole call,
 * and a failure hands back what arrived (`err.partial`) so the caller can keep it and resume on its next run
 * (`resumeFrom`).
 *
 * 21/12: a partial kept from a previous run (18.7 of 30.9 Mo) got no byte back for four runs in a row (~1 h) while
 * the AN served a new copy. Ranged resumes from an old offset are the one path never retried from zero, so after
 * `freshAfter` fruitless attempts on a kept partial, one request goes out without Range; if that does no better,
 * the larger set of bytes is the one handed back.
 *
 * 25/12: for 2 h 30 every ranged request on a cache-busted URL brought nothing (stall or socket error) while each
 * request from zero brought 1–7 Mo before being cut: the busted URL makes the AN's cache refetch from its origin, and
 * the origin was the one cutting. `fallbackUrl` (the plain URL, served by the shared cache) is now tried every other
 * attempt once `fallbackAfter` attempts brought nothing; `If-Range` ties its bytes to the same version, a copy that is
 * older (or that `accept` declines) retires it for the call. A restart from zero on the same version keeps the larger
 * set of bytes aside. The deadline now also aborts a request in flight (a trickle could outlive it), and `onAttempt`
 * receives one record per request so the next outage leaves evidence.
 *
 * 26/12: same outage again, and the plain URL was no help: it served the previous publication each time (retired 4
 * runs out of 4). The caller now passes as `fallbackUrl` an address keyed to the publication (`fallbackAfter: 0` asks
 * it first). The real stop that night was the caller's 12-min deadline on a 19-min transfer: see sources.mjs. Each record also carries `firstByteMs` (request → first body
 * byte): the figure that tells a cache refetching the file from its start from a dead transfer.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {string | ((attempt: number) => string)} url  a function gets a fresh URL per request (cache-busting)
 * @param {object} [opts]
 * @param {Record<string,string>} [opts.headers]
 * @param {number} [opts.attempts]  budget of consecutive attempts that bring no new bytes (one that makes progress resets it)
 * @param {number} [opts.stallMs]   abort a request that receives nothing for this long, then resume
 * @param {number} [opts.deadlineMs] give up after this long overall (keeps what arrived in err.partial)
 * @param {{buf: Buffer, validator: string, total: number|null, etag?: string|null, lastModified?: string|null}} [opts.resumeFrom]
 *   bytes kept from an earlier call (err.partial); resumed with Range + If-Range, dropped if the file changed
 * @param {number} [opts.backoffMs] base pause between attempts (doubles, capped at 8×)
 * @param {(res: Response) => boolean} [opts.accept] called on every full (200) response; false = stop (body cancelled)
 * @param {string} [opts.fallbackUrl] second address for the same file (the plain, cacheable URL), tried when the first one stalls
 * @param {number} [opts.fallbackAfter] consecutive attempts without new bytes before the fallback is tried (0 = the fallback is asked first)
 * @param {Record<string,string>} [opts.fallbackHeaders] headers for fallback requests (default: none)
 * @param {(res: Response) => boolean} [opts.acceptFallback] same question for a full answer of the fallback (default: `accept`); false = fallback retired, the download goes on
 * @param {(rec: object) => void} [opts.onAttempt] one record per request: offset, address used, status, bytes, timings, cache headers, error
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {(msg: string) => void} [opts.log]
 * @returns {Promise<{ buf: Buffer|null, etag: string|null, lastModified: string|null, attempts: number }>}
 *   buf is null when `accept` declined the response.
 */
export async function downloadResumable(url, opts = {}) {
  const {
    headers = {},
    attempts = 40,
    backoffMs = 500,
    stallMs = 30_000,
    deadlineMs = Infinity,
    resumeFrom = null,
    freshAfter = 6,
    fallbackUrl = null,
    fallbackAfter = 3,
    fallbackHeaders = {},
    onAttempt = null,
    accept,
    acceptFallback = opts.accept,
    fetchImpl = fetch,
    log = () => {},
  } = opts;

  const urlFor = typeof url === 'function' ? url : () => url;
  const chunks = [];
  let have = 0;
  let total = null; // full size, once known
  let validator = null; // etag (strong) or last-modified, for If-Range
  let etag = null;
  let lastModified = null;
  let lastErr = null;
  if (resumeFrom?.buf?.length && resumeFrom.validator) {
    chunks.push(resumeFrom.buf);
    have = resumeFrom.buf.length;
    validator = resumeFrom.validator;
    total = resumeFrom.total ?? null;
    etag = resumeFrom.etag ?? null;
    lastModified = resumeFrom.lastModified ?? null;
    log(`reprise de ${(have / 1048576).toFixed(1)} Mo gardés d’un passage précédent`);
  }
  const t0 = Date.now();
  let best = have; // high-water mark: an attempt counts against the budget only if it doesn't pass it
  let idle = 0; // consecutive attempts without new bytes
  let n = 0;
  // Bytes handed over by an earlier run: kept aside until this run does better, so a fresh try never loses them.
  let kept = resumeFrom?.buf?.length && resumeFrom.validator ? { buf: resumeFrom.buf, validator, total, etag, lastModified } : null;
  let freshTried = false;
  let fallbackDead = false; // the fallback served an older copy (or one `accept` declined): not asked again in this call
  // One record per request, handed to onAttempt when the request is over (journal for the next outage).
  let rec = null;
  const flush = () => {
    if (!rec) return;
    const r = rec;
    rec = null;
    r.ms = Date.now() - r.t0;
    delete r.t0;
    try {
      onAttempt?.(r);
    } catch {
      /* a journal must never break a download */
    }
  };
  const keepAside = () => {
    if (!(have > 0 && validator)) return;
    if (kept && kept.validator === validator && kept.buf.length >= have) return;
    kept = { buf: Buffer.concat(chunks, have), validator, total, etag, lastModified };
  };

  const partial = () => {
    const cur = have > 0 && validator ? { buf: Buffer.concat(chunks, have), validator, total, etag, lastModified } : null;
    if (kept && (!cur || (cur.validator === kept.validator && cur.buf.length < kept.buf.length))) return kept;
    return cur;
  };
  const fail = (msg) => {
    flush();
    return Object.assign(new Error(msg), { partial: partial() });
  };

  while (idle < attempts) {
    flush();
    if (n > 0 && Date.now() - t0 > deadlineMs) {
      const why = lastErr ? ` (${lastErr.cause?.code || lastErr.message})` : '';
      throw fail(`téléchargement incomplet à l’échéance (${Math.round(deadlineMs / 1000)} s, ${n} requêtes) : ${have}${total ? ` / ${total}` : ''} octets${why}`);
    }
    n++;
    idle++;
    // A kept partial that brought nothing for `freshAfter` attempts: one request from zero, in case the range path is the stuck one.
    const fresh = kept && !freshTried && idle > freshAfter && best === kept.buf.length;
    if (fresh) {
      freshTried = true;
      log(`tentative ${n} : rien reçu depuis ${(have / 1048576).toFixed(1)} Mo gardés, essai depuis zéro`);
    }
    // The first address brought nothing for `fallbackAfter` attempts: every other attempt asks the fallback.
    const viaFallback = Boolean(fallbackUrl) && !fallbackDead && !fresh && idle > fallbackAfter && (idle - fallbackAfter) % 2 === 1;
    const h = viaFallback ? { ...fallbackHeaders } : { ...headers };
    if (have > 0 && validator && !fresh) {
      h.Range = `bytes=${have}-`;
      h['If-Range'] = validator;
    }
    const target = viaFallback ? fallbackUrl : urlFor(n);
    rec = { at: new Date().toISOString(), t0: Date.now(), n, via: viaFallback ? 'fallback' : fresh ? 'zero' : 'main', from: h.Range ? have : 0, got: 0 };
    // Stall guard: abort when nothing arrives for stallMs (headers or body), re-armed on every chunk.
    const ac = new AbortController();
    let stallTimer = null;
    const arm = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => ac.abort(new Error(`aucun octet depuis ${Math.round(stallMs / 1000)} s`)), stallMs);
    };
    arm();
    // The deadline also ends a request in flight, one stall delay later (the request it lets start gets the same chance
    // as before): a trickle of bytes re-arms the stall guard for ever.
    const left = t0 + deadlineMs + stallMs - Date.now();
    const deadlineTimer = Number.isFinite(left) ? setTimeout(() => ac.abort(new Error('échéance atteinte')), Math.max(1, left)) : null;
    const disarm = () => {
      clearTimeout(stallTimer);
      clearTimeout(deadlineTimer);
    };
    let res;
    try {
      res = await fetchImpl(target, { headers: h, signal: ac.signal });
    } catch (err) {
      disarm();
      if (ac.signal.aborted && ac.signal.reason) err = ac.signal.reason;
      lastErr = err;
      rec.err = err.cause?.code || err.message;
      log(`tentative ${n} : connexion en échec (${err.cause?.code || err.message})`);
      await sleep(Math.min(backoffMs * 2 ** (n - 1), backoffMs * 8));
      continue;
    }

    rec.status = res.status;
    rec.headersMs = Date.now() - rec.t0;
    for (const k of ['age', 'x-cache', 'x-cache-hits', 'via', 'server', 'last-modified', 'content-range']) {
      const v = res.headers.get(k);
      if (v) rec[k] = v;
    }

    if (res.status === 200) {
      if (viaFallback) {
        // The shared cache may hold another copy than the one being resumed, or than the one on disk: only a newer one is taken.
        const rEtag = res.headers.get('etag');
        const rLm = res.headers.get('last-modified');
        const rVal = rEtag && !rEtag.startsWith('W/') ? rEtag : rLm;
        const other = have > 0 && validator && rVal !== validator;
        const older = other && !(Date.parse(rLm || '') > Date.parse(lastModified || ''));
        if (older || (acceptFallback && !acceptFallback(res))) {
          disarm();
          await res.body?.cancel();
          fallbackDead = true;
          rec.err = 'copie plus ancienne';
          log(`tentative ${n} : l’adresse de secours sert une copie plus ancienne (${rLm}), écartée`);
          continue;
        }
      }
      // Fresh full body: first request, no validator to resume with, or the file changed (If-Range miss).
      if (have > 0) log(`tentative ${n} : le serveur renvoie le fichier entier, reprise à zéro`);
      keepAside(); // a restart never loses what this call already holds
      chunks.length = 0;
      have = 0;
      etag = res.headers.get('etag');
      lastModified = res.headers.get('last-modified');
      // A weak ETag can't be used with If-Range; Last-Modified can.
      const prev = validator;
      validator = etag && !etag.startsWith('W/') ? etag : lastModified;
      if (prev && prev !== validator) best = 0; // a new version: progress counts from zero again
      const len = Number(res.headers.get('content-length'));
      total = Number.isFinite(len) && len > 0 ? len : null;
      if (!viaFallback && accept && !accept(res)) {
        disarm();
        await res.body?.cancel();
        flush();
        return { buf: null, etag, lastModified, attempts: n };
      }
    } else if (res.status === 206 && have > 0) {
      const range = res.headers.get('content-range') || '';
      const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(range);
      if (!m || Number(m[1]) !== have) {
        // Not the part we asked for: drop it and start over cleanly.
        disarm();
        await res.body?.cancel();
        log(`tentative ${n} : plage inattendue « ${range} », reprise à zéro`);
        chunks.length = 0;
        have = 0;
        validator = null;
        continue;
      }
      if (m[3] !== '*') total = Number(m[3]);
    } else if (res.status === 416 && total !== null && have === total) {
      disarm();
      await res.body?.cancel();
      break; // already complete
    } else {
      disarm();
      await res.body?.cancel();
      throw fail(`${target} -> HTTP ${res.status}`);
    }

    try {
      for await (const chunk of res.body) {
        arm();
        if (rec.firstByteMs === undefined) rec.firstByteMs = Date.now() - rec.t0;
        chunks.push(Buffer.from(chunk));
        have += chunk.length;
        rec.got += chunk.length;
        if (have > best) {
          best = have;
          idle = 0;
        }
      }
      disarm();
    } catch (err) {
      disarm();
      if (ac.signal.aborted && ac.signal.reason) err = ac.signal.reason;
      lastErr = err;
      rec.err = err.cause?.code || err.message;
      log(`tentative ${n} : coupé à ${(have / 1048576).toFixed(1)} Mo${total ? ` / ${(total / 1048576).toFixed(1)}` : ''} (${err.cause?.code || err.message})`);
      if (!validator) {
        // Nothing to tie a resume to: the next request starts from zero.
        chunks.length = 0;
        have = 0;
      }
      await sleep(Math.min(backoffMs * 2 ** (n - 1), backoffMs * 8));
      continue;
    }

    if (total === null || have === total) {
      flush();
      return { buf: Buffer.concat(chunks, have), etag, lastModified, attempts: n };
    }
    if (have > total) {
      chunks.length = 0;
      have = 0;
      validator = null;
      log(`tentative ${n} : plus d’octets que prévu, reprise à zéro`);
      continue;
    }
    // Body ended cleanly but short: resume.
    log(`tentative ${n} : fin prématurée à ${have} / ${total} octets`);
  }

  flush();
  if (total !== null && have === total) {
    return { buf: Buffer.concat(chunks, have), etag, lastModified, attempts: n };
  }
  const why = lastErr ? ` (${lastErr.cause?.code || lastErr.message})` : '';
  throw fail(`téléchargement incomplet après ${attempts} tentatives sans progrès (${n} requêtes) : ${have}${total ? ` / ${total}` : ''} octets${why}`);
}
