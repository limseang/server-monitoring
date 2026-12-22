// Unit tests for switching while a project has a shared database server but its apps don't use it:  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-shareddb-test-'));
const { insert, update } = await import('../src/db.js');
const { getProject, getDeployment, deploymentPublic, sharedDbProblem, switchNeedsCopy } = await import('../src/models.js');

const at = new Date().toISOString();
const srv = (name, ip) => insert('servers', { name, ip, ssh_user: 'root', auth_type: 'key', created_at: at });
const [a, b, c] = [srv('live', '10.0.0.1'), srv('standby', '10.0.0.2'), srv('db', '10.0.0.9')];
const dbs = insert('db_servers', { server_id: c, engine: 'mysql', dir: '/opt/db', container: 'db', port: 3306, bind_ip: '10.0.0.9', root_password: 'x', status: 'ready', created_at: at });
const pid = insert('projects', { name: 'Shop', slug: 'shop', dns_records: '[]', db_server_id: dbs, created_at: at });
const dep = (server_id, extra) => insert('deployments', { project_id: pid, server_id, db_type: 'mysql', db_container: 'db', created_at: at, ...extra });
const live = dep(a, { shared_db_at: at });
const standby = dep(b, {});
update('projects', pid, { active_deployment_id: live });

const problem = (liveRow, standbyRow, opts) => {
  const servers = [liveRow && { deployment_id: live, ...liveRow }, standbyRow && { deployment_id: standby, ...standbyRow }].filter(Boolean);
  update('projects', pid, { shared_db: JSON.stringify({ host: '10.0.0.9', check: { at, servers } }) });
  return sharedDbProblem(getProject(pid), getDeployment(standby), opts);
};
const OWN = { state: 'wrong', db: 'mysql', redis: '10.0.0.9' };
const JOINED = { state: 'ok', db: '10.0.0.9', redis: '10.0.0.9' };
const copy = { copyDb: true };

test('both apps on their own database: switch allowed only with a database copy', () => {
  assert.equal(problem(OWN, OWN, copy), null);
  assert.match(problem(OWN, OWN), /must be copied/);
  assert.equal(deploymentPublic(getDeployment(standby), getProject(pid)).switch_needs_copy, true);
  assert.equal(switchNeedsCopy(getProject(pid), getDeployment(live)), false);
});

test('live app on the shared database, or not known: still refused, even with a copy', () => {
  for (const row of [JOINED, { state: 'unknown', db: '' }, null]) assert.match(problem(row, OWN, copy), /not on the shared database/);
  // Only Redis is elsewhere: the live data IS in the shared database.
  assert.match(problem({ state: 'wrong', db: '10.0.0.9', redis: 'redis' }, OWN, copy), /not on the shared database/);
  assert.match(problem(OWN, { state: 'unknown', db: '' }, copy), /not on the shared database/);
});

test('no shared database server: nothing to refuse', () => {
  assert.equal(sharedDbProblem({ ...getProject(pid), db_server_id: null }, getDeployment(standby)), null);
});
