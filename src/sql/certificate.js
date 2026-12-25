// The TLS certificate each SQL Server presents. Read from the connections
// Mostly-On makes anyway (sql/pool.js), so there is nothing extra to connect,
// schedule or configure. SQL Server reads its certificate when it starts, which
// ends every connection: a new certificate is seen at the next health check.
//
// Kept in memory while the server is unreachable too: once a certificate that
// Mostly-On checks has expired, it cannot connect to read it again.
import tls from 'node:tls';
import { log } from '../log.js';

// SQL Server makes this one itself at every start, unless it has been given a certificate.
const BUILT_IN = 'SSL_Self_Signed_Fallback';

const seen = new Map(); // serverId -> describeCertificate()

const nameOf = (dn) => [dn?.CN ?? dn?.O ?? dn?.OU].flat()[0] ?? null;

/**
 * What the dashboard and alerts need to know about a certificate:
 * { name, issuer, names, selfSigned, builtIn, nameMatches, validFrom, validTo }.
 * names: the host names and addresses it is for; nameMatches: whether `host` is one of them.
 * @param {import('node:crypto').X509Certificate} x509
 * @param {string} host  the name or address Mostly-On connects to
 */
export function describeCertificate(x509, host) {
    const legacy = x509.toLegacyObject();
    const name = nameOf(legacy.subject);
    const alt = [...(x509.subjectAltName ?? '').matchAll(/(?:DNS|IP Address):([^,\s]+)/g)].map((m) => m[1]);
    return {
        name,
        issuer: nameOf(legacy.issuer),
        names: alt.length ? alt : name ? [name] : [],
        selfSigned: x509.checkIssued(x509),
        builtIn: name === BUILT_IN,
        nameMatches: tls.checkServerIdentity(host, legacy) === undefined,
        validFrom: new Date(x509.validFrom).toISOString(),
        validTo: new Date(x509.validTo).toISOString(),
    };
}

/** The certificate of a server (a row of store/repos/servers.js), or null: not encrypted, or not connected yet. */
export function certificateOf(server) {
    return server.encrypt ? (seen.get(server.id) ?? null) : null;
}

/** Called while a connection is being made: a certificate that cannot be read never breaks the connection. */
export function noteCertificate(serverId, socket, host) {
    try {
        const x509 = socket.getPeerX509Certificate();
        if (x509) seen.set(serverId, describeCertificate(x509, host));
    } catch (err) {
        seen.delete(serverId);
        log.warn('Could not read the TLS certificate of a server', { serverId, err });
    }
}

/** After a change of its connection settings: what was seen may be another server's. */
export function forgetCertificate(serverId) {
    seen.delete(serverId);
}

/** Tests only: pretend a connection to the server showed certificate `c`. */
export function _setForTests(serverId, c) {
    seen.set(serverId, c);
}
