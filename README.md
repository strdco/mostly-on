# Mostly-On

SQL Server backup and log shipping for people who don't have SQL Server Agent or just don't have the patience for shell scripts and cron jobs.

<img src="docs/images/overview.png" width="2764" height="1664" alt="The Overview screen">

SQL Server Express Edition has no SQL Server Agent, and for anything less than Enterprise Edition, you won't have any kind of real out-of-the-box high availability. Mostly-On tries to partially solve this problem. It's a small orchestrator with a user-friendly web interface, running in its own container, that takes care of:

- **Backing up** your databases on a schedule (FULL, DIFF and LOG), with checksums, to a shared backup folder. That includes the system databases (master, model, msdb) and databases in SIMPLE recovery, so one tool covers every database.
- **Log shipping** to one or more secondary servers, keeping an up-to-date copy of the database.
- **Failing over** your databases to a secondary replica if the primary server needs maintenance or has failed, directly from the dashboard.
- **Moving a database** to another server, with a short interruption at a time you choose.
- **Test restores**: on a schedule, restoring your newest backups on another server to prove they work, timing it, and optionally checking the copy for corruption.
- **Alerting** (using [Pushover](https://pushover.net/)) when a managed server goes down or something needs your attention.
- **Webhooks**: calling a URL of your choice when a server or the backup share has been unreachable for a while, for example to start an automation.
- **Running jobs**: scheduled T-SQL tasks, following the primary replica on failovers.

> [!IMPORTANT]
> Mostly-On is *not* a high-availability (HA) solution, for multiple reasons.
> It can help serve as a disaster recovery (DR) mechanism in some respects.

- **No automatic failover.** You have to perform the failover yourself.
- **No login or SQL Server Agent job sync.** Server-level objects (logins, linked servers, Agent jobs, ...) are not automatically synchronized. Mostly-On's own [jobs](#jobs) always run on the database's current primary.
- **No client redirection.** After a failover, you need to point direct your applications at the new primary (changing the connection string, DNS alias or virtual IP).
- **No high availability for the orchestrator itself.** If the Mostly-On container is down, nothing is backed up or shipped until it is back. It is built to restart safely, though. You need to make sure your container restarts automatically.

> [!WARNING]
> This project was largely vibe-coded and is in early beta. Please test it properly
> before deploying to important or sensitive environments.

---

## Table of contents

- [Quick start demo](#quick-start-trying-it-out-in-a-sandbox)
- [Deploying](#deploying)
- [The shared backup folder](#the-shared-backup-folder)
- [Reaching the share through SQL Server](#reaching-the-share-through-sql-server)
- [Configuration](#configuration)
- [SQL Server requirements](#sql-server-requirements)
- [How it works](#how-it-works)
- [Failover, step by step](#failover-step-by-step)
- [Moving a database to another server](#moving-a-database-to-another-server)
- [Pinned backups](#pinned-backups)
- [Test restores](#test-restores)
- [Jobs](#jobs)
- [Webhooks](#webhooks)
- [Upgrading](#upgrading-mostly-on)
- [Development and tests](#development-and-tests)
- [Known limitations](#known-limitations)
- [License](#license)

---

## Quick start (trying it out in a sandbox)

Mostly-On is published as a container image, `ghcr.io/strdco/mostly-on`. The demo starts it together with three SQL Server Express containers (`sql1`, `sql2`, `sql3`) and a shared backup volume. You need `docker-compose.yml`, `docker-compose.demo.yml`, `.env.example` and the `sql` folder from this repository; cloning it is easiest.

- [ ] Create your settings file:

   ```sh
   cp .env.example .env
   ```

- [ ] Generate a password hash for your admin account:

     ```sh
     docker run --rm -it ghcr.io/strdco/mostly-on:latest node scripts/hash-password.js
     ```

- [ ] Fill in the four required values in `.env`:

   - `ADMIN_PASSWORD_HASH`: the hashed password you just generated. Once the Mostly-On container is up and running, you add users in the interface.
   - `SECRET_KEY`: 32 random bytes, base64. `openssl rand -base64 32` or `npm run gen-secret`.
   - `MSSQL_SA_PASSWORD`: the `sa` password for the demo SQL Servers (at least 8 characters, with three of: upper case, lower case, digits, symbols).
   - `MOSTLY_ON_SQL_PASSWORD`: the password of `mostly_on`, the restricted login Mostly-On uses on the demo servers (same rules). The demo's one-shot `sql-setup` service creates that login and runs the setup script on all three servers; see [SQL Server requirements](#sql-server-requirements).

- [ ] Start everything, and wait for all the services to come online:

   ```sh
   docker compose -f docker-compose.yml -f docker-compose.demo.yml up -d
   ```

- [ ] Open <http://localhost:8080> and sign in as `admin`.
- [ ] On the **Servers** page, register your SQL Servers:

   | Field | Value |
   |---|---|
   | Host | `sql1`, `sql2` or `sql3` |
   | SQL login | `mostly_on` |
   | Password | your `MOSTLY_ON_SQL_PASSWORD` |
   | Display name | `sql1`, `sql2` or `sql3` (filled in from the host) |
   | Shared backup folder, as this SQL Server sees it | `/var/opt/mssql/backup` |

   The last step, the setup script, is already done on the demo servers.

- [ ] Connect to one of the SQL Server containers with SSMS or your tool of choice (localhost, ports 14331, 14332 or 14333) and create a database. It will appear on the **Overview** page, under your server's **Not managed** list.
- [ ] Click the database's on/off toggle switch, and follow the on-screen instructions to manage the database. This starts the process of backing up the database.
- [ ] Click on the database in the overview list, then on **Add secondary** and select a secondary server to start the log shipping.

   The icon next to the database shows how Mostly-On manages the database: **O** not managed, **I** managed without secondaries (only backed up), **II** log-shipped to one or more secondaries. To stop managing a database, press the toggle switch. System databases (master, model, msdb) and databases in SIMPLE or BULK_LOGGED recovery can be managed, too, but they are tagged **backups only** because they cannot be log-shipped (see [How it works](#how-it-works)).

   ![The Overview page: Inventory, Reporting and master managed with an I switch, Sales and Billing log-shipped with a II switch, Reporting and master tagged "backups only", and HR, model and msdb under "Not managed" with an O switch](docs/images/overview-database-states.png)

- [ ] You can fail over a database to it's secondary replica by clicking on the database, and then the **Failover** button for one of its secondary replicas. This makes the secondary the new primary, and the former primary becomes a secondary.

---

## Deploying

A production setup has three parts:

1. **Your SQL Server instances**, version 2019 or newer: on Linux or Windows, in containers or installed.
2. **A shared backup folder** on a file server or NAS (NFS or SMB), which every SQL Server and Mostly-On can read and write.
3. **The Mostly-On container**, on a Linux machine. On a Windows-only site, a small Linux VM (Hyper-V, for example) does the job.

The setup guides walk you through it, one checklist at a time:

- [ ] Start with [Setting up the Mostly-On container](setup/mostly-on-container.md). It also prepares the backup share.
- [ ] Then set up each SQL Server with the guide that matches how it runs. You can mix them: a Windows primary with a Linux secondary works.
  - [SQL Server containers on Linux](setup/sql-containers-on-linux.md)
  - [SQL Server on Linux](setup/sql-on-linux.md) (installed, not in a container)
  - [SQL Server on Windows](setup/sql-on-windows.md) (installed)

> [!IMPORTANT]
> Using container volumes is critical to persisting Mostly-On's metadata and catalog.
> If you don't use persistent volumes, all this data will be lost when you update the
> Docker image.

The catalog in `/data` holds the history and the intent ("which server should be the primary"). SQL Server itself remains the source of truth for the state of each database. Back up `/data` like any other application data.

---

## The shared backup folder

In order to be able to ship logs and fail over from one server to another, all participating servers in a replica set write their backups into **one** folder, and every secondary restores from it. Mostly-On organises it like this:

```
<backup root>/<database>/FULL/<database>_FULL_<yyyyMMdd_HHmmss>_<server>.bak
<backup root>/<database>/DIFF/<database>_DIFF_<yyyyMMdd_HHmmss>_<server>.bak
<backup root>/<database>/LOG/<database>_LOG_<yyyyMMdd_HHmmss>_<server>.trn
<backup root>/<database>/DIVERGED/...   (safety backups of out-of-sync copies; never deleted automatically)
<backup root>/<database>@<server>/... (FULL, DIFF and LOG for databases backed up but not log-shipped)
```

A log-shipped database has one folder, whichever server is its primary. A **backups-only** database (a system database, or one not in FULL recovery) belongs to one server, so its folder carries that server's name: every server has its own `master`, for example `master@sql1` and `master@sql2`.

![One shared backup folder on a file server or NAS. Mostly-On sees it as /backup, sql1 (SQL Server in a Linux container) as /var/opt/mssql/backup, and sql2 (SQL Server on Windows) as a UNC path. sql1 writes backups to it, sql2 reads and restores them, and Mostly-On creates folders and deletes expired backups.](docs/images/shared-backup-folder.png)

**The folder can have a different path on each machine.** When you register a server, you tell Mostly-On where the folder is *as that SQL Server sees it*. This is important when your database server runs in a container where, for example, `/var/opt/mssql/backup` might map to an SMB share. If the controller has it somewhere other than what you've configured as `BACKUP_ROOT`, set that path on the server too (on its page, **Edit**, **Backup folders**).

**Who needs access.** Everything that uses the folder must be able to create folders and files in it, and to read and delete what the others wrote:

- **SQL Server** writes the backups, and reads them when it restores. In a container, it runs as user ID 10001.
- **Mostly-On** creates a folder for each database, and deletes backups once they have expired. It runs as user ID 10001, group 0.

When that isn't the case, backups fail with *Operating system error 5 (Access is denied)*, or Mostly-On logs that it could not delete old backup files.

To set it up, NFS or SMB, follow the [setup guides](#deploying).

### Backup files that are hidden in Windows

When SQL Server on Linux (in a container or installed) backs up to an SMB share, the finished file can end up with the *hidden* attribute. File Explorer then doesn't show it by default, so the folder looks empty, while `ls` on Linux lists the file as usual. The backup itself is fine, and restores work.

It comes from how the file is written: SQL Server writes the backup under a temporary name, gives it its final name, and deletes the temporary one. Linux's SMB client can mark a file as hidden when it deletes it, and here both names are the same file.

Mostly-On clears the attribute a few seconds after each backup it takes. That needs the share mounted in the Mostly-On container (`SHARE_ACCESS=filesystem`, the default). It doesn't touch older files, and it can't do it with [`SHARE_ACCESS=sql`](#reaching-the-share-through-sql-server). To clear those yourself, run this on Windows:

```bat
attrib -H \\fileserver\sqlbackup\*.bak /S
attrib -H \\fileserver\sqlbackup\*.trn /S
```

or this on a Linux machine that has the share mounted with SMB (it needs the `attr` package):

```sh
# Is this file hidden? 0x22000000 means yes, 0x20000000 means no.
getfattr -n user.cifs.dosattrib -e hex /mnt/sqlbackup/Sales/FULL/<file>.bak

# Clear it on every backup file:
sudo find /mnt/sqlbackup -type f \( -name '*.bak' -o -name '*.trn' \) \
  -exec setfattr -n user.cifs.dosattrib -v 0x20000000 {} +
```

---

## Reaching the share through SQL Server

Optionally, the Mostly-On container does not need the shared backup folder mounted at all. With `SHARE_ACCESS=sql`, every operation on the folder goes through the SQL Servers' helper procedures (setup script version 10 or later). The default, `SHARE_ACCESS=filesystem`, keeps the folder mounted in the controller at `BACKUP_ROOT`, as described above.

| What | Procedure | How |
|---|---|---|
| Create a backup folder | `mostly_on.create_folder` | `xp_create_subdir` |
| Is a file there, and is its folder | `mostly_on.file_info` | `sys.dm_os_file_exists` |
| Delete an expired `.bak` / `.trn` | `mostly_on.delete_backup_file` | `xp_delete_file` (SQL Server backups only) |
| List a backup folder (orphan files) | `mostly_on.list_folder` | `sys.dm_os_enumerate_filesystem` |
| Does this server reach the folder | `mostly_on.share_check` | `sys.dm_os_file_exists` |

Mostly-On sends only the path **relative** to the shared folder (`Sales/LOG/Sales_LOG_20261201_101500_sql1.trn`); each SQL Server builds the full path from its own setup, and refuses any other form.

**Which server does the work.** The server about to write or restore a file when there is one, then the server that wrote the file, then the database's other servers, then any other server. Only servers that are enabled, reachable, set up, and that reach the folder at their last health check are asked. So after a failover, or with a server switched off, another one does the work. When no server can, nothing is decided on a guess: retention keeps the file for its next run, and shipping tries again later; a file is never marked *missing* because nobody could look. A server that doesn't see the file's folder either doesn't count as an answer, because its share may not be mounted. If a server may not delete a file, the next one is asked.

**Why a second certificate.** `xp_create_subdir` and `xp_delete_file` only run for members of `sysadmin`, even inside a procedure signed with `CONTROL SERVER`. With `SHARE_ACCESS=sql`, and only then, the setup script therefore signs `create_folder` and `delete_backup_file`, and only those two, with a second certificate, `mostly_on_files`, whose login is in `sysadmin`. Its private key is removed right after signing, both procedures call no other module and no dynamic SQL, they accept only the relative path in Mostly-On's own form, and `xp_delete_file` also refuses any file that is not a SQL Server backup. Mostly-On's own login still has no server role.

**Free space of the share.** With `SHARE_ACCESS=sql` it is not read: the controller has no mount, and the SQL Servers have no supported way to read the free space of a share.

**Hidden files on an SMB share.** Backups written by SQL Server on Linux can be hidden when you look at the share from Windows. With `SHARE_ACCESS=sql`, Mostly-On can't clear that, because SQL Server has no supported way to change a file's attributes. The backups work as usual; see [Backup files that are hidden in Windows](#backup-files-that-are-hidden-in-windows) for how to clear it yourself.

**Full share, on any server.** When a backup fails because its destination is full (error 3202 with *There is not enough space on the disk* or *No space left on device*), Mostly-On raises a *Backup share full* alert for that server, next to the backup's own failure. With `SHARE_ACCESS=sql` it is the only warning about a full share, and it clears once those backups succeed again.

**To switch to it:**

- Set `SHARE_ACCESS=sql` (in `.env`) and restart Mostly-On. Then download the setup script again for every server and run it: the new one adds the second certificate. Until then, the server's page and an alert say that the setup script has to run again, and backups and failovers on that server wait.
- To switch back, set `SHARE_ACCESS=filesystem`, restart, and run the newly downloaded script again: it removes the second certificate and its login.
- Every SQL Server's service account must be able to read, write and delete what the others wrote in the folder. With different accounts or user IDs, give the folder default ACLs (`setfacl -d`) or use NFS `all_squash`: folders that SQL Server creates do not get group write.
- Only the SQL Servers need the share. Give write access to their service accounts only: SQL Server follows links inside the folder, so anyone who can write there can point a folder somewhere else.
- The controller no longer needs the share mounted. The "Shared backup folder, as Mostly-On sees it" setting of a server is ignored.
- A server that does not reach the folder shows on its page and raises a *Shared backup folder* alert.
- An empty folder in place of the share doesn't count. If the share isn't mounted on a Linux server, its mount point is still there, so a server must also see the backup folders Mostly-On wrote to most recently. Until it does, it doesn't create folders or take backups, so they can't land on its own disk unnoticed. (With no backups in the catalog yet, there's nothing to look for. So check the share before the first backups.)

---

## Configuration

Everything is set through environment variables (see `.env.example`). Everything else is set in the dashboard under **Settings**.

| Variable | Required | Default | What it is |
|---|---|---|---|
| `ADMIN_PASSWORD_HASH` | first start | | Hash of the first user's password (`npm run hash-password`). Only used while there are no users yet; after that, users are managed on the **Users** page and it is ignored. |
| `SECRET_KEY` | yes | | 32 random bytes, base64. Encrypts the SQL Server passwords in the catalog. If you lose it, you have to re-enter every server password. |
| `ADMIN_USER` | | `admin` | The first user's name (see `ADMIN_PASSWORD_HASH`). |
| `PUBLIC_URL` | | `http://localhost:8080` | The address people use to reach the dashboard. Used for the cross-site request check and for links in notifications. |
| `COOKIE_SECURE` | | on for `https://` | Mark the login cookie Secure. |
| `TRUST_PROXY` | | `0` | How many reverse proxies are in front of Mostly-On, usually `1`. Mostly-On then reads each person's own address from `X-Forwarded-For`, so that people behind the proxy don't share one limit on failed logins. Leave it at `0` without a proxy. See [HTTPS](setup/mostly-on-container.md#7-recommended-https). |
| `SESSION_TTL_HOURS` | | `12` | How long a login lasts. |
| `TZ` | | `UTC` | Time zone for schedule times such as "daily at 01:30". |
| `LOG_LEVEL` | | `info` | `debug`, `info`, `warn` or `error`. Logs are JSON lines on stdout. |
| `PUSHOVER_APP_TOKEN`, `PUSHOVER_USER_KEY` | | | Turn on Pushover notifications. Without them, alerts only show in the dashboard. |
| `PUSHOVER_API_URL` | | Pushover's API | Only for testing against a mock. |
| `SHARE_ACCESS` | | `filesystem` | `filesystem` reaches the shared backup folder through the mount at `BACKUP_ROOT`, `sql` through the SQL Servers. See [Reaching the share through SQL Server](#reaching-the-share-through-sql-server). |
| `PORT`, `DATA_DIR`, `BACKUP_ROOT` | | `8080`, `/data`, `/backup` | Container paths and port; rarely changed. `BACKUP_ROOT` is only used with `SHARE_ACCESS=filesystem`. |
| `MSSQL_SA_PASSWORD` | demo only | | `sa` password for the demo SQL Server containers. |
| `MOSTLY_ON_SQL_PASSWORD` | demo only | | Password of the restricted `mostly_on` login the demo creates on its SQL Servers. |

---

## SQL Server requirements

- **SQL Server 2019 or newer.** All editions, including Express Edition, will work.
- Databases you ship must use **FULL recovery model**. To switch model: `ALTER DATABASE [name] SET RECOVERY FULL;` A shipped database switched to SIMPLE or BULK_LOGGED later gets no log backups until it is back in FULL, and Mostly-On alerts you. Databases in SIMPLE or BULK_LOGGED recovery, and the system databases, can still be backed up (**backups only**, see [How it works](#how-it-works)).
- **Each server needs Mostly-On's setup script, run once by a sysadmin.** Mostly-On's own login should *not* have sysadmin privileges (see below).
- Secondaries need to have the same major version or higher as the primary.
- Readable secondaries ("STANDBY") need the same major SQL Server version as the primary.

> [!IMPORTANT]
> Nothing else may take log backups of a managed database. A log backup taken by another tool (like a maintenance plan or a backup agent) holds changes that the secondaries will never receive, which breaks the so-called "log chain".
> Mostly-On detects this and alerts you.
> Backups taken with `COPY_ONLY` are always safe and do not break the log chain.

### The setup script, and why Mostly-On does not need sysadmin

Backing up, restoring, failing over and disconnecting users all need high privileges. One of them can't even be granted server-wide: SQL Server only allows BACKUP per database. Instead of granting Mostly-On a sysadmin login, a sysadmin runs a **setup script** on each server:

- It installs a few **stored procedures in `master`** (in the `mostly_on` schema) that perform Mostly-On's work.
- It **signs** these procedures with a certificate. The rights come from that signature (`CONTROL SERVER` and `dbcreator`), and only while one of those procedures runs. The certificate's private key is deleted after signing, so nothing else can ever be signed with it.
- It gives Mostly-On's login only:
  - permission to **run** those procedures;
  - **read** access to server state and backup history (`VIEW SERVER STATE`, `VIEW ANY DEFINITION`, db_datareader in `msdb`).

What that means in practice:

- **Mostly-On's login on its own can do almost nothing.** It cannot read your data, create logins, change server settings, or back up and restore anything directly. (The backup files hold all your data, so protect the shared backup folder too! Backups of `master` and `msdb` also hold the server's logins with their password hashes, its credentials and its jobs.)
- **The procedures have guard rails.** They back up the system databases master, model and msdb, but never restore or change them, and never touch tempdb. They only read or write backup files inside the shared backup folder. They drop a database only when nobody can write to it (`RESTORING`, or a read-only `STANDBY` copy): a secondary you remove, or the copy of a database that was dropped on its primary. The one exception is a [test restore](#test-restores)'s temporary copy, which they restored themselves and recorded (by name, database ID and creation time). Restored database files only go to the server's default data and log folders. They never make Mostly-On's login the owner of a database, so they can't be used to read your data either.
- **One extra login, `mostly_on_test_owner`.** `DBCC CHECKDB` needs `db_owner` of the database it checks, which a signed procedure can't get. So the setup script creates this login: disabled, with no server roles and a random password nobody knows. Test copies are owned by it, and the procedure that runs CHECKDB acts as it, only on a test copy.
- **No login in `sysadmin`, with one opt-in exception.** Only with [`SHARE_ACCESS=sql`](#reaching-the-share-through-sql-server), the script also creates `mostly_on_files`, a login in `sysadmin` made from a second certificate. Nobody can log in with it; it only lends its rights to the two procedures that create folders and delete backup files on the share. With the default, `SHARE_ACCESS=filesystem`, it doesn't exist.
- **They can still do what failover needs.** That includes overwriting a database and taking one offline, which is the job itself. The procedures accept **every user database on the server**, not only the ones Mostly-On manages. Whoever controls Mostly-On (its dashboard, or its SQL login) can therefore disrupt any user database on the server; protect both accordingly.
- **Database owners are kept.** A restored database would otherwise belong to Mostly-On's login. When a copy is brought online at failover, it gets its original owner back if that login exists on the server: matched by SID first, then by name. If neither exists, it gets `sa`, and an event tells you how to fix it; a later failover to that server gives it back to its owner once the login exists. Any other database (one that Mostly-On didn't restore or hand to `sa` itself) always keeps its owner.

Each [setup guide](#deploying) ends with the same steps: create a login for Mostly-On, register the server, then download its setup script (the last step of registering it, or the **Setup** button at the top of the server's page) and run it as a sysadmin. Running the setup again is always safe.

The **Servers** page shows whether each server is ready. A new version of Mostly-On may need a newer script, and so does changing a server's backup folder or undo-file folder in Mostly-On (the helper procedures only use the folders the script was run with), or switching to `SHARE_ACCESS=sql`. The page (and an alert) will tell you, and backups and failovers on that server will wait until you have run it again. The template is [`sql/mostly-on-helpers.sql`](sql/mostly-on-helpers.sql); review it before you run it.

---

## How it works

- **Backups.** Each managed database has a FULL, DIFF and LOG schedule. They follow the default schedules under Settings, unless you create a custom schedule on the database's page. DIFF backups can speed up point-in-time restores for large databases and are disabled by default. Any default schedule can be switched off; databases that follow it then don't take those backups on a schedule, while databases with a custom schedule still do.

- **Compression.** Backups are compressed where the SQL Server edition allows: Enterprise, Standard and Developer Edition. Express and Web Edition can't create compressed backups. Every edition can restore both, and a backup chain can mix them, like after a failover between a Standard and an Express server.
  - On SQL Server 2022 and later, the server's `backup compression algorithm` setting applies. If you set it to `QAT_DEFLATE`, every server that restores those backups needs Intel QAT set up (software mode is enough, but it isn't available on Linux), or its restores will fail with error 17441.
- At most **2 backup/restore operations run at a time** on each SQL Server. Change this default under Settings (**SQL Servers connections**), or give a server a custom value (on the server's page, **Edit**).
  - Health checks and other short queries have their own connections and never wait, so a busy server is never reported unreachable.
  - Failovers and rollbacks never wait. A scheduled backup or a restore that is still waiting when a failover or rollback needs its database gives way, and runs again later.
- **Shipping.** After every log backup, each secondary restores it (`WITH NORECOVERY`, or `STANDBY` for a readable copy). Readers of a readable copy are forcibly disconnected when a restore happens. The "behind" number on the dashboard shows how far the replica has been restored.
- **Backups only.** The system databases (master, model, msdb) as well as user databases not in FULL recovery model, are backed up on their own server only, in the folder `<database>@<server>`. They are tagged **backups only** on the dashboard and only get FULL backups.
  - Backup-only databases cannot have secondaries, cannot failover.
  - Mostly-On cannot restore system databaes.
  - Retention works the same as for any other database.
  - A user database switched to FULL recovery later gets LOG backups by itself. To log ship it, stop managing it, then manage it again.
  - Backups another tool takes of them are noted on the database's page, so you can tell if an old backup job is still running.
- **Stopped shipping.** If a log backup is missing, or if the secondary cannot restore it, Mostly-On stops shipping to that replica and tells you why. Press **Try again**, or **Reinitialize** the secondary completely.
- **Removing a secondary** stops shipping to and asks what to do with the old secondary: drop it (default), bring it online as a stand-alone database, or leave it in the restoring state.
- **Delayed secondaries.** A secondary replica can be kept behind on purpose, so you can compare older data when troubleshooting production issues. This delay is configured in minutes.
  - A delayed secondary only restores entire log backups, so the replica will end up *at least* as old as the configured delay.
  - You cannot fail over to a delayed secondary.
  - Only a readable (STANDBY) copy can be queried. Readers are forcibly disconnected at every restore. To prevent this, press **Pause sync**.

  ![With a 60-minute delay and log backups every 15 minutes, a delayed secondary is always between 60 and 75 minutes old](docs/images/delayed-secondary.png)
- **Retention.** Old backup files are deleted after the number of days you define (Settings), per backup type; a database can have its own, overriding, values. Files required by a secondary are always kept even after the retention period, and so are [pinned backups](#pinned-backups). Backups from dropped databases are subject to the same retention policies. A database you stop managing yourself keeps its files until you delete them.
- FULL backups are always kept at least as long as DIFF and LOG backups, as those would be useless without the FULL they build on; Mostly-On will refuse settings that would break this rule.
- **Descriptions.** When a name like `md_01` doesn't tell you what a database is, press **Add description** on the database's page and write it down: the customer, say. An **(i)** next to the database's name on the Overview and on the server's page then shows it as a tooltip. A database dropped and created again under the same name starts without one.
- **Alerts.** Mostly-On alerts you once when a problem starts, then reminds you every few hours while it lasts, and sends one notice when it is resolved. Alerts cover:
  - a server is unreachable;
  - a database is not in the state it should be (not while a database on a server with automatic management is gone: that is a drop, most likely, and an event says so);
  - a log-shipped database was switched out of FULL recovery, so it gets no log backups. In SIMPLE recovery this is an error: its log chain is broken, and its secondaries need reinitializing once it is back in FULL. In BULK_LOGGED it is a warning: back in FULL, shipping catches up by itself;
  - shipping has stopped, or a secondary is too far behind. You can configure alert thresholds on the **Settings** page. For example, with logs every 15 minutes and an alert threshold of 10 minutes, it alerts once a secondary is more than 25 minutes old;
  - a backup or restore failed;
  - a backup was taken outside Mostly-On;
  - an old primary is out of sync, or is accepting writes (split brain);
  - a failover or other operation failed;
  - a [test restore](#test-restores) failed, or CHECKDB found corruption in it;
  - free space is low on the backup share, or in a server's data drive, or that drive will be full within 7 days (see **Disk space** below);
  - a database is about to reach the size limit of SQL Server Express (see **Size limit** below);
  - a server's TLS certificate expires in less than 7 days, or has expired. The reminder for this one comes once a day. The **Servers** list shows the most pressing thing about each server's encryption, and the server's page all of it: whether the connection is encrypted, who issued the certificate, whether its name matches, and how long it is valid. SQL Server's own self-signed certificate shows in amber but raises no alert: it is valid for 30 years and renewed at every start.

  ![With log backups every 15 minutes, a secondary is normally up to 15 minutes old. With an alert threshold of 10 minutes, Mostly-On alerts once it is more than 25 minutes old](docs/images/alert-threshold.png)

  Alert state survives restarts, so nothing is sent twice. Active alerts are listed under **Problems now** on the [Activity](#activity) page, with what to do, and the **Activity** tab shows how many there are, red when any is an error.
- **Databases Mostly-On does not manage.** The **Not managed** list on the Overview checks their backups in SQL Server's own backup history (msdb), whichever tool took them: **never backed up** (red) when there is none at all, **no backups** when there is no FULL or DIFF from the last 8 days, and **no log backups** for a database in FULL recovery without a log backup in 25 hours (its log file keeps growing). A read-only database needs only one backup.
  - Some databases need no backups: a test, scratch or staging copy you can recreate, or a read-only archive backed up years ago, before it was made read-only, whose backup history has since been cleaned up. Choose **Does not need backup** in the database's **⋯** menu. This will remove the red warning chip next to the database name.
  - The **no log backups** warning stays: switch such a database to SIMPLE recovery instead.
  - A read-only database marked this way is warned about again if it becomes writable, and managing a database removes its mark.
- **Disk space.** Mostly-On watches the free space on the backup share (as the controller sees it; not with `SHARE_ACCESS=sql`, see [Reaching the share through SQL Server](#reaching-the-share-through-sql-server)) and on each server's data and log volumes (`sys.dm_os_volume_stats`). It turns amber below 10 GB or 10% free, whichever is larger, and red below 2 GB or 5%; on a small volume, at half and a quarter at most. Both raise an alert. On the Overview, a database with files on a low volume shows a **disk space** chip, and so does its server; the server's page lists every volume.
  - A data or log volume is also amber when it will be full **within 7 days** at the rate it has grown lately, however much is free now. That needs 3 to 4 days of history first. It is not done for the backup share: that one grows until the retention period has passed, and then levels out.
- **Size limit.** SQL Server Express allows 10 GB of data files per database (50 GB from SQL Server 2025). Log files don't count. Mostly-On alerts you when a database will reach that **within 14 days** at the rate it has grown lately (which needs a week of history), or is at 95% of it already, and shows a **size limit** chip on the Overview. This covers databases Mostly-On does not manage, and databases on other editions with a secondary on Express.
  - It counts the size of the files, which is what SQL Server limits. There may still be free space inside them.
  - Growth means growth in both halves of the period Mostly-On looks back on (28 days for databases, 14 for volumes), so restoring a large database once does not raise an alert.
- **Crash safety.** Every multi-step job (failovers, adding or reinitializing a secondary) is recorded step by step. After a restart, an interrupted job is never continued on its own: **Problems now** on the Activity page shows exactly where it stopped, what to check, and offers **Resume** or **Mark resolved**.

  ![Problems now on the Activity page with an interrupted "Add secondary" of ActivityDemo: the FULL backup and the preparation of sql2 done, the restore of the FULL on sql2 interrupted at 10 percent, two steps pending, and the buttons Resume and Mark resolved](docs/images/activity-interrupted.png)
- <a id="activity"></a>**Activity.** One page for what is wrong, what is running, and what happened:
  - **Problems now**: the active alerts, with what to do. A job that stopped halfway shows its steps here, with **Resume** and **Mark resolved**.
  - **Running now**: jobs under way, step by step. Scheduled backups take seconds and are left out.
  - **History**: one timeline, grouped by day. A failover is one line; open it to see its steps and what it wrote. **Show: Important** (the default) leaves out routine work: scheduled backups, clean-ups, restarts and sign-ins. A backup that keeps failing still shows, as an alert. **Everything** shows it all, and **What people did** is the audit trail.
  - Each database's and server's page has the same timeline for that database or server.

## Automatic management

On servers where databases are more frequently created and dropped, **Manage databases automatically** will automatically manage new databases and log-ship them to a secondary. The **Servers** list shows which servers have automatic management turned on, and where they ship new databases.

- **New databases are managed by themselves.** A user database is managed a minute after it appears, so an application has time to set it up (switch it to FULL recovery, for example). Turning it on also manages the user databases already on the server that Mostly-On does not manage yet; the dialog lists them first.
- **Databases are log-shipped to the server you choose.** A database in FULL recovery gets a secondary once its first FULL backup has completed. Databases not in FULL recovery are backed up only.
- **Servers are paired.** Configuring sql1 to automatically ship to sql2 will also set sql2 to ship back to sql1. This is relevant in case of a failover, in which case the primary and secondary roles will reverse.
- **Dropped databases stop being managed.** A managed database that has been gone from its server for 30 minutes (Settings, **Monitoring**) is no longer managed. Until then, the Overview shows it as **dropped**, with no alerts or backups. Backups are kept until the retention policy removes them. Pinned backups stay until you delete the files yourself. A database dropped and created again under the same name counts as a new database.
- **What it leaves untouched:** System databases, a database with the name of a log-shipped database on another server (a log-shipped name is taken on every server), and databases you stopped managing yourself (until you manage them again). Databases you manage by hand never get a secondary automatically.

---

## Failover, step by step

Click the **Failover** button on a secondary replica of the database. The dialog shows how many log backups the secondary still needs and asks if you want to **perform tail log backup**.

<img src="docs/images/failover-dialog.png" width="624" alt="The dialog Fail over Sales to sql2: sql2 has restored every log backup taken so far, the box Perform tail log backup on sql1 is ticked, and the buttons Cancel and Fail over">

> [!WARNING]
> Failing over a database *without* a tail-log backup loses all changes made to the primary after the most recently transaction log backup was taken.
> If you still have a functioning primary database, always take a tail-log backup when failing over.

![Two timelines. With a tail-log backup, the changes made on sql1 after its last log backup are restored on sql2 at failover, and nothing is lost. Without one, sql2 becomes the primary with the data up to the last log backup, and the changes after it are lost.](docs/images/failover-tail-log.png)

### With a tail-log backup (no data lost)

Use this when the primary is up. The box is ticked by default if it was reachable at the last check.

1. Waits for running backups and restores of this database to finish.
2. Checks both servers.
3. Restores every log backup the secondary does not have yet.
4. On the old primary, disconnects all users (sets `SINGLE_USER`) and takes a **tail-log backup**: a final log backup that captures every transaction not yet copied, and leaves the old primary waiting to become a secondary.
5. Restores the tail-log backup on the target replica.
6. Brings the target database online (`RESTORE ... WITH RECOVERY`) and lets users back in (`MULTI_USER`).
7. Swaps the roles: the target is the new primary; the old primary is now its secondary.
8. Takes the first log backup on the new primary.

If a step fails, the job stops there and the Activity page says what state each server is in, with the exact SQL to run if you want to go back.

After a failover, the primary and secondary roles are reversed, and backups are now taken from the new primary replica.

### Without a tail-log backup (data may be lost)

Use this when the primary is down or damaged. Transactions committed on the old primary after the most recently shipped log backup are lost, and the dialog shows you since when.

1. Checks the target.
2. If the old primary can be reached, takes its database **offline**, so no application can write to it. If you left the box ticked while the primary is unhealthy, Mostly-On instead tries a best-effort tail-log backup.
3. Restores every remaining log backup available on the secondary.
4. Brings the database online on the secondary.
5. Marks the old primary's copy **out of sync**, as it may hold transactions that the new primary never received. Mostly-On never restores onto it or backs it up.
6. Checks that the other secondaries can follow the new primary; those that cannot are marked for reinitializing.
7. Takes the first log backup on the new primary.

If the old primary comes back, use **Take offline** in case applications might still write to it, then **Reinitialize** it. A safety backup of the out-of-sync copy is kept first in the `DIVERGED/` folder, so no data is thrown away without a copy. While SQL Server is still recovering that copy (just after a restart, say), Reinitialize waits for it. If the copy can't be backed up at all (it is damaged, for example), Reinitialize stops before replacing anything; start it again without the safety backup if you don't need one.

### Fail over databases from a server

For server maintenance, you can fail over all log-shipped databases by clicking **Fail over databases…** on that server's page and pick which server to move them to. The list only offers servers that hold a working secondary for at least one of the databases.

- Every database with a working secondary on the chosen server moves, one at a time, each with a tail-log backup so nothing is lost. The old server becomes the secondary.
- The dialog lists the databases that stay behind and why.
- If the chosen server runs a newer SQL Server version, the old server cannot receive its log backups afterwards; the dialog warns about this per database.
- If one failover is unsuccessful, the rest will wait; you can resume the batch when the problem is fixed.

## Moving a database to another server

To take a database to another server for good, press **Move…** on the database's page and choose the server. Mostly-On does what you would otherwise do by hand (add a secondary, fail over, remove the old primary) as one job:

1. Copies the database to the new server [from a backup](#which-backup-a-copy-starts-from), and restores the log backups taken since. The database stays in use, and new log backups keep the copy up to date.
2. Waits for the switch, if you asked for that.
3. Takes a log backup and restores it on the new server, so that little is left to copy.
4. Switches over: a failover [with a tail-log backup](#with-a-tail-log-backup-no-data-lost), so nothing is lost. Users are disconnected during this step only.
5. Once the database is online on the new server, drops the old copy, or keeps it as a secondary.

You choose **when to switch over**: as soon as the copy is ready, at a set time (within 14 days), or when you press **Switch over now** on the database's page. While it waits you can also **cancel**: the database stays where it is, and the copy the move made is dropped. Restarting Mostly-On doesn't end the wait. But if the copy isn't ready at the set time, or Mostly-On isn't running then, the move doesn't switch over later by itself: more than 10 minutes late, it stops, and you decide when to resume it.

The dialog checks the new server first: that it runs the same or a newer SQL Server version, has room for the files, doesn't already have a database with that name, and that the data files fit the size limit if it runs Express Edition.

- **What moves along:** the database's schedules, retention, jobs and other settings in Mostly-On. Its other secondaries follow the new server.
- **What doesn't:** logins, SQL Server Agent jobs, linked servers, and your applications' connection strings. Create the logins on the new server before the switch, and point the applications there after it.
- **Moving to a newer version is an upgrade.** The database can't go back to the older version afterwards, so the old copy can't be kept as a secondary.
- **FULL recovery only.** Databases that are managed as backups only (like those in SIMPLE recovery) can't be moved this way, because the last changes are copied with log backups.

### Which backup a copy starts from

When you move a database, add a secondary or reinitialize one, the dialog says which backup the copy starts from. **Automatic** picks the quickest way:

- **The backups already taken** (the newest FULL, its newest DIFF, and the log backups since), if restoring the DIFF and the log backups takes no longer than the last FULL took to back up, or less than half a minute. This puts no extra load on the primary.
- **A new DIFF backup** on top of the newest FULL, if there are too many or too large log backups to restore. The DIFF replaces them all.
- **A new FULL backup**, if there is no FULL yet, a backup file is missing, another tool took a log backup that Mostly-On doesn't have, or the newest DIFF is already more than half the size of the FULL.

The estimate counts the number of log backups as well as their size, because each file takes a moment to restore however small it is. Mostly-On uses the times it has measured on that server. To choose yourself, open **More…** in the dialog.

## Restoring to a point in time

Someone deleted the wrong rows at 14:03? On the database's page, press **Restore…**, pick the point in time (type the date and time to the second, in your browser's time zone, or drag the slider across the restorable range) and choose what to do. The dialog shows the points in time you can restore to, depending on the recovery model and what backups are available. The slider's last stop is **Now**: the copy then holds every change up to when you press **Restore**, however long the dialog was open.

<img src="docs/images/restore-dialog.png" width="624" alt="The dialog Restore Sales: a date and time field with a slider from the earliest possible point in time to now, a choice between restoring a fresh copy and rolling back Sales on all replicas, the server to restore to, and the name of the restored database">

### Restore a copy (safe)

Restores the database as it was at that point in time as a fresh copy, under a **new name** (for example `Sales_20261121_1403`), on any registered server. The original database is unchanged. Good if you need to look at an old snapshot of the database, then copy data you need back into the live database.

Mostly-On does not back up or manage the copy. Drop it when you are done (`DROP DATABASE [Sales_20261121_1403];`).

### Roll back the database (destructive)

Puts the managed database itself back to that point in time, on the primary and on every secondary. **Every change made after this point in time disappears from the database.**

The tail-log backup and the other backups from after the point in time stay on the file share until retention deletes them. However, the dashboard will only offer points in time on the database's *current* branch, so there's no managed way to undo a rollback. **If you might need any of the changes made after the point in time, first restore a copy as it is now, then roll it back.**

![Rolling Sales back to 14:03 at 14:30. The backups after 14:03, up to the tail-log backup at 14:30, become an old branch that stays on the share until retention deletes it but is no longer offered. Sales continues from 14:03 on a new, current branch, and its secondaries follow it.](docs/images/rollback-branches.png)

### Databases that are only backed up

A database managed as **backups only** (like one in SIMPLE recovery) has no points in time to choose from. Its **Restore…** button lists its FULL backups instead. Pick one (it doesn't have to be pinned), and choose what to do:

- **Restore a fresh copy** (safe) restores the backup under a **new name**, on any registered server that isn't an older version of SQL Server. The original database is unchanged. As above, Mostly-On does not back up or manage the copy, so drop it when you are done.
- **Put the database itself back** to exactly that backup (destructive). **Every change made since then disappears**, and everyone using the database is disconnected. To be able to come back to how it is now, take a FULL backup first.

System databases can't be restored this way.

### Removing a server

Click the **Remove** button on a server to stop managing it.

A removed server is no longer contacted or listed, and nothing on the SQL Server itself is changed. The backups it took stay usable until retention deletes them. Registering a server under the same name later brings its record back, with the new connection details.

---

## Pinned backups

Some databases need to go back to the same known state now and then: a test environment between test rounds, or any database if an upgrade goes wrong. Pin a FULL backup, and Mostly-On keeps it until you unpin it, however old it gets. Putting the database back to it takes one button, with no point in time to choose.

**To pin a backup**, on the database's page:

- **Backup**, **Full backup (pinned)…** takes a new one now. Give it a name if you like, such as *Before release 4.2*.
- Or turn on the **Pinned** switch of a FULL backup you already have: **Show more…**, *Backup history*. Choose **Full backups only** there if log backups crowd the list.

**To restore one**, press **Restore…** next to it under *Pinned backups*, and type the database's name to confirm. The database goes back to exactly that backup.

> [!WARNING]
> Restoring a pinned backup replaces the database: **every change made since that backup disappears**, and everyone using the database is disconnected. To be able to come back to how it is now, take another pinned backup first.

- **Checked first.** Mostly-On makes sure the file is there, is the backup it took, and can be read by that server before it disconnects anyone.
- **Secondaries follow.** They are restored to the same backup, then carry on with the next log backup.
- **Any user database,** also one in SIMPLE recovery that is otherwise only backed up. In FULL recovery, a tail-log backup is taken first, as in a rollback. In SIMPLE recovery there are no log backups, so the changes made since the last FULL backup are not in any backup.
- **As often as you like,** and in any order: after going back to an older pinned backup, you can still go forward to a newer one.
- **FULL backups only.** For any other moment, use [Restore…](#restoring-to-a-point-in-time).
- **System databases** can be pinned, but Mostly-On never restores them.
- A pinned backup of an earlier database with the same name (dropped and created again) is kept, but has to be restored by hand.

Unpinning deletes nothing by itself: the backup is subject to retention again, so an old one goes at the next clean-up.

---

## Test restores

A backup you have never restored is a hope, not a backup. Log shipping only ever restores the first FULL and the log backups; the FULL and DIFF backups taken after that, and every backup of a backups-only database, are never restored by anything. A test restore does exactly that, on a schedule, so you find a broken backup before you need it.

Test restores are **off** until you turn them on, per database: on the database's page, the **TEST** row in the schedules table, **Edit**.

- **What it restores.** The newest FULL backup, its newest DIFF, and every log backup after it, up to the newest one: the same files you would need to restore the database right now. A database in SIMPLE recovery has no log backups, so it is its FULL (and DIFF).
- **Where.** On a server you choose, as a temporary copy called `<database>_restore_test` (`master_sql1_restore_test` for a backups-only database). Never on the database's primary. If the database fails over to that server, test restores move to the former primary by themselves. The copy needs as much free disk space as the database itself; if there isn't enough, the test fails and says so.
- **When.** Daily or weekly at a time, or every N days at a time, starting from a date you choose. A database follows the default TEST schedule in Settings unless you give it its own; changing the default changes every database that follows it, and switching the default off stops scheduled test restores of those databases (the ones with their own schedule carry on). **Test now** runs one right away. A test that couldn't start within 5 minutes of its time (Mostly-On wasn't running then) is skipped, like a job.
- **One at a time per server.** No two test restores ever run at the same time on one server, so their times can be compared. A test that comes due while another one runs on its server waits its turn, however long that takes.
- **CHECKDB** (optional, ticked by default). After the restore, `DBCC CHECKDB` checks the copy for corruption: damage that backup checksums can't see, such as an index that no longer matches its table. It runs on the copy, so it doesn't slow down the primary, but it often takes as long as the restore itself. It isn't offered for master: on a copy of master, CHECKDB reports errors that only make sense in the real master.
- **Afterwards** the copy is dropped. If Mostly-On is cut off halfway (a restart, a server that went away), it drops the copy as soon as it can.

The Overview's **Last TEST** column says how long ago the newest test restore ran, and hovering over it says how long the restore took (without CHECKDB). It is green while tests run on schedule, amber or red as it falls behind like the backup columns, **red** if the restore failed or CHECKDB found corruption, and amber if CHECKDB couldn't finish. Every run is listed on the database's page (**Show more…**, *Test restore history*), with the backups it used, how long the restore and CHECKDB took, and what CHECKDB found.

If CHECKDB finds corruption, the backup is damaged, and most likely so is the database it was taken from: run `DBCC CHECKDB` on the primary as soon as you can.

---

## Jobs

Mostly-On can function as a simple scheduler for T-SQL jobs. The **Jobs** page lists all the jobs and allows you to edit them.

- **Jobs always run on the primary.** If you've failed over a database to its secondary, the job will run there next time it starts.
- **One batch.** A job consists of a single T-SQL batch, just as if you ran it in SSMS. `GO` is not supported, because it's not T-SQL. Best practice is to put longer scripts in a stored procedures and call those. This is also smart from a permission perspective, as you only need to grant permissions to execute the procedure. The connection starts with the SET options that indexed views, indexes on computed columns, filtered indexes and xml methods need: `ANSI_NULLS`, `ANSI_PADDING`, `ANSI_WARNINGS`, `ARITHABORT`, `CONCAT_NULL_YIELDS_NULL` and `QUOTED_IDENTIFIER` on, and `NUMERIC_ROUNDABORT` off. `XACT_ABORT` is off. Messages (`PRINT`, and `RAISERROR` below severity 11) show in the run's details on the **Activity** page (open the run).
- **Jobs run as Mostly-On's login.** For jobs that run in a database, the login needs a user and database permissions. For SQL logins, the user only matches the login on a secondary server if the login has the *same SID* there. Remember to create logins on secondaries with `CREATE LOGIN [mostly_on] WITH PASSWORD = '…', SID = 0x…;` to retain the SID.
- **One run at a time.** If a run is still going when the next one is due, that next run one is skipped.
- **Alerts.** Enable **Send a Pushover alert** to get an alert for every failed run. Every run is listed on the **Activity** page: failed runs and runs someone started under **Show: Important**, successful scheduled runs under **Everything**.
- **Times** of daily and weekly jobs are in the controller's time zone (`TZ`), same as with backup schedules.

Jobs use connections of their own, and don't count toward a server's limit of concurrent backups and restores.

---

## Webhooks

A webhook is a URL that Mostly-On calls when something is down, so that another system can act on it: start an automation, open an incident, or post in a chat. Each server can have one (on its page, **Webhook when unreachable**), and so can the backup share (**Settings**, **Notifications**). Without one, nothing is called.

- **When it is called.** A server's webhook is called when Mostly-On cannot connect to the server. The backup share's is called when the share cannot be seen:
  - with `SHARE_ACCESS=filesystem`, when Mostly-On does not see the shared folder, or sees only an empty folder where the share should be mounted (it looks for the folders it has written backups to);
  - with `SHARE_ACCESS=sql`, when no SQL Server sees it, while at least one could check. When one server loses the share and another still sees it, that is a problem of that server, and it raises its own alert. When no server can be reached, nobody can tell whether the share is up, so only the servers' webhooks are called.
- **The wait.** The resource must have been unreachable for the webhook's wait time (2 minutes by default) before Mostly-On calls it, so a short network blip doesn't trigger it. Servers are checked every 30 seconds (**Settings**, **Servers**) and the share every minute, so the call can come that much later.
- **Once per outage.** Mostly-On calls the webhook once. It is called again only after the resource has been seen up again and then goes down again. A restart of Mostly-On during an outage does not call it again. A call that fails (no answer, or an answer other than 2xx) is not retried: it shows on the **Activity** page and on the webhook, so make sure you've tested it.
- **The request is fixed.** You set the method, the URL, the headers and the body, and Mostly-On sends them exactly as they are, with no placeholders filled in. A body that is JSON is sent as `application/json`, unless you set a `Content-Type` header.
- **Headers are secret.** Header values often hold a token, so they are stored encrypted (with `SECRET_KEY`) and never shown again, like a server's password. To change one, enter all of them again. If you change the URL, you have to enter the headers again too, so a stored token is only ever sent to the URL it was entered for. The URL and the body are shown to everyone who can sign in: don't put secrets there if you can put them in a header.
- **Send test** calls the webhook right away, exactly as an outage would, so whatever it starts will run.

Every call, and every time a resource comes back after its webhook was called, is listed on the **Activity** page.

### Examples

Start a GitHub Actions workflow that has a `workflow_dispatch` trigger, using a fine-grained personal access token with **Actions: Read and write** on that repository:

```
POST https://api.github.com/repos/OWNER/REPO/actions/workflows/WORKFLOW.yml/dispatches

Authorization: Bearer github_pat_…
Accept: application/vnd.github+json
X-GitHub-Api-Version: 2022-11-28

{"ref": "main"}
```

GitHub answers `204 No Content` when the workflow has been started.

Open an incident in PagerDuty (Events API v2):

```
POST https://events.pagerduty.com/v2/enqueue

{"routing_key": "…", "event_action": "trigger",
 "payload": {"summary": "SQL Server sql1 is unreachable", "source": "mostly-on", "severity": "critical"}}
```

Post in a Slack channel through an incoming webhook (here the URL itself is the secret):

```
POST https://hooks.slack.com/services/…

{"text": "Mostly-On cannot reach sql1"}
```

---

## Users and auditing changes

Give everyone who works with Mostly-On an account of their own (**Users** page), so you can tell who did what. Every user can do everything, including adding users, setting their passwords and disabling them. A user whose password someone else chose (a new account, or **Set password**) has to choose their own at the next sign-in. Accounts are disabled, never deleted, so their names keep meaning something in the log.

The first user comes from `ADMIN_USER` and `ADMIN_PASSWORD_HASH` in the `.env` file when Mostly-On starts with an empty catalog. If nobody can sign in any more (say the only other user left, and you forgot your password), you can set a new password from the command line. It enables the account again, and its user chooses their own password at the next sign-in:

```sh
docker compose exec controller npm run reset-password -- <user>   # without a user name: lists the users
```

**Who did what** is recorded in three places:

- **Activity page.** Choose **Show: What people did** to see only what people did: failovers, rollbacks, secondaries added and removed, settings and schedules changed, sign-ins, user changes, and so on.
- **The container's log** (stdout, JSON lines). Each event is one line, with an `actor` field when a user did it. Docker's log drivers, and tools such as Loki, Datadog, Splunk or Elastic, can collect logs from there.
- **The SQL Server error log** of each server holds records of key actions: failovers, switch-overs, rollbacks and copies to a point in time, and a few others. The lines start with `Mostly-On:` and say who did it, for example `Mostly-On: Failover of Sales from SQL1 to SQL2 started (with a tail-log backup: no data loss) (by alice, operation #42)`. On Windows they also land in the Application event log, where monitoring tools can pick them up. This is a best-effort copy: a server that is down at that moment (like a failed server in a forced failover) doesn't get the line, and SQL Server recycles its error log at every restart (6 old files by default).

To find the lines on a server:

```sql
EXECUTE sys.xp_readerrorlog 0, 1, N'Mostly-On';
```

---

## Upgrading Mostly-On

Pull the new image and restart the container:

```sh
docker compose pull && docker compose up -d
```

The image `ghcr.io/strdco/mostly-on` has these tags:

| Tag | What it is |
|---|---|
| `latest` | The newest release. |
| `0.2`, `0.2.1`, ... | A specific release. Pin `0.2` to get fixes for 0.2 without moving to 0.3 by surprise. |
| `edge` | Every change on `main`, pre-release. For trying things out, not for production. |

Read the release notes before you upgrade.

> [!IMPORTANT]
> When upgrading Mostly-On, verify in the app if you need to upgrade the helper code on your SQL Servers
> to a newer version.

Some version upgrades of Mostly-On will require newer helper procedures on each server. An alert will tell you if this is the case after you've restarted the container. Until the helper code has been updated, Mostly-On cannot backup or restore on that server, and log-shipping will not work.

The catalog in `/data` upgrades itself on start:

- **Backup first.** Before the first change, Mostly-On saves a copy: `mostly-on.db.v001.bak`, named after the version it was at.
- **Downgrades are refused.** An older image refuses to start against a catalog that a newer image has already upgraded. It exits with code 3 and says so in the log.
- **Rolling back.** Stop the container, replace `mostly-on.db` with the `.bak` copy from before the upgrade, and start the old image.

For developers writing a migration (`src/store/migrations/NNN_name.sql`):

- Don't put `BEGIN`/`COMMIT` or `PRAGMA foreign_keys` in the file; the runner wraps each migration in a transaction with foreign keys off.
- To change a constraint, use SQLite's usual table rebuild: create the new table, copy the rows, drop the old one, rename.
- The foreign-key check must come back clean before a migration commits.

---

## Development and tests

```sh
npm install
npm run dev               # runs the controller locally with .env, restarting on changes
npm test                  # unit tests (no Docker needed)
npm run test:integration  # the whole scenario against real SQL Server containers
```

To run the demo stack with the controller built from your working copy instead of the published image, add `docker-compose.test.yml` (it also points notifications at a mock Pushover):

```sh
docker compose -f docker-compose.yml -f docker-compose.demo.yml -f docker-compose.test.yml up -d --build
```

The integration suite uses those three files too. It starts its own isolated compose project (`mostly-on-it`) with fresh secrets, separate volumes and its own ports (controller on 18080), so it does not touch a running demo stack. It walks through the brief end to end:

1. Register both servers with the restricted `mostly_on` login, manage a database, add a secondary, and check that it can't stop being managed while it has a secondary. Then check that the login can't do anything outside the helper procedures and their guard rails.
2. Fail over with a tail-log backup and check that the last row arrived, and that the owner fell back to `sa` because the owner's login is missing on the target.
3. Fail back, and get the original owner back.
4. Stop the primary, fail over without it, and check that shipped rows survived and the unshipped row is lost.
5. Bring the old primary back, see it flagged out of sync, and reinitialize it.
6. Restore copies of the database as it was at a point in time, from the backups and at **Now** (after a fresh log backup): the row written after the point in time is not in the copy, and the original is untouched.
7. Roll the database back to a point in time: the change after it is gone, the tail-log backup that holds it stays on the share, and the secondary continues from the first log backup on the new branch.
8. Test restores: refused on the primary; two at once on one server run one after the other; the clean database's copy restores with its log backups and CHECKDB finds no errors; a database damaged where backup checksums can't see it (`DBCC WRITEPAGE`) fails CHECKDB and raises an alert; the copies are dropped and never offered for managing; a failover onto the test server moves the tests to the former primary.
9. Check that notifications are sent once and not repeated after a controller restart, using the mock Pushover in `docker-compose.test.yml`.
10. Switch the log-shipped database to BULK_LOGGED recovery: an alert says that it gets no log backups. Back in FULL recovery, shipping catches up and the alert resolves.
11. Back up master on both servers and a SIMPLE database (backups only): each server gets its own folder, LOG backups are skipped until the database is in FULL recovery, and secondaries and restores are refused.
12. Turn on automatic management for sql1, shipping to sql2, and check that sql2 is paired back. A new database on each server is managed and shipped to the other. Drop one: no alert while it is gone, then it is no longer managed, its copy on the secondary is dropped and its backup files are still there. Created again, it is managed again. The compose test file shortens the waits (`MOSTLY_ON_TEST_AUTO_SECONDS`).
13. Move a database to the other server, starting from the backups already taken: the copy has every log backup before it counts as ready, and the database stays in use while the move waits, also across a controller restart; after the switch every row is there and the old copy is gone. Move it back from a new DIFF, and keep the old copy as a secondary. Take a log backup outside Mostly-On, and check that a third move takes a new FULL by itself; cancel it: only its copy is dropped.

The complete test takes several minutes. Set `IT_KEEP=1` to leave the stack running afterwards for a look around, and `IT_REUSE=1` to rerun against it.

---

## Known limitations

> [!IMPORTANT]
> This is not an enterprise-grade high-availability solution, nor is it a professional monitoring solution.

This is a mixed list of intentional design choices and possible future improvements.

- **No automatic failover, no login sync, no client redirection.** These are out of scope by design; see the top of this file.
- **The controller is a single point of failure.** While it is down, no backups are taken and nothing ships. The databases themselves keep running, and everything catches up when it returns.
- **SQL Server 2019 or newer only.** Readable (STANDBY) secondaries need the same major version as the primary, and a secondary cannot run an older major version than its primary.
- **A long backup can hold up others on the same server.** Work waits in order, so with the default of 2 concurrent operations, two long FULL backups on one server make its LOG backups and restores wait until one of them finishes, and secondaries will fall behind in the meantime. Give the FULL backups of large databases different times, or raise the limit for that server.
- **A short window during a failover with a tail-log backup.** Between disconnecting everyone (`SINGLE_USER`) and taking the tail-log backup, another program *could* possibly grab the single-user connection. The step then fails with "database is in use"; **Resume** retries the failover.
- **Backup times around daylight-saving changes.** SQL Server records backup times in the server's local time. Mostly-On converts them with the server's current UTC offset, so in the hour around a DST change, lag and "last backup" times can be off by an hour. Backups and restores themselves are not affected.
- **Delayed readable secondaries are not readable for a while after reinitializing or a rollback.** Those restores cannot leave the copy readable, so it stays `RESTORING` until its next log backup is old enough (up to the delay plus one log backup interval). Around a DST change, a delay can also be an hour longer or shorter, for the reason above.
- **Old undo files of readable secondaries stay behind.** A readable (STANDBY) copy needs an undo file (`.tuf`) in its standby folder, which is the server's data folder unless you set another one. Each time such a copy starts over (it is added, reinitialized or rolled back, or switched to readable), Mostly-On gives it a new undo file, `<database>.<date and time>.tuf`, and the previous one stays in the folder.
  - Why: SQL Server refuses to overwrite an undo file left behind by an earlier copy unless the login is a sysadmin (error 3441, "its standby file was inaccessible"), and nothing inside SQL Server can delete it.
  - The files are small. You can delete old ones by hand, but never the one the copy uses now: it is the one changed most recently, because it is rewritten at every restore. Deleting the file in use makes the next restore fail.
- **Backups-only databases have no point-in-time restore.** Mostly-On only restores their [FULL backups](#databases-that-are-only-backed-up), and never a system database. Restore anything else by hand from their `<database>@<server>` folder. Restoring master needs the SQL Server started in single-user mode; see Microsoft's documentation.
- **model usually gets LOG backups every 5 minutes.** On most editions model is in FULL recovery, so that new databases start in FULL recovery too. Its log backups are tiny; switch its LOG schedule off on its page if you don't want them. Don't switch model to SIMPLE recovery: new databases would start in SIMPLE.
- **A log-shipped name is taken on every server.** A log-shipped database is one database on every server, so a database with the same name on another server cannot be managed, not even as backups only.
- **A test restore's time is the restore's own, but not alone on the server.** Two test restores never overlap, but backups, log shipping restores and CHECKDB of other databases on that server can still slow it down.
- **CHECKDB of a test copy takes one of the server's backup and restore places** (two by default) for as long as it runs, like a FULL backup does. On a server that is also a busy secondary, a long CHECKDB can make other restores wait.
- **Point-in-time restore and time zones.** SQL Server reads the point in time in the local time of the server that wrote the log backup. Mostly-On converts it with that server's current UTC offset, so a point in time within the hour around a DST change can be off by an hour; check the copy before relying on it.

---

## License

Mostly-On is licensed under the [MIT License](LICENSE): use, copy, change and share it for any purpose, including commercially, as long as you keep the copyright and license notice.
