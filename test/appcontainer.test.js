import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickAppContainer, findContainerScript } from '../src/ops/appcontainer.js';

const row = (n, w, s, h) => [n, w, s, h].join('\t');

test('pickAppContainer: the web app of this folder, not its helpers or other apps', () => {
  const out = [
    row('laravel-api-queue-1', '/var/www/api_v2/docker', 'queue', '1'),
    row('laravel-api-app', '/var/www/api_v2/docker', 'app', '1'),
    row('laravel-api-scheduler-1', '/var/www/api_v2/docker', 'scheduler', '1'),
    row('laravel-api-db', '/var/www/api_v2/docker', 'db', '0'),
    row('other-app-1', '/srv/other', 'app', '1'),
  ].join('\n');
  // the deployment folder is the repo; the compose file lives in its docker/ folder
  assert.deepEqual(pickAppContainer(out, '/var/www/api_v2'), { name: 'laravel-api-app', all: ['laravel-api-app', 'laravel-api-queue-1', 'laravel-api-scheduler-1'] });
  assert.equal(pickAppContainer(out, '/var/www/api_v2/docker/').name, 'laravel-api-app');
  assert.equal(pickAppContainer(out, '/srv/other').name, 'other-app-1');
  // nothing with php in that folder, or another folder whose name only starts the same
  assert.equal(pickAppContainer(row('x-db', '/srv/shop', 'db', '0'), '/srv/shop').name, null);
  assert.equal(pickAppContainer(row('shop2-app', '/srv/shop2', 'app', '1'), '/srv/shop').name, null);
  assert.equal(pickAppContainer('', '/srv/shop').name, null);
  // a lone container with an unusual name still wins
  assert.equal(pickAppContainer(row('backend', '/srv/shop', 'backend', '1'), '/srv/shop').name, 'backend');
});

test('pickAppContainer: app folder set to Switchboard\'s own database folder', () => {
  const db = row('switchboard-db', '/opt/switchboard-db', 'db', '0');
  const app = row('hry-api-app', '/var/www/hry', 'app', '1');
  // the one app on the server with php is used; the shared database never is
  assert.equal(pickAppContainer([db, app].join('\n'), '/opt/switchboard-db').name, 'hry-api-app');
  assert.equal(pickAppContainer([db, app].join('\n'), '').name, 'hry-api-app');
  // two different apps with php: don't guess
  assert.equal(pickAppContainer([db, app, row('shop-app', '/srv/shop', 'app', '1')].join('\n'), '/opt/switchboard-db').name, null);
  // queue + app of one app is still one app
  assert.equal(pickAppContainer([db, app, row('hry-api-queue', '/var/www/hry', 'queue', '1')].join('\n'), '/opt/switchboard-db/').name, 'hry-api-app');
});

test('findContainerScript quotes the program and uses the server docker command', () => {
  const s = findContainerScript({ docker_cmd: 'sudo docker' }, 'php');
  assert.match(s, /^sudo docker ps --format/);
  assert.match(s, /sudo docker exec "\$n" sh -c 'command -v php >\/dev\/null 2>&1'/);
});

test('servicesToRecreate: app services only, never the local database or Redis', async () => {
  const { servicesToRecreate } = await import('../src/ops/appcontainer.js');
  const out = [
    'app laravel-api-app laravel-api-app:latest',
    'queue laravel-api-queue laravel-api-app:latest',
    'reverb laravel-api-reverb laravel-api-app:latest',
    'redis laravel-api-redis redis:7-alpine',
    'mysql laravel-api-db mysql:8.0',
    'cache laravel-api-cache bitnami/valkey:8',
    'nginx laravel-api-nginx nginx:alpine',
    'db other-db mariadb:11',
  ].join('\n');
  assert.deepEqual(servicesToRecreate(out, 'app', 'laravel-api-db'), ['app', 'queue', 'reverb', 'nginx']);
  // a home-built Redis image is caught by its service name
  assert.deepEqual(servicesToRecreate('redis x-redis docker-redis\napp x-app x', 'app', null), ['app']);
  // the app's own service is always kept
  assert.deepEqual(servicesToRecreate('', 'app', null), ['app']);
});
