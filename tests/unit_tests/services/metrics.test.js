// Prometheus metrics: route patterns as labels (never real paths), counters,
// the scrape-time gauges and the separate /metrics server.
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'module';
import request from 'supertest';

const require = createRequire(import.meta.url);
const metrics = require('../../../services/metrics.js');
const { app } = await import('../../../server.js');

/** The value of one sample line, or undefined. */
async function sample(name, labels = '') {
  const text = await metrics.render();
  const line = text.split('\n').find((l) => l.startsWith(name + (labels ? `{${labels}}` : ' ')));
  return line === undefined ? undefined : Number(line.split(' ').pop());
}

describe('routeOf', () => {
  it('uses the Express route pattern, with the router base', () => {
    expect(metrics.routeOf({ baseUrl: '/api/albums', route: { path: '/:album' } })).toBe('/api/albums/:album');
    expect(metrics.routeOf({ baseUrl: '', route: { path: '/api/health' } })).toBe('/api/health');
  });

  it('puts every file of a static tree under one label', () => {
    expect(metrics.routeOf({ originalUrl: '/photos/Rome/IMG_1.jpg?v=3' })).toBe('/photos');
    expect(metrics.routeOf({ originalUrl: '/medium/Rome/IMG_1.jpg' })).toBe('/medium');
    expect(metrics.routeOf({ originalUrl: '/style.css' })).toBe('static');
    expect(metrics.routeOf({ originalUrl: '/api/nope' })).toBe('/api (no route)');
  });
});

describe('HTTP requests', () => {
  it('counts and times answered requests by route pattern and status', async () => {
    const labels = 'method="GET",route="/version.json",status="200"';
    const before = (await sample('photobook_http_requests_total', labels)) ?? 0;
    await request(app).get('/version.json').expect(200);
    expect(await sample('photobook_http_requests_total', labels)).toBe(before + 1);
    expect(await sample('photobook_http_request_duration_seconds_count', labels)).toBeGreaterThanOrEqual(1);
  });

  it("never labels with the requested path (a photo's name)", async () => {
    await request(app).get('/photos/Some%20album/secret-name.jpg');
    expect(await metrics.render()).not.toContain('secret-name');
  });
});

describe('logins and uploads', () => {
  it('counts successes and failures, by method', async () => {
    const okL = 'result="success",method="password"', koL = 'result="failure",method="code"';
    const ok = (await sample('photobook_logins_total', okL)) ?? 0;
    const ko = (await sample('photobook_logins_total', koL)) ?? 0;
    metrics.login(true, 'password'); metrics.login(false, 'code'); metrics.login(false, 'code');
    expect(await sample('photobook_logins_total', okL)).toBe(ok + 1);
    expect(await sample('photobook_logins_total', koL)).toBe(ko + 2);
  });

  it('counts uploaded files by outcome, skipping zeros', async () => {
    const saved = (await sample('photobook_uploads_total', 'result="saved"')) ?? 0;
    metrics.uploaded({ saved: 3, duplicate: 0, skipped: 1 });
    expect(await sample('photobook_uploads_total', 'result="saved"')).toBe(saved + 3);
    expect(await sample('photobook_uploads_total', 'result="skipped"')).toBeGreaterThanOrEqual(1);
  });
});

describe('scrape-time gauges', () => {
  beforeEach(() => metrics.setSources({ albums: undefined, pool: undefined }));

  it('reads the album count and the pool state when scraped', async () => {
    metrics.setSources({
      albums: async () => 7,
      pool: () => ({ totalCount: 4, idleCount: 3, waitingCount: 0 }),
    });
    expect(await sample('photobook_albums')).toBe(7);
    expect(await sample('photobook_db_pool_connections', 'state="total"')).toBe(4);
    expect(await sample('photobook_db_pool_connections', 'state="idle"')).toBe(3);
  });

  it('survives a failing album count', async () => {
    metrics.setSources({ albums: async () => { throw new Error('EACCES'); } });
    expect(await sample('photobook_albums')).toBe(0);
  });
});

describe('the /metrics server', () => {
  const server = metrics.serve(0);
  afterAll(() => new Promise((done) => server.close(done)));

  it('serves the text format on GET /metrics, and nothing else', async () => {
    await new Promise((r) => server.listening ? r() : server.once('listening', r));
    const res = await request(server).get('/metrics').expect(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.text).toContain('photobook_http_requests_total');
    expect(res.text).toContain('nodejs_eventloop_lag_seconds');
    await request(server).get('/').expect(404);
    await request(server).post('/metrics').expect(404);
  });
});
