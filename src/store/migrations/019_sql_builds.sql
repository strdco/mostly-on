-- SQL Server builds Microsoft has published, read from the SQL Server container
-- images on mcr.microsoft.com (engine/sql-updates.js), to show how up to date
-- each server is. Image tags are fixed, so rows are only ever added.
--
-- sql_builds: one row per level. cu = 0 is RTM, gdr = 0 is no GDR, so
-- 2022-CU27-GDR2 is (16, 27, 2). build: the full version, as ProductVersion.
CREATE TABLE sql_builds (
    major   integer NOT NULL,
    cu      integer NOT NULL,
    gdr     integer NOT NULL,
    build   text NOT NULL,
    digest  text NOT NULL,          -- the image the build was read from
    PRIMARY KEY (major, cu, gdr)
) STRICT;

-- The newest level per major version (its {year}-latest image).
CREATE TABLE sql_build_latest (
    major   integer PRIMARY KEY,
    cu      integer NOT NULL,
    gdr     integer NOT NULL
) STRICT;

-- When the builds were last read without problems. Older than a week: not shown.
CREATE TABLE sql_build_check (
    id            integer PRIMARY KEY CHECK (id = 1),
    succeeded_at  text NOT NULL
) STRICT;
