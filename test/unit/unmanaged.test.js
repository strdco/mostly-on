// When a database Mostly-On does not manage counts as missing backups
// (public/views/unmanaged.js): from msdb, whichever tool took them, against
// fixed limits (8 days for FULL/DIFF, 25 hours for LOG in FULL recovery),
// unless a person marked it "Does not need backup".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unmanagedHealth, unmanagedNotApplicable, backupsNotNeeded } from '../../public/views/unmanaged.js';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const hoursAgo = (h) => ({ backup_finish: new Date(NOW - h * 3_600_000).toISOString(), device: '/backup/x' });
const daysAgo = (d) => hoursAgo(d * 24);
const db = (over = {}) => ({ name: 'Sales', recovery_model: 'SIMPLE', has_log_chain: false, read_only: false, backups_checked_at: new Date(NOW).toISOString(), latest: {}, ...over });

test('msdb not read yet: nothing to say', () => {
    assert.equal(unmanagedHealth(db({ backups_checked_at: null }), NOW), null);
});

test('never backed up: red "never backed up", no reason line', () => {
    const x = unmanagedHealth(db(), NOW);
    assert.equal(x.kind, 'err');
    assert.equal(x.label, 'never backed up');
    assert.deepEqual(x.reasons, []);
});

test('a recent FULL: fine', () => {
    assert.equal(unmanagedHealth(db({ latest: { FULL: daysAgo(2) } }), NOW), null);
});

test('an old FULL but a recent DIFF: fine', () => {
    assert.equal(unmanagedHealth(db({ latest: { FULL: daysAgo(20), DIFF: daysAgo(1) } }), NOW), null);
});

test('no FULL or DIFF in 8 days: amber "no backups"', () => {
    assert.equal(unmanagedHealth(db({ latest: { FULL: daysAgo(7.9) } }), NOW), null);
    const x = unmanagedHealth(db({ latest: { FULL: daysAgo(8.1) } }), NOW);
    assert.equal(x.kind, 'warn');
    assert.equal(x.label, 'no backups');
});

test('a read-only database needs only one backup', () => {
    assert.equal(unmanagedHealth(db({ read_only: true, latest: { FULL: daysAgo(400) } }), NOW), null);
    assert.equal(unmanagedHealth(db({ read_only: true }), NOW).kind, 'err');
});

test('FULL recovery, log chain started, no LOG backup in 25 hours: amber "no log backups"', () => {
    const full = { recovery_model: 'FULL', has_log_chain: true };
    assert.equal(unmanagedHealth(db({ ...full, latest: { FULL: daysAgo(1), LOG: hoursAgo(24) } }), NOW), null);
    const x = unmanagedHealth(db({ ...full, latest: { FULL: daysAgo(1), LOG: hoursAgo(26) } }), NOW);
    assert.equal(x.kind, 'warn');
    assert.equal(x.label, 'no log backups');
});

test('FULL recovery, never a LOG backup: counted from the newest FULL', () => {
    const full = { recovery_model: 'FULL', has_log_chain: true };
    assert.equal(unmanagedHealth(db({ ...full, latest: { FULL: hoursAgo(2) } }), NOW), null);
    const x = unmanagedHealth(db({ ...full, latest: { FULL: daysAgo(2) } }), NOW);
    assert.equal(x.label, 'no log backups');
    assert.match(x.reasons[0], /no log backup yet/);
});

test('both missing: "no backups", with both reasons', () => {
    const x = unmanagedHealth(db({ recovery_model: 'FULL', has_log_chain: true, latest: { FULL: daysAgo(10), LOG: daysAgo(10) } }), NOW);
    assert.equal(x.kind, 'warn');
    assert.equal(x.label, 'no backups');
    assert.equal(x.reasons.length, 2);
});

test('no log chain yet (never a FULL), SIMPLE recovery, or master: no LOG check', () => {
    // FULL recovery without a FULL backup behaves like SIMPLE: the log does not grow.
    assert.equal(unmanagedHealth(db({ recovery_model: 'FULL', has_log_chain: false, latest: { FULL: daysAgo(2) } }), NOW), null);
    assert.equal(unmanagedHealth(db({ recovery_model: 'SIMPLE', latest: { FULL: daysAgo(2) } }), NOW), null);
    assert.equal(unmanagedHealth(db({ name: 'master', recovery_model: 'FULL', has_log_chain: true, latest: { FULL: daysAgo(2) } }), NOW), null);
});

test('which backup types do not apply', () => {
    assert.equal(unmanagedNotApplicable(db({ recovery_model: 'SIMPLE' }), 'LOG') !== null, true);
    assert.equal(unmanagedNotApplicable(db({ recovery_model: 'SIMPLE' }), 'DIFF'), null);
    assert.equal(unmanagedNotApplicable(db({ recovery_model: 'BULK_LOGGED' }), 'LOG'), null);
    assert.notEqual(unmanagedNotApplicable(db({ name: 'master' }), 'DIFF'), null);
    assert.equal(unmanagedNotApplicable(db({ name: 'master' }), 'FULL'), null);
});

// "Does not need backup" (the person's mark, from /api/discovered).
const mark = (reason, note = null) => ({ backups_not_needed: { reason, note, created_at: new Date(NOW).toISOString(), created_by: 'daniel' } });

test('marked as recreatable: no "never backed up" or "no backups"', () => {
    assert.equal(unmanagedHealth(db(mark('recreatable')), NOW), null);
    assert.equal(unmanagedHealth(db({ ...mark('recreatable'), latest: { FULL: daysAgo(30) } }), NOW), null);
    assert.equal(backupsNotNeeded(db(mark('recreatable'))).reason, 'recreatable');
});

test('marked while read-only: quiet while it stays read-only', () => {
    assert.equal(unmanagedHealth(db({ ...mark('read_only'), read_only: true }), NOW), null);
    assert.equal(backupsNotNeeded(db({ ...mark('read_only'), read_only: true })).reason, 'read_only');
});

test('marked while read-only, writable now: the mark lapses and says why the warning is back', () => {
    const never = unmanagedHealth(db(mark('read_only')), NOW);
    assert.equal(backupsNotNeeded(db(mark('read_only'))), null);
    assert.equal(never.label, 'never backed up');
    assert.equal(never.backupsMissing, true);
    assert.deepEqual(never.reasons, ['marked as backed up while it was read-only, but it is writable now']);

    const old = unmanagedHealth(db({ ...mark('read_only'), latest: { FULL: daysAgo(900) } }), NOW);
    assert.equal(old.label, 'no backups');
    assert.equal(old.reasons.length, 2);
    assert.match(old.reasons[1], /writable now/);
});

test('marked, but its log keeps growing: still "no log backups", which marking cannot quiet', () => {
    const x = unmanagedHealth(db({ ...mark('recreatable'), recovery_model: 'FULL', has_log_chain: true, latest: { FULL: daysAgo(30) } }), NOW);
    assert.equal(x.label, 'no log backups');
    assert.equal(x.backupsMissing, false);
});

test('backupsMissing: whether marking would quiet the chip', () => {
    assert.equal(unmanagedHealth(db(), NOW).backupsMissing, true);
    assert.equal(unmanagedHealth(db({ latest: { FULL: daysAgo(10) } }), NOW).backupsMissing, true);
    assert.equal(unmanagedHealth(db({ recovery_model: 'FULL', has_log_chain: true, latest: { FULL: daysAgo(2) } }), NOW).backupsMissing, false);
    assert.equal(backupsNotNeeded(db()), null);
});
