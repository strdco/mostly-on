// Whether a failed backup failed because the destination is full: the reactive
// alert for the backup share (notify/alerts.js, sharefull:<server>). It works
// on every server, also with SHARE_ACCESS=sql, where the share's free space
// is not read.
//
// SQL Server reports it as error 3202, "Write on "<file>" failed: <code>(<text>)",
// followed by 3013 ("BACKUP DATABASE is terminating abnormally"):
//   112  ERROR_DISK_FULL         "There is not enough space on the disk."
//   39   ERROR_HANDLE_DISK_FULL  "The disk is full."
// SQL Server on Linux translates errno to these Windows codes; ENOSPC (28,
// "No space left on device") is matched too in case the text comes through as is.
// The text is the one stored for the operation (sql/pool.js sqlErrorText): the
// main error, then the preceding ones.

const DISK_FULL = [
    /\bfailed:\s*(112|39)\s*\(/i,
    /there is not enough space on the disk/i,
    /\bthe disk is full\b/i,
    /no space left on device/i,
    /\bENOSPC\b/,
];

/** True when the error text says the backup's destination ran out of space. */
export function isOutOfSpace(errorText) {
    if (typeof errorText !== 'string' || errorText === '') return false;
    return DISK_FULL.some((re) => re.test(errorText));
}
