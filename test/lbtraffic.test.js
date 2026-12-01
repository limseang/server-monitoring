// Unit tests for load balancer traffic (the LB's own nginx log, split by backend server):  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-lbtraffic-test-'));
const { insert, run } = await import('../src/db.js');
const { nginxConfig, lbLogPath } = await import('../src/lb/nginx.js');
const { upstreamOf, aggregateLb, lbTrafficSummary, parseLbEntry } = await import('../src/ops/traffic.js');

const project = { id: 1, slug: 'shop', name: 'Shop', domain: 'shop.test', dns_records: '[]', health_scheme: 'http', health_port: 8080 };
const members = [
  { id: 1, server_id: 11, server_name: 'web-a', server_ip: '10.0.0.1', lb_state: 'active', health: 'up', lb_weight: 1 },
  { id: 2, server_id: 12, server_name: 'web-b', server_ip: '10.0.0.2', lb_state: 'active', health: 'up', lb_weight: 1 },
];
const now = new Date();
const stamp = (() => {
  const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p = (n) => String(n).padStart(2, '0');
  return `${p(now.getUTCDate())}/${M[now.getUTCMonth()]}/${now.getUTCFullYear()}:${p(now.getUTCHours())}:${p(now.getUTCMinutes())}:00 +0000`;
})();
const line = (status, up, ua = 'curl/8') => `1.2.3.4 - - [${stamp}] "GET /x HTTP/1.1" ${status} 10 "-" "${ua}" rt=0.020 up=${up}`;

test('nginx config writes the LB log of this project with the answering server', () => {
  const conf = nginxConfig(project, members, { ip: '10.0.0.9' }, {});
  assert.equal(lbLogPath(project), '/var/log/nginx/switchboard-shop.access.log');
  assert.match(conf, /log_format sb_shop_lb '.*rt=\$request_time host=\$host up=\$upstream_addr';/);
  assert.match(conf, /server_name shop\.test;\n {4}access_log \/var\/log\/nginx\/switchboard-shop\.access\.log sb_shop_lb;/);
});

test('upstreamOf takes the server that answered (last one after retries)', () => {
  assert.equal(upstreamOf(line(200, '10.0.0.1:8080')), '10.0.0.1:8080');
  assert.equal(upstreamOf(line(200, '10.0.0.1:8080, 10.0.0.2:8080')), '10.0.0.2:8080');
  assert.equal(upstreamOf(line(200, '10.0.0.1:8080 : 10.0.0.2:8080')), '10.0.0.2:8080');
  assert.equal(upstreamOf(line(502, '-')), '-');
  assert.equal(upstreamOf('no upstream field'), '-');
});

test('LB traffic is counted per backend server and named', () => {
  insert('projects', { id: 1, name: 'Shop', slug: 'shop', created_at: now.toISOString() });
  const rows = aggregateLb([
    line(200, '10.0.0.1:8080'),
    line(200, '10.0.0.1:8080'),
    line(500, '10.0.0.1:8080'),
    line(200, '10.0.0.2:8080'),
    line(502, '-'),
    line(200, '10.0.0.2:8080', 'Switchboard-HealthCheck/1'), // own health checks don't count
  ]);
  for (const b of rows) {
    run('INSERT INTO lb_traffic (project_id, minute, upstream, req, s2, s3, s4, s5, rt_sum, rt_n) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)', b.minute, b.upstream, b.req, b.s2, b.s3, b.s4, b.s5, b.rt_sum, b.rt_n);
  }
  const s = lbTrafficSummary(1, 60, members);
  assert.equal(s.total.req, 5);
  assert.equal(s.total.s5, 2);
  const a = s.servers.find((x) => x.server_name === 'web-a');
  const b = s.servers.find((x) => x.server_name === 'web-b');
  assert.equal(a.req, 3);
  assert.equal(a.s5, 1);
  assert.equal(a.share, 60);
  assert.equal(b.req, 1);
  assert.equal(s.servers.find((x) => x.upstream === '-').server_name, 'answered by the load balancer');
  assert.equal(s.avg_ms, 20);
});

test('parseLbEntry gives every detail of one request for the log explorer', () => {
  const l = '9.9.9.9 - - [01/Dec/2026:17:05:09 +0700] "POST /api/login?next=%2F HTTP/2.0" 422 51 "https://shop.test/" "Mozilla/5.0 (X)" rt=0.153 host=api.shop.test up=10.0.0.2:8080';
  const e = parseLbEntry(l, members);
  assert.deepEqual(
    { t: e.t, ip: e.ip, method: e.method, path: e.path, status: e.status, ms: e.ms, host: e.host, server: e.server_name, ref: e.referer, ua: e.ua },
    { t: '2026-12-01T10:05:09.000Z', ip: '9.9.9.9', method: 'POST', path: '/api/login?next=%2F', status: 422, ms: 153, host: 'api.shop.test', server: 'web-b', ref: 'https://shop.test/', ua: 'Mozilla/5.0 (X)' },
  );
  assert.equal(parseLbEntry(line(502, '-'), members).server_name, 'load balancer');
  assert.equal(parseLbEntry('garbage', members), null);
});
