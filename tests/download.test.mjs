import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { downloadResumable } from '../server/data/download.mjs';

/** A server that, like the AN host, drops each response after `cut` bytes, and honours Range + If-Range. */
function flakyServer({ body, etag = '"v1"', cut = 50_000, ranges = true }) {
  const state = { requests: 0, etag, body };
  const srv = http.createServer((req, res) => {
    state.requests++;
    let start = 0;
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    const sameVersion = !req.headers['if-range'] || req.headers['if-range'] === state.etag;
    if (ranges && m && sameVersion) start = Number(m[1]);
    const part = state.body.subarray(start);
    const headers = { ETag: state.etag, 'Content-Length': part.length, 'Accept-Ranges': 'bytes' };
    if (start > 0) {
      headers['Content-Range'] = `bytes ${start}-${state.body.length - 1}/${state.body.length}`;
      res.writeHead(206, headers);
    } else res.writeHead(200, headers);
    res.write(part.subarray(0, cut), () => {
      if (part.length > cut) res.socket.destroy();
      else res.end();
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, state, url: `http://127.0.0.1:${srv.address().port}/f.zip` })));
}

test('resumes a download the server keeps cutting, byte for byte', async () => {
  const body = crypto.randomBytes(300_000);
  const { srv, state, url } = await flakyServer({ body });
  try {
    const got = await downloadResumable(url, { backoffMs: 1 });
    assert.equal(got.buf.length, body.length);
    assert.ok(got.buf.equals(body));
    assert.equal(got.etag, '"v1"');
    assert.ok(state.requests >= 6, `expected several resumed requests, got ${state.requests}`);
  } finally {
    srv.close();
  }
});

test('a single plain fetch fails on the same server (the bug this fixes)', async () => {
  const body = crypto.randomBytes(300_000);
  const { srv, url } = await flakyServer({ body });
  try {
    await assert.rejects(async () => Buffer.from(await (await fetch(url)).arrayBuffer()));
  } finally {
    srv.close();
  }
});

test('restarts from zero when the file changes between attempts (If-Range miss)', async () => {
  const v1 = crypto.randomBytes(200_000);
  const v2 = crypto.randomBytes(120_000);
  const { srv, state, url } = await flakyServer({ body: v1 });
  try {
    let n = 0;
    const got = await downloadResumable(url, {
      backoffMs: 1,
      fetchImpl: async (u, o) => {
        if (++n === 2) Object.assign(state, { body: v2, etag: '"v2"' }); // publish a new version mid-download
        return fetch(u, o);
      },
    });
    assert.ok(got.buf.equals(v2));
    assert.equal(got.etag, '"v2"');
  } finally {
    srv.close();
  }
});

test('gives up with a clear error when the budget runs out', async () => {
  const body = crypto.randomBytes(300_000);
  const { srv, url } = await flakyServer({ body, ranges: false });
  try {
    await assert.rejects(downloadResumable(url, { attempts: 3, backoffMs: 1 }), /incomplet après 3 tentatives/);
  } finally {
    srv.close();
  }
});

test('accept() can decline a stale copy without reading it', async () => {
  const body = crypto.randomBytes(300_000);
  const { srv, url } = await flakyServer({ body });
  try {
    const got = await downloadResumable(url, { backoffMs: 1, accept: () => false });
    assert.equal(got.buf, null);
    assert.equal(got.etag, '"v1"');
  } finally {
    srv.close();
  }
});

test('a body that arrives whole needs one request', async () => {
  const body = crypto.randomBytes(10_000);
  const { srv, state, url } = await flakyServer({ body });
  try {
    const got = await downloadResumable(url, { backoffMs: 1 });
    assert.ok(got.buf.equals(body));
    assert.equal(state.requests, 1);
  } finally {
    srv.close();
  }
});

