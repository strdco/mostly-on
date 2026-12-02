// Is each SQL Server on the latest patch? Once a day, reads which builds
// Microsoft has published from the SQL Server container images on
// mcr.microsoft.com: the tag names give the level (2022-CU27-GDR2), each
// image's com.microsoft.version label its build (16.0.4315.2), and the
// {year}-latest tag the newest level. Linux and Windows share build numbers.
//
// Best effort: without internet access nothing is shown, and nothing is
// logged above debug level. Data older than a week is not shown either.
import * as builds from '../store/repos/sql-builds.js';
import { nowIso } from '../store/db.js';
import { majorOf, majorOfYear, yearOf, isSupported } from '../sqlversion.js';
import { log } from '../log.js';

const MCR = 'https://mcr.microsoft.com';
const DAY_MS = 86400_000;
const STALE_MS = 7 * DAY_MS;
const TICK_MS = 60 * 60_000;
const FIRST_MS = 60_000;
const TIMEOUT_MS = 15_000;
const CONCURRENCY = 4;
const MANIFEST_TYPES = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

let timer = null;
let running = false;
let cache = null; // { succeededAt, byMajor: Map<major, { levels: [...sorted by build], latest }> }

/**
 * A tag's level, or null for tags that are not a released level (previews, CTPs,
 * RCs, -latest, versions before 2019): '2022-CU27-GDR2-ubuntu-22.04' → { major: 16, cu: 27, gdr: 2 }.
 */
export function parseTag(name) {
    const m = /^(\d{4})-(?:RTM-)?(?:CU(\d+)|RTM)(?:-GDR(\d+))?(?:-ubuntu(?:-[\d.]+)?)?$/.exec(name);
    if (!m) return null;
    const major = majorOfYear(m[1]);
    if (!isSupported(major)) return null;
    return { major, cu: m[2] ? Number(m[2]) : 0, gdr: m[3] ? Number(m[3]) : 0 };
}

/** Compares two builds part by part: < 0, 0 or > 0. */
export function compareBuilds(a, b) {
    const pa = String(a).split('.').map(Number);
    const pb = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] || 0) - (pb[i] || 0);
        if (d) return d;
    }
    return 0;
}

const isBuild = (v) => /^\d+\.\d+\.\d+\.\d+$/.test(String(v ?? ''));
const levelLabel = (l) => `${l.cu ? `CU${l.cu}` : 'RTM'}${l.gdr ? `+GDR${l.gdr}` : ''}`;

function load() {
    if (cache) return cache;
    const byMajor = new Map();
    for (const row of builds.all()) {
        if (!byMajor.has(row.major)) byMajor.set(row.major, { levels: [], latest: null });
        byMajor.get(row.major).levels.push(row);
    }
    for (const v of byMajor.values()) v.levels.sort((a, b) => compareBuilds(a.build, b.build));
    for (const l of builds.latest()) {
        const v = byMajor.get(l.major);
        if (v) v.latest = v.levels.find((x) => x.cu === l.cu && x.gdr === l.gdr) ?? null;
    }
    cache = { succeededAt: builds.succeededAt(), byMajor };
    return cache;
}

/** Forget what was read from the catalog (after a check, and in tests). */
export function reload() {
    cache = null;
}

/**
 * How up to date a server is, for its chip, or null when there is nothing to show
 * (no recent data, an unsupported version, or a build Mostly-On cannot place).
 * { color: 'ok' | 'warn' | 'err', label: 'CU25', tip: 'CU25 (upgrade to CU25+GDR2 or CU28)', year: '2022' }
 *   err:  a newer GDR exists for the server's CU
 *   warn: it has the newest GDR for its CU, but a newer CU exists
 *   ok:   it has the latest build of its major version
 */
export function statusFor(productVersion, { now = Date.now() } = {}) {
    if (!isBuild(productVersion)) return null;
    const { succeededAt, byMajor } = load();
    if (!succeededAt || now - Date.parse(succeededAt) > STALE_MS) return null;
    const major = majorOf(productVersion);
    const v = byMajor.get(major);
    if (!v?.latest) return null;

    // The server's level: its build exactly, or the newest known build below it on a CU
    // (a GDR published for Windows only). Builds on the GDR-only branch (RTM plus
    // GDRs, no CU) are left out: the images do not follow that branch.
    const exact = v.levels.find((l) => compareBuilds(l.build, productVersion) === 0);
    const below = v.levels.filter((l) => compareBuilds(l.build, productVersion) < 0).at(-1);
    const level = exact ? (exact.cu || !exact.gdr ? exact : null) : below?.cu ? below : null;
    if (!level) return null;
    const label = exact ? levelLabel(level) : `CU${level.cu}+GDR`;
    const year = yearOf(major);

    if (compareBuilds(productVersion, v.latest.build) >= 0) return { color: 'ok', label, tip: `${label} (latest)`, year };
    const newestOnCu = v.levels.filter((l) => l.cu === level.cu).at(-1);
    const latestLabel = levelLabel(v.latest);
    if (level.cu && compareBuilds(newestOnCu.build, productVersion) > 0) {
        const targets = newestOnCu === v.latest ? latestLabel : `${levelLabel(newestOnCu)} or ${latestLabel}`;
        return { color: 'err', label, tip: `${label} (upgrade to ${targets})`, year };
    }
    return { color: 'warn', label, tip: `${label} (upgrade to ${latestLabel})`, year };
}

