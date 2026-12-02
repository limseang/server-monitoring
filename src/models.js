import { all, get } from './db.js';

export function parseJSON(s, fallback = null) {
  if (!s) return fallback;
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}

export const getServer = (id) => get('SELECT * FROM servers WHERE id = ?', id);
export const getProject = (id) => get('SELECT * FROM projects WHERE id = ?', id);

const DEP_SQL = `SELECT d.*, s.name AS server_name, s.ip AS server_ip, s.ipv6 AS server_ipv6, s.private_ip AS server_private_ip, s.status AS server_status, s.env AS server_env
  FROM deployments d JOIN servers s ON s.id = d.server_id`;

export const deploymentsOf = (projectId) => all(`${DEP_SQL} WHERE d.project_id = ? ORDER BY d.priority, d.id`, projectId);
export const deploymentsOnServer = (serverId) => all(`${DEP_SQL} WHERE d.server_id = ? ORDER BY d.id`, serverId);
export const getDeployment = (id) => get(`${DEP_SQL} WHERE d.id = ?`, id);

/**
 * Why this server must not get visitors, or null: the project uses a shared database server but this
 * server's app was never pointed at it, so it still reads and writes its own (old) database container.
 */
export function sharedDbProblem(project, dep) {
  if (!project?.db_server_id || !dep || dep.db_type === 'none' || dep.shared_db_at) return null;
  return `${dep.server_name} is not on the shared database yet — its app still uses its own database container, so visitors would see old data. Use "Join shared database" on its card first.`;
}

/** Strip secrets before sending to the browser. */
export function serverPublic(s) {
  if (!s) return null;
  const { ssh_key, ssh_passphrase, ssh_password, metrics, ...rest } = s;
  return {
    ...rest,
    has_key: !!ssh_key,
    has_passphrase: !!ssh_passphrase,
    has_password: !!ssh_password,
    metrics: parseJSON(metrics),
    ssh_guard: parseJSON(s.ssh_guard, null),
    tools: parseJSON(s.tools, null),
  };
}

export function deploymentPublic(d, project) {
  const { db_password, health_detail, ...rest } = d;
  return {
    ...rest,
    has_db_password: !!db_password,
    health_detail: parseJSON(health_detail),
    proxy_state: parseJSON(rest.proxy_state),
    is_active: project ? project.active_deployment_id === d.id : undefined,
  };
}

export function projectPublic(p) {
  if (!p) return null;
  const shared = parseJSON(p.shared_db);
  if (shared) delete shared.password; // never sent to the browser
  return {
    ...p,
    dns_records: parseJSON(p.dns_records, []),
    dns_state: parseJSON(p.dns_state),
    ssl_state: parseJSON(p.ssl_state),
    lb_config: parseJSON(p.lb_config, {}),
    lb_state: parseJSON(p.lb_state, {}),
    shared_db: shared,
    db_access: parseJSON(p.db_access, null),
    proxy: parseJSON(p.proxy, null),
  };
}

/* ------------------------------------------------------------------ server environments */
export const SERVER_ENVS = {
  production: 'Production',
  staging: 'Staging',
  development: 'Development',
  flex: 'Flexible',
};
export const envLabel = (env) => SERVER_ENVS[env] || SERVER_ENVS.flex;
const isTestEnv = (env) => env === 'staging' || env === 'development';

/** Can a production project's live traffic go to a server of this environment (switch / auto-failover)? */
export const servesProduction = (serverEnv) => !isTestEnv(serverEnv);

/**
 * Does this project belong on a server of this environment? Returns a warning or null.
 * Production project → production or flexible servers only. Staging/preview copy → keep it off production servers.
 */
export function envMismatch(project, serverName, serverEnv) {
  if (!project) return null;
  const prod = (project.env || 'production') === 'production';
  if (prod && !servesProduction(serverEnv)) return `${serverName} is a ${envLabel(serverEnv)} server — it is not meant to serve the live ${project.name} site.`;
  if (!prod && serverEnv === 'production') return `${serverName} is a Production server — keep ${project.env} copies like ${project.name} off it.`;
  return null;
}
