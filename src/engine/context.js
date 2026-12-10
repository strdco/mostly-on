// Process-wide configuration shared by engine modules (set once in main.js).
let cfg = null;

export function setEngineConfig(c) {
    cfg = c;
}

export function engineConfig() {
    if (!cfg) throw new Error('Engine configuration not set');
    return cfg;
}

/**
 * How the shared backup folder is reached: 'sql' (helper procedures on the SQL
 * Servers) or 'filesystem' (mounted in the controller). A configuration
 * without the setting (tests) means 'filesystem', the default.
 */
export function shareAccess() {
    return cfg?.shareAccess === 'sql' ? 'sql' : 'filesystem';
}

/** Path translation options for the controller namespace. */
export function pathOpts(from, to) {
    return { from, to, controllerRoot: engineConfig().backupRoot };
}