async function getJson(fetchFn, url, accept = 'application/json') {
    const res = await fetchFn(url, { headers: { Accept: accept }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.json();
}

/** The com.microsoft.version label of the image with this digest (amd64 if it is multi-platform). */
async function buildOf(fetchFn, base, digest) {
    const repo = `${base}/v2/mssql/server`;
    let manifest = await getJson(fetchFn, `${repo}/manifests/${digest}`, MANIFEST_TYPES);
    if (manifest.manifests) {
        const one = manifest.manifests.find((m) => m.platform?.os === 'linux' && m.platform?.architecture === 'amd64') ?? manifest.manifests[0];
        if (!one) throw new Error(`No image in ${digest}`);
        manifest = await getJson(fetchFn, `${repo}/manifests/${one.digest}`, MANIFEST_TYPES);
    }
    const config = await getJson(fetchFn, `${repo}/blobs/${manifest.config?.digest}`);
    return config?.config?.Labels?.['com.microsoft.version'];
}

/**
 * Reads the published levels: the tag list, then the build of each level not
 * known yet. Succeeds when the newest level of every major version is known.
 */
export async function check({ base = MCR, fetchFn = fetch } = {}) {
    const tags = await getJson(fetchFn, `${base}/api/v1/catalog/mssql/server/tags?reg=mar`);
    if (!Array.isArray(tags)) throw new Error('Unexpected tag list');

    const levels = new Map(); // 'major/cu/gdr' → { major, cu, gdr, digest }
    const byDigest = new Map(); // digest → level
    const latestDigest = new Map(); // major → digest of {year}-latest
    for (const t of tags) {
        if (typeof t?.name !== 'string' || typeof t.digest !== 'string') continue;
        const year = /^(\d{4})-latest$/.exec(t.name)?.[1];
        if (year && isSupported(majorOfYear(year))) latestDigest.set(majorOfYear(year), t.digest);
        const l = parseTag(t.name);
        if (!l) continue;
        const key = `${l.major}/${l.cu}/${l.gdr}`;
        if (!levels.has(key)) levels.set(key, { ...l, digest: t.digest });
        byDigest.set(t.digest, levels.get(key));
    }

    const todo = [...levels.values()].filter((l) => !builds.has(l.major, l.cu, l.gdr));
    const wanted = todo.length;
    const failed = [];
    const worker = async () => {
        for (let l = todo.shift(); l; l = todo.shift()) {
            try {
                const build = await buildOf(fetchFn, base, l.digest);
                if (!isBuild(build) || majorOf(build) !== l.major) throw new Error(`Unexpected version label ${JSON.stringify(build)}`);
                builds.add({ ...l, build });
            } catch (err) {
                failed.push(l);
                log.debug('Could not read a SQL Server build from mcr.microsoft.com', { level: levelLabel(l), major: l.major, err });
            }
        }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));

    let complete = latestDigest.size > 0;
    for (const [major, digest] of latestDigest) {
        const l = byDigest.get(digest);
        if (l && builds.has(major, l.cu, l.gdr)) builds.setLatest(major, l.cu, l.gdr);
        else complete = false;
    }
    if (complete) builds.setSucceededAt(nowIso());
    reload();
    return { added: wanted - failed.length, failed: failed.length, complete };
}

export function start() {
    const loop = async () => {
        if (!running) {
            running = true;
            try {
                const last = Date.parse(builds.succeededAt() ?? '') || 0;
                if (Date.now() - last >= DAY_MS) await check();
            } catch (err) {
                log.debug('Could not read SQL Server builds from mcr.microsoft.com', { err });
            } finally {
                running = false;
            }
        }
        timer = setTimeout(loop, TICK_MS);
        timer.unref?.();
    };
    timer = setTimeout(loop, FIRST_MS);
    timer.unref?.();
}

export function stop() {
    clearTimeout(timer);
}
