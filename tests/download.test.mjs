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