/** Like flakyServer, but each response sends `cut` bytes and then hangs with the socket open (the Dec 2026 stalls). */
function stallingServer({ body, etag = '"v1"', cut = 40_000 }) {
  const state = { requests: 0, sockets: new Set() };
  const srv = http.createServer((req, res) => {
    state.requests++;
    state.sockets.add(res.socket);
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    const start = m && req.headers['if-range'] === etag ? Number(m[1]) : 0;
    const part = body.subarray(start);
    const headers = { ETag: etag, 'Content-Length': part.length };
    if (start > 0) {
      headers['Content-Range'] = `bytes ${start}-${body.length - 1}/${body.length}`;
      res.writeHead(206, headers);
    } else res.writeHead(200, headers);
    if (part.length <= cut) res.end(part);
    else res.write(part.subarray(0, cut)); // then nothing, connection left open
  });
  const close = () => {
    for (const s of state.sockets) s.destroy();
    srv.close();
  };
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ close, state, url: `http://127.0.0.1:${srv.address().port}/f.zip` })));
}

test('a stalled transfer is aborted and resumed instead of hanging', async () => {
  const body = crypto.randomBytes(200_000);
  const { close, state, url } = await stallingServer({ body });
  try {
    const got = await downloadResumable(url, { backoffMs: 1, stallMs: 150 });
    assert.ok(got.buf.equals(body));
    assert.ok(state.requests >= 5, `expected resumes after stalls, got ${state.requests}`);
  } finally {
    close();
  }
});

test('attempts that bring new bytes do not use up the budget', async () => {
  const body = crypto.randomBytes(300_000);
  const { srv, state, url } = await flakyServer({ body, cut: 20_000 }); // 15 cuts, budget of 3
  try {
    const got = await downloadResumable(url, { attempts: 3, backoffMs: 1 });
    assert.ok(got.buf.equals(body));
    assert.ok(state.requests > 3);
  } finally {
    srv.close();
  }
});

test('a failed call hands back its bytes and the next call resumes from them', async () => {
  const body = crypto.randomBytes(300_000);
  const { srv, state, url } = await flakyServer({ body, cut: 50_000 });
  try {
    const err = await downloadResumable(url, { backoffMs: 1, deadlineMs: 0 }).catch((e) => e);
    assert.match(err.message, /échéance/);
    assert.ok(err.partial && err.partial.buf.length === 50_000, 'first request kept');
    assert.equal(err.partial.validator, '"v1"');
    assert.equal(err.partial.total, body.length);
    assert.ok(err.partial.buf.equals(body.subarray(0, 50_000)));
    state.requests = 0;
    const got = await downloadResumable(url, { backoffMs: 1, resumeFrom: err.partial });
    assert.ok(got.buf.equals(body));
    assert.equal(state.requests, 5, 'resumed at 50 000, not from zero');
  } finally {
    srv.close();
  }
});

test('kept bytes of an older version are dropped when the file changed', async () => {
  const v1 = crypto.randomBytes(100_000);
  const v2 = crypto.randomBytes(80_000);
  const { srv, url } = await flakyServer({ body: v2, etag: '"v2"', cut: 1_000_000 });
  try {
    const got = await downloadResumable(url, {
      backoffMs: 1,
      resumeFrom: { buf: v1.subarray(0, 30_000), validator: '"v1"', total: v1.length },
    });
    assert.ok(got.buf.equals(v2));
    assert.equal(got.etag, '"v2"');
  } finally {
    srv.close();
  }
});

/** A server whose ranged answers never send a byte (stall), while a plain request may be served whole. */
function rangeStallServer({ body, etag = '"v1"', plain = 'whole' }) {
  const state = { ranged: 0, plain: 0 };
  const open = new Set();
  const srv = http.createServer((req, res) => {
    open.add(res);
    if (req.headers.range) {
      state.ranged++;
      res.writeHead(206, { ETag: etag, 'Content-Range': `bytes ${/\d+/.exec(req.headers.range)[0]}-${body.length - 1}/${body.length}` });
      return; // headers, then nothing: the stall seen on the AN host
    }
    state.plain++;
    res.writeHead(200, { ETag: etag, 'Content-Length': body.length });
    if (plain === 'whole') res.end(body);
    // plain === 'stall': nothing either
  });
  const close = () => { for (const r of open) r.socket?.destroy(); srv.close(); };
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ close, state, url: `http://127.0.0.1:${srv.address().port}/f.zip` })));
}

