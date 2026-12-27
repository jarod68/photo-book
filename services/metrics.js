// @ts-check
'use strict';

// Prometheus metrics (infra-26 scrapes them; Grafana › photo-book dashboard).
// Served on their own port (METRICS_PORT, default 9464) by serve(), never on
// the public one: Traefik only routes :3000, and the network policy lets only
// Prometheus reach :9464.
//
//   photobook_http_requests_total{method,route,status}       counter
//   photobook_http_request_duration_seconds{method,route,status} histogram
//   photobook_logins_total{result,method}                     success | failure; password | code | google
//   photobook_uploads_total{result}                           files: saved | duplicate | skipped
//   photobook_albums                                          gauge, at scrape time
//   photobook_db_pool_connections{state}                      total | idle | waiting
//   + Node.js process metrics (event loop lag, heap, GC, CPU, open handles)

const http   = require('http');
const client = require('prom-client');

const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

const httpRequests = new client.Counter({
  name: 'photobook_http_requests_total',
  help: 'HTTP requests answered, by route pattern.',
  labelNames: ['method', 'route', 'status'],
  registers: [registry],
});
const httpDuration = new client.Histogram({
  name: 'photobook_http_request_duration_seconds',
  help: 'Time to answer an HTTP request, by route pattern.',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [registry],
});
const logins = new client.Counter({
  name: 'photobook_logins_total',
  help: 'Sign-in attempts: the password, the second-factor code, Google.',
  labelNames: ['result', 'method'],
  registers: [registry],
});
const uploads = new client.Counter({
  name: 'photobook_uploads_total',
  help: 'Uploaded files, by outcome.',
  labelNames: ['result'],
  registers: [registry],
});

/** @type {{ albums?: () => Promise<number>, pool?: () => any }} */
const sources = {};
new client.Gauge({
  name: 'photobook_albums',
  help: 'Albums in the photo folder.',
  registers: [registry],
  async collect() {
    if (sources.albums) this.set(await sources.albums().catch(() => 0));
  },
});
new client.Gauge({
  name: 'photobook_db_pool_connections',
  help: 'PostgreSQL pool connections, by state.',
  labelNames: ['state'],
  registers: [registry],
  collect() {
    const pool = sources.pool?.();
    if (!pool) return;
    this.set({ state: 'total' },   pool.totalCount ?? 0);
    this.set({ state: 'idle' },    pool.idleCount ?? 0);
    this.set({ state: 'waiting' }, pool.waitingCount ?? 0);
  },
});

// Static trees have one label each, whatever the file: the label set stays
// small (a label per photo would make thousands of series).
const STATIC_TREES = ['/photos', '/medium', '/previews', '/vendor', '/api'];

/**
 * The route pattern of an answered request ("/api/albums/:album"), never its
 * actual path.
 * @param {any} req
 */
function routeOf(req) {
  if (req.route?.path) {
    const p = req.route.path;
    return (req.baseUrl || '') + (typeof p === 'string' ? p : String(p));
  }
  const path = String(req.originalUrl || req.url || '').split('?')[0];
  const tree = STATIC_TREES.find((t) => path === t || path.startsWith(t + '/'));
  if (tree === '/api') return '/api (no route)';
  return tree ?? 'static';
}

/** Express middleware: times every request. */
function middleware() {
  return (/** @type {any} */ req, /** @type {any} */ res, /** @type {() => void} */ next) => {
    const end = httpDuration.startTimer();
    res.on('finish', () => {
      const labels = { method: req.method, route: routeOf(req), status: String(res.statusCode) };
      httpRequests.inc(labels);
      end(labels);
    });
    next();
  };
}

/**
 * @param {boolean} ok
 * @param {'password' | 'code' | 'google'} method
 */
function login(ok, method) { logins.inc({ result: ok ? 'success' : 'failure', method }); }

/** @param {{ saved?: number, duplicate?: number, skipped?: number }} counts */
function uploaded(counts) {
  for (const [result, n] of Object.entries(counts)) if (n) uploads.inc({ result }, n);
}

/** Where the scrape-time gauges read from (set once at start-up). */
function setSources(/** @type {typeof sources} */ s) { Object.assign(sources, s); }

/** The metrics in Prometheus' text format. */
async function render() { return registry.metrics(); }

/**
 * A tiny HTTP server for GET /metrics, on its own port.
 * @param {number} port
 */
function serve(port) {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'GET' || req.url !== '/metrics') { res.writeHead(404).end(); return; }
    try {
      const body = await render();
      res.writeHead(200, { 'Content-Type': registry.contentType }).end(body);
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  });
  server.listen(port);
  return server;
}

module.exports = { middleware, routeOf, login, uploaded, setSources, render, serve, registry };
