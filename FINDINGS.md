# Findings

Discoveries from building insertmendix that are worth carrying to the next project.
Each one cost real debugging time; none is something the code alone would tell you.

## mxcli's SQL Server DSN needs `?database=`

**Symptom:** an `sql connect sqlserver '<dsn>'` in generated MDL connects, but to the
wrong database - the login's default one - so the import reads from a database that
is not the staging database, or fails to find the table.

**Cause:** mxcli's SQL Server driver is go-mssqldb, which takes the database from a
query parameter, not from the URL path. `sqlserver://user:pass@host:1433/mydb` is
silently accepted and the `/mydb` path is ignored.

**Fix:** build the DSN as
`sqlserver://<user>:<password>@<host>:<port>?database=<database>`, with user,
password and database percent-encoded. PostgreSQL is the opposite: its database is
the URL path (`postgres://user:pass@host:5432/mydb`).

**Verified:** live during Task 9 against the real staging database on the SQL Server
test instance; the path form connected elsewhere and the `?database=` form connected
to the intended database.

## `object_sequence` is next-free; AutoNumber `current_value` is last-used

**Symptom:** off-by-one ids - either a collision with the next runtime-generated id
or a skipped one - when writing the sequence back after inserting rows.

**Cause:** the two Mendix sequences have opposite semantics:

- `mendixsystem$entityidentifier.object_sequence` is the **next free** sequence
  number. After inserting N rows it must be set to `old + N`.
- `mendixsystem$sequence.current_value` (AutoNumber attributes) is the **last used**
  value. The next value is `max(start_value, current_value + 1)`, and after
  inserting N rows it must be set to the last assigned value.

**Fix:** generate ids from `object_sequence` and advance it by the row count;
generate AutoNumber values from `current_value + 1` (with `start_value` as the
floor) and store the last assigned value in `current_value`.

**Verified:** against a real Mendix SQL Server database (`mxloan`): an empty table
reported `object_sequence` 1; `AMLOAddress` reported 1001 while the highest id in
its table was 703 after deletes (so it is next-free, not max+1). For AutoNumber,
`system$filedocument`'s highest `fileid` (13899) equalled `current_value` 13899
(so it is last-used).

## PowerShell's default encodings corrupt UTF-8 when rewriting files

**Symptom:** a file read and written back through the default PowerShell cmdlets
comes back with mojibake (`Ã©` for `é`) or a BOM, or is silently re-encoded to
UTF-16/ANSI - the diff shows every line changed and non-ASCII text is destroyed.

**Cause:** `Get-Content` decodes BOM-less files with the legacy ANSI code page on
Windows PowerShell, and `Set-Content` / `Out-File` / `>` encode with their own
defaults (ANSI, or UTF-16 for `Out-File` in Windows PowerShell) rather than
preserving UTF-8. A round trip is therefore not lossless even when the text looks
fine in the console.

**Fix:** do file rewriting through .NET APIs that state the encoding, e.g.
`[System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)` and
`[System.IO.File]::WriteAllText($path, $text, [System.Text.UTF8Encoding]::new($false))`
(no BOM), or use an editor tool that preserves the file's encoding and line
endings. Prefer `rg` / `Select-String` for searching, which do not modify files.

## The SDD scratch workspace must be git-ignored from the start

**Symptom:** the plan, briefs, reports and review diffs under `.superpowers/` end up
in the repository - noise in every commit, and a `git add -A` can commit scratch
files that were never meant to ship.

**Cause:** the SDD workspace is created inside the repository before `.gitignore`
knows about it.

**Fix:** add `.superpowers/` to `.gitignore` when the workspace is created (or
before the first commit), and remove it from tracking if it was already committed
(`git rm -r --cached .superpowers`).

**Happened here:** Task 1 committed it through `git add -A`; it was untracked and
ignored in commit 1db3470.