test('a kept partial that gets nothing back is retried once from zero (21/12)', async () => {
  const body = crypto.randomBytes(120_000);
  const { close, state, url } = await rangeStallServer({ body });
  try {
    const got = await downloadResumable(url, {
      backoffMs: 1, stallMs: 50, freshAfter: 3,
      resumeFrom: { buf: body.subarray(0, 70_000), validator: '"v1"', total: body.length },
    });
    assert.ok(got.buf.equals(body));
    assert.equal(state.ranged, 3, 'three ranged attempts, then one from zero');
    assert.equal(state.plain, 1);
  } finally {
    close();
  }
});

test('when the fresh try does no better, the kept bytes are handed back intact', async () => {
  const body = crypto.randomBytes(120_000);
  const { close, state, url } = await rangeStallServer({ body, plain: 'stall' });
  try {
    const kept = body.subarray(0, 70_000);
    const err = await downloadResumable(url, {
      backoffMs: 1, stallMs: 50, freshAfter: 2, attempts: 6,
      resumeFrom: { buf: kept, validator: '"v1"', total: body.length },
    }).catch((e) => e);
    assert.ok(err instanceof Error);
    assert.equal(state.plain, 1, 'only one fresh try per call');
    assert.ok(err.partial && err.partial.buf.equals(kept), 'the 70 000 kept bytes survive');
  } finally {
    close();
  }
});

// 25/12: 2 h 30 of ranged requests on the cache-busted address brought nothing, while requests from zero brought a few Mo.
test('ranged requests that bring nothing on the first address go to the fallback address (25/12)', async () => {
  const body = crypto.randomBytes(300_000);
  const main = await rangeStallServer({ body }); // ranged: headers then nothing
  const cache = await flakyServer({ body, cut: 1_000_000 }); // the plain address: honours Range + If-Range
  const seen = [];
  try {
    const got = await downloadResumable(main.url, {
      backoffMs: 1, stallMs: 50, fallbackAfter: 2, fallbackUrl: cache.url,
      resumeFrom: { buf: body.subarray(0, 70_000), validator: '"v1"', total: body.length },
      onAttempt: (r) => seen.push(r),
    });
    assert.ok(got.buf.equals(body), 'bytes of both addresses make the exact file');
    assert.equal(main.state.ranged, 2, 'two fruitless ranged attempts, then the fallback');
    assert.equal(main.state.plain, 0, 'never restarted from zero');
    assert.equal(cache.state.requests, 1);
    assert.deepEqual(seen.map((r) => r.via), ['main', 'main', 'fallback']);
    assert.deepEqual(seen.map((r) => r.from), [70_000, 70_000, 70_000]);
    assert.equal(seen[2].status, 206);
    assert.equal(seen[2].got, 230_000);
    assert.match(seen[0].err, /aucun octet/);
  } finally {
    main.close();
    cache.srv.close();
  }
});

