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
    accept,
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

  const partial = () => {
    const cur = have > 0 && validator ? { buf: Buffer.concat(chunks, have), validator, total, etag, lastModified } : null;
    if (kept && (!cur || (cur.validator === kept.validator && cur.buf.length < kept.buf.length))) return kept;
    return cur;
  };
  const fail = (msg) => Object.assign(new Error(msg), { partial: partial() });

  while (idle < attempts) {
    if (n > 0 && Date.now() - t0 > deadlineMs) {
      const why = lastErr ? ` (${lastErr.cause?.code || lastErr.message})` : '';
      throw fail(`téléchargement incomplet à l’échéance (${Math.round(deadlineMs / 1000)} s, ${n} requêtes) : ${have}${total ? ` / ${total}` : ''} octets${why}`);
    }
    n++;
    idle++;
    const h = { ...headers };
    // A kept partial that brought nothing for `freshAfter` attempts: one request from zero, in case the range path is the stuck one.
    const fresh = kept && !freshTried && idle > freshAfter && best === kept.buf.length;
    if (fresh) {
      freshTried = true;
      log(`tentative ${n} : rien reçu depuis ${(have / 1048576).toFixed(1)} Mo gardés, essai depuis zéro`);
    }
    if (have > 0 && validator && !fresh) {
      h.Range = `bytes=${have}-`;
      h['If-Range'] = validator;
    }
    // Stall guard: abort when nothing arrives for stallMs (headers or body), re-armed on every chunk.
    const ac = new AbortController();
    let stallTimer = null;
    const arm = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => ac.abort(new Error(`aucun octet depuis ${Math.round(stallMs / 1000)} s`)), stallMs);
    };
    arm();
    let res;
    try {
      res = await fetchImpl(urlFor(n), { headers: h, signal: ac.signal });
    } catch (err) {
      clearTimeout(stallTimer);
      lastErr = err;
      log(`tentative ${n} : connexion en échec (${err.cause?.code || err.message})`);
      await sleep(Math.min(backoffMs * 2 ** (n - 1), backoffMs * 8));
      continue;
    }

    if (res.status === 200) {
      // Fresh full body: first request, no validator to resume with, or the file changed (If-Range miss).
      if (have > 0) log(`tentative ${n} : le serveur renvoie le fichier entier, reprise à zéro`);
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
      if (accept && !accept(res)) {
        clearTimeout(stallTimer);
        await res.body?.cancel();
        return { buf: null, etag, lastModified, attempts: n };
      }
    } else if (res.status === 206 && have > 0) {
      const range = res.headers.get('content-range') || '';
      const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(range);
      if (!m || Number(m[1]) !== have) {
        // Not the part we asked for: drop it and start over cleanly.
        clearTimeout(stallTimer);
        await res.body?.cancel();
        log(`tentative ${n} : plage inattendue « ${range} », reprise à zéro`);
        chunks.length = 0;
        have = 0;
        validator = null;
        continue;
      }
      if (m[3] !== '*') total = Number(m[3]);
    } else if (res.status === 416 && total !== null && have === total) {
      clearTimeout(stallTimer);
      await res.body?.cancel();
      break; // already complete
    } else {
      clearTimeout(stallTimer);
      await res.body?.cancel();
      throw fail(`${urlFor(n)} -> HTTP ${res.status}`);
    }

    try {
      for await (const chunk of res.body) {
        arm();
        chunks.push(Buffer.from(chunk));
        have += chunk.length;
        if (have > best) {
          best = have;
          idle = 0;
        }
      }
      clearTimeout(stallTimer);
    } catch (err) {
      clearTimeout(stallTimer);
      if (ac.signal.aborted && ac.signal.reason) err = ac.signal.reason;
      lastErr = err;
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

  if (total !== null && have === total) {
    return { buf: Buffer.concat(chunks, have), etag, lastModified, attempts: n };
  }
  const why = lastErr ? ` (${lastErr.cause?.code || lastErr.message})` : '';
  throw fail(`téléchargement incomplet après ${attempts} tentatives sans progrès (${n} requêtes) : ${have}${total ? ` / ${total}` : ''} octets${why}`);
}
