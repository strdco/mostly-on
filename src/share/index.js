// The shared backup folder, whichever way the controller reaches it
// (SHARE_ACCESS): 'sql' through the SQL Servers' helper procedures, or
// 'filesystem' mounted in the controller. The engine uses only this module;
// nothing outside src/share/ touches the shared folder with node:fs.
//
//   ensureDir(server, relDir)       create <folder>/<type> before `server` writes there
//   isFree(server, relPath)         no file of that name yet
//   exists(file, { prefer })        true | false | 'unknown' (nobody could check)
//   visibleFrom(file, servers)      [{ serverId, name, visible: true|false|null }]
//   remove(file)                    'deleted' | 'missing' | 'postponed'
//   list(relDir, { databaseId })    file names, or null if they cannot be read
//   spaceSupported()                whether the share's free space can be read
import { shareAccess } from '../engine/context.js';
import * as fsShare from './filesystem.js';
import * as sqlShare from './sql.js';

const impl = () => (shareAccess() === 'sql' ? sqlShare : fsShare);

export const ensureDir = (server, relDir) => impl().ensureDir(server, relDir);
export const isFree = (server, relPath) => impl().isFree(server, relPath);
export const exists = (file, opts = {}) => impl().exists(file, opts);
export const visibleFrom = (file, servers = []) => impl().visibleFrom(file, servers);
export const remove = (file) => impl().remove(file);
export const list = (relDir, opts = {}) => impl().list(relDir, opts);
export const spaceSupported = () => impl().spaceSupported;