test('a fallback address that serves an older copy is retired and costs no byte', async () => {
  const body = crypto.randomBytes(120_000);
  const main = await rangeStallServer({ body, plain: 'stall' });
  const old = await flakyServer({ body: crypto.randomBytes(90_000), etag: '"v0"', cut: 1_000_000 });
  // flakyServer sends no Last-Modified: a different copy that is not provably newer is never taken.
  try {
    const kept = body.subarray(0, 70_000);
    const err = await downloadResumable(main.url, {
      backoffMs: 1, stallMs: 50, fallbackAfter: 1, freshAfter: 99, attempts: 6, fallbackUrl: old.url,
      resumeFrom: { buf: kept, validator: '"v1"', total: body.length },
    }).catch((e) => e);
    assert.ok(err instanceof Error, 'the old copy is not returned as the file');
    assert.equal(old.state.requests, 1, 'asked once, then retired for the call');
    assert.ok(err.partial.buf.equals(kept), 'the kept bytes survive');
    assert.equal(err.partial.validator, '"v1"');
  } finally {
    main.close();
    old.srv.close();
  }
});

test('a fallback copy the caller declines does not end the download', async () => {
  const body = crypto.randomBytes(100_000);
  let mainHits = 0;
  // First address: two requests cut before any byte, then the whole file.
  const srv = http.createServer((req, res) => {
    mainHits++;
    if (mainHits <= 2) return res.socket.destroy();
    res.writeHead(200, { ETag: '"v1"', 'Content-Length': body.length });
    res.end(body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const stale = await flakyServer({ body: crypto.randomBytes(50_000), etag: '"disk"', cut: 1_000_000 });
  try {
    const got = await downloadResumable(`http://127.0.0.1:${srv.address().port}/f.zip`, {
      backoffMs: 1, fallbackAfter: 1, fallbackUrl: stale.url,
      acceptFallback: (res) => res.headers.get('etag') !== '"disk"',
    });
    assert.ok(got.buf && got.buf.equals(body), 'the file comes from the first address, not null, not the stale copy');
    assert.equal(stale.state.requests, 1);
  } finally {
    srv.close();
    stale.srv.close();
  }
});

test('the deadline ends a request that trickles (the stall guard alone never fires)', async () => {
  const open = new Set();
  const srv = http.createServer((req, res) => {
    open.add(res);
    res.writeHead(200, { ETag: '"v1"', 'Content-Length': 1_000_000 });
    const t = setInterval(() => res.write(Buffer.alloc(10)), 20);
    res.on('close', () => clearInterval(t));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const t0 = Date.now();
    const err = await downloadResumable(`http://127.0.0.1:${srv.address().port}/f.zip`, { backoffMs: 1, stallMs: 200, deadlineMs: 300 }).catch((e) => e);
    assert.match(err.message, /échéance/);
    assert.ok(Date.now() - t0 < 3_000, `stopped near the deadline, took ${Date.now() - t0} ms`);
    assert.ok(err.partial && err.partial.buf.length > 0, 'what trickled in is handed back');
  } finally {
    for (const r of open) r.socket?.destroy();
    srv.close();
  }
});

// 26/12: the plain address served the previous publication for six hours, so it was retired at each run and every
// ranged request went to a throwaway address the AN's cache had never seen. An address keyed to the publication is
// asked first: the first request makes the cache fetch the file (we may get nothing), the next ones are served by range.
test('an address keyed to the publication is asked first and serves the rest once the cache holds it (26/12)', async () => {
  const body = crypto.randomBytes(300_000);
  const main = await rangeStallServer({ body, plain: 'stall' }); // throwaway address: nothing, ranged or not
  const state = { requests: 0 };
  const open = new Set();
  const cache = http.createServer((req, res) => {
    open.add(res);
    state.requests++;
    const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range || '')?.[1] || 0);
    const headers = { ETag: '"v1"', 'Last-Modified': 'Fri, 25 Dec 2026 23:26:50 GMT' };
    if (start > 0) headers['Content-Range'] = `bytes ${start}-${body.length - 1}/${body.length}`;
    res.writeHead(start > 0 ? 206 : 200, { ...headers, 'Content-Length': body.length - start });
    if (state.requests === 1) return; // cache miss: it is fetching the file, the client sees headers then nothing
    res.end(body.subarray(start)); // held by the cache: served at once, by range
  });
  await new Promise((r) => cache.listen(0, '127.0.0.1', r));
  const seen = [];
  try {
    const got = await downloadResumable(main.url, {
      backoffMs: 1, stallMs: 50, fallbackAfter: 0, fallbackUrl: `http://127.0.0.1:${cache.address().port}/f.zip?v=1798241210`,
      resumeFrom: { buf: body.subarray(0, 70_000), validator: '"v1"', total: body.length, lastModified: 'Fri, 25 Dec 2026 23:26:50 GMT' },
      onAttempt: (r) => seen.push(r),
    });
    assert.ok(got.buf.equals(body), 'kept bytes + the range served by the cache make the exact file');
    assert.deepEqual(seen.map((r) => r.via), ['fallback', 'main', 'fallback'], 'keyed address first, then every other attempt');
    assert.deepEqual(seen.map((r) => r.from), [70_000, 70_000, 70_000], 'never restarted from zero');
    assert.equal(seen[2].got, 230_000);
    assert.equal(typeof seen[2].firstByteMs, 'number', 'time to the first body byte is recorded');
    assert.equal(seen[0].firstByteMs, undefined, 'no byte, no first-byte time');
  } finally {
    main.close();
    for (const r of open) r.socket?.destroy();
    cache.close();
  }
});

test('versionUrl: one address per publication, none when the date is unknown', async () => {
  const { versionUrl } = await import('../server/data/sources.mjs');
  const u = 'https://example.org/a/Scrutins.json.zip';
  assert.equal(versionUrl(u, 'Fri, 25 Dec 2026 23:26:50 GMT'), `${u}?v=1798241210`);
  assert.equal(versionUrl(u, 'Fri, 25 Dec 2026 23:26:50 GMT'), versionUrl(u, 'Fri, 25 Dec 2026 23:26:50 GMT'), 'same at every request and run');
  assert.notEqual(versionUrl(u, 'Fri, 25 Dec 2026 17:26:48 GMT'), versionUrl(u, 'Fri, 25 Dec 2026 23:26:50 GMT'));
  assert.equal(versionUrl(u, null), null);
  assert.equal(versionUrl(u, 'pas une date'), null);
});

// 26/12: one uncut request ran 578 s at 28,5 ko/s and the 12-min budget stopped it at 16,5 of 32,4 Mo, four runs in a row.
test('the download budget covers the scrutins archive at the slowest speed seen, inside its step and the poll', async () => {
  const { DOWNLOAD_DEADLINE_MS, OPEN_DATA_STEP_TIMEOUT_MS } = await import('../server/data/sources.mjs');
  const fs = await import('node:fs');
  const needed = (32_366_141 / 28_500) * 1000; // ms for the whole file at 28,5 ko/s
  assert.ok(DOWNLOAD_DEADLINE_MS >= needed + 5 * 60_000, `budget ${DOWNLOAD_DEADLINE_MS / 60_000} min < ${(needed / 60_000).toFixed(1)} min + 5 min of lead-in`);
  assert.ok(OPEN_DATA_STEP_TIMEOUT_MS >= DOWNLOAD_DEADLINE_MS + 3 * 60_000, 'the step outlives the download: bytes saved, indexes rebuilt');
  const poll = fs.readFileSync(new URL('../scripts/poll.mjs', import.meta.url), 'utf8');
  const pollTimeout = Number(/timeout: ([\d_]+),\s*\n\s*maxBuffer: 32/.exec(poll)[1].replaceAll('_', ''));
  assert.ok(pollTimeout >= OPEN_DATA_STEP_TIMEOUT_MS + 15 * 60_000, 'the poll leaves the rest of the pipeline 15 min');
  const daily = fs.readFileSync(new URL('../scripts/daily.mjs', import.meta.url), 'utf8');
  assert.match(daily, /step\('open data', 'refresh-data\.mjs', \[\], OPEN_DATA_STEP_TIMEOUT_MS\)/);
});
