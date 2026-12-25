// The TLS certificate of a server's connection (/api/servers: certificate, from
// sql/certificate.js), and when it counts as expiring. Shared by the dashboard
// and the alerts (notify/alerts.js), so they always agree.
//
// Only an expiry raises an alert. A self-signed certificate (SQL Server's own is one)
// and a name that does not match are amber on the dashboard, and that is all.
import { h, tipBadge, badge } from '../dom.js';

const DAY = 86_400_000;
export const CERTIFICATE_WARN_DAYS = 7;

const msLeft = (c, now) => Date.parse(c.validTo) - now;

/** 'ok' | 'warn' (expires in less than 7 days) | 'err' (expired); null when unknown. */
export function certificateLevel(c, now = Date.now()) {
    if (!c) return null;
    const left = msLeft(c, now);
    return left <= 0 ? 'err' : left < CERTIFICATE_WARN_DAYS * DAY ? 'warn' : 'ok';
}

/** "5 days", "less than a day", or from two years "29 years". */
function timeLeft(c, now) {
    const days = Math.floor(msLeft(c, now) / DAY);
    if (days < 1) return 'less than a day';
    if (days >= 730) return `${Math.floor(days / 365.25)} years`;
    return `${days} day${days === 1 ? '' : 's'}`;
}

const dateOf = (iso) => iso.slice(0, 10);

/** What happens at the expiry, and what to do about it. */
function consequence(s, c, expired) {
    const effect = s.trust_server_cert
        ? `Mostly-On ${expired ? 'still connects' : 'will still connect'}, because it is set to trust the certificate as it is, but applications that check it ${expired ? 'cannot' : 'will not be able to'}.`
        : `Mostly-On checks the certificate, so ${expired ? 'it cannot make new connections' : 'it will not be able to connect after that'}: backups and log shipping on ${s.name} ${expired ? 'fail' : 'will stop'}.`;
    const fix = c.builtIn ? 'Restart SQL Server: it makes itself a new certificate when it starts.' : 'Install a new certificate, then restart SQL Server so it is used.';
    return `${effect} ${fix}`;
}

/** The alert about a server's certificate ({ severity, message }), or null while it is fine or unknown. */
export function certificateProblem(s, c, now = Date.now()) {
    const level = certificateLevel(c, now);
    if (level !== 'warn' && level !== 'err') return null;
    const which = `The TLS certificate of ${s.name}${c.name && c.name.toLowerCase() !== s.name.toLowerCase() ? ` (${c.name})` : ''}`;
    const expired = level === 'err';
    const when = expired ? `expired on ${dateOf(c.validTo)}` : `expires in ${timeLeft(c, now)}, on ${dateOf(c.validTo)}`;
    return { severity: expired ? 'error' : 'warn', message: `${which} ${when}. ${consequence(s, c, expired)}` };
}

/** The Overview's chip for a server, only when its certificate has expired or soon will. */
export function certificateChip(s) {
    const p = certificateProblem(s, s?.certificate);
    if (!p) return null;
    return tipBadge(p.severity === 'error' ? 'certificate expired' : `certificate: ${timeLeft(s.certificate, Date.now())} left`, 'err', p.message);
}

// Each part of a server's encryption, in words: for the tooltips.
const notEncryptedHelp = (s) => `What Mostly-On and ${s.name} send each other, the login's password included, can be read on the network. To encrypt it, edit the server and tick Encrypt connection (More options).`;
const encryptedHelp = (s) =>
    s.trust_server_cert ? 'Mostly-On is set to trust the server’s certificate as it is, without checking who issued it or which name is on it.' : 'Mostly-On checks the server’s certificate each time it connects.';
const selfSignedHelp = (c) =>
    (c.builtIn ? 'SQL Server made this certificate itself when it started, because it has not been given one. That is the default.' : 'The certificate was not issued by a certificate authority.') +
    ' The connection is encrypted, but nothing proves that it is the right server that answers. To fix it, give SQL Server a certificate from an authority your clients trust.';
const nameHelp = (s, c) =>
    `Mostly-On connects to ${s.host}, and the certificate is for ${c.names.join(', ') || 'no name'}.` + (c.nameMatches ? '' : ' Clients that check the certificate do not accept it under this name.');
const validHelp = (c) => `Valid from ${dateOf(c.validFrom)} to ${dateOf(c.validTo)}. Mostly-On alerts you ${CERTIFICATE_WARN_DAYS} days before it expires.`;

/** The Servers list's one word on a server's encryption: the first of these that holds, the most pressing first. */
export function encryptionStatus(s, now = Date.now()) {
    if (!s.encrypt) return { label: 'no', kind: 'warn', help: notEncryptedHelp(s) };
    const c = s.certificate;
    if (!c) return { label: 'unknown', kind: '', help: `Mostly-On is set to encrypt the connection, but has not connected to ${s.name} since it started, so it has not seen its certificate yet.` };
    const problem = certificateProblem(s, c, now);
    if (problem) return { label: problem.severity === 'error' ? 'expired' : 'expiring soon', kind: 'err', help: problem.message };
    if (c.selfSigned) return { label: 'self-signed', kind: 'warn', help: selfSignedHelp(c) };
    if (!c.nameMatches) return { label: 'server name', kind: 'warn', help: `The name on the certificate does not match. ${nameHelp(s, c)}` };
    return { label: 'encrypted', kind: 'ok', help: `${encryptedHelp(s)} It was issued by ${c.issuer ?? 'an unnamed authority'}. ${validHelp(c)}` };
}

export function encryptionChip(s) {
    const x = encryptionStatus(s);
    return tipBadge(x.label, x.kind, x.help);
}

/** The server page's Encryption line: a chip for each part, with the details in their tooltips. */
export function encryptionCell(s) {
    const c = s.certificate;
    if (!s.encrypt) return tipBadge('not encrypted', 'warn', notEncryptedHelp(s));
    if (!c) return badge('certificate not read yet');
    const level = certificateLevel(c);
    const issuer = c.issuer ?? 'an unnamed authority';
    return h('div.chips', [
        tipBadge('encrypted', 'ok', encryptedHelp(s)),
        c.selfSigned ? tipBadge('self-signed', 'warn', selfSignedHelp(c)) : tipBadge(`issued by ${issuer}`, '', `Issued to ${c.name ?? c.names[0] ?? 'no name'} by ${issuer}.`),
        tipBadge(c.nameMatches ? 'name matches' : 'name does not match', c.nameMatches ? 'ok' : 'warn', nameHelp(s, c)),
        tipBadge(level === 'err' ? 'expired' : `${timeLeft(c, Date.now())} left`, level === 'ok' ? 'ok' : 'err', certificateProblem(s, c)?.message ?? validHelp(c)),
    ]);
}
