// Unit tests: an nginx load balancer needs a certificate when Cloudflare SSL is "Full"/"Full (strict)":  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-lbhttps-test-'));
const { lbHttpsProblem } = await import('../src/ops/lb.js');
const { nginxConfig } = await import('../src/lb/nginx.js');

const lb = { name: 'Backup 2', ip: '10.0.0.9' };
const zone = (ssl) => [{ zone_id: 'z', zone_name: 'cinemagickh.com', ssl, error: null }];

test('Full or Full (strict) without a certificate on the LB is refused, with the reason', () => {
  for (const ssl of ['full', 'strict']) {
    const why = lbHttpsProblem(zone(ssl), { tls_cert: '' }, lb);
    assert.match(why, /cinemagickh\.com/);
    assert.match(why, /port 443/);
    assert.match(why, /Backup 2/);
  }
});

test('Flexible, off, unknown mode, or a certificate given: fine', () => {
  assert.equal(lbHttpsProblem(zone('flexible'), {}, lb), null);
  assert.equal(lbHttpsProblem(zone('off'), {}, lb), null);
  assert.equal(lbHttpsProblem([{ zone_id: 'z', ssl: null, error: 'no token' }], {}, lb), null);
  assert.equal(lbHttpsProblem(zone('strict'), { tls_cert: '/etc/ssl/o.pem', tls_key: '/etc/ssl/o.key' }, lb), null);
});

test('with a certificate the LB listens on 443 too', () => {
  const p = { slug: 'shop', name: 'Shop', domain: 'shop.test', dns_records: '[]', health_scheme: 'http', health_port: 8080 };
  assert.doesNotMatch(nginxConfig(p, [], lb, {}), /listen 443/);
  assert.match(nginxConfig(p, [], lb, { tls_cert: '/etc/ssl/o.pem', tls_key: '/etc/ssl/o.key' }), /listen 443 ssl;[\s\S]*ssl_certificate \/etc\/ssl\/o\.pem;/);
});
