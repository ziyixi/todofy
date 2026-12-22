# Every data store is declared

Branch: claude/project-thread-lgfysl
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Second of the two steps the owner chose on 2026-12-22 (the first is
[one line for Storage's Dropbox commits](2026-12-22-storage-write-queue.md)). No data moves.

## Done

- `[[platform.data]]` in `app.toml` names every D1 database, R2 bucket, Durable Object class and VPS volume claim once:
  its Chinese name, table or files, what losing it costs and the size it should stay under
  ([Data stores](../../service-catalog.md#data-stores)). A public app's volume claims moved there from
  `[platform.vps] volumes`; the loader still hands them on in the old shape.
- `tools/service-catalog/stores.py` reads what the app's Worker configs and migrations really hold, and
  `completeness.py` compares the two (`PLATFORM_DATA_MISSING`, `_UNKNOWN`, `_DUPLICATE`, `_UNPROTECTED`). It is part of
  the rule PLATFORM; no new rule.
- `docs/service-catalog.md` has the generated list of all 37 public stores with the declared totals.
- Home compares the size it already reads for each public D1 database and R2 bucket with the generated
  `dashboard/worker/src/store-limits.ts` and warns above it, under the storage codes it already has (`d1_storage_high`,
  `r2_storage_high`), so the ops policy is unchanged. No extra call. Early in a UTC day, before Cloudflare has a size for
  it, Home keeps the last reading (`dashboard/worker/src/usage-carry.ts`).

## Limits

- `max_gb` was chosen before the R2 and Durable Object sizes could be read. The first live reading (2026-12-22) put one
  bucket over its bound, Mail Hero's backups at 1.09 GB against 1; it now has 2, and Mail Hero's mail store (84 MB) 1, so
  the two together have what they had. The account held 6.3 GB in R2 then, of the 10 GB it includes.

## Next

- A private application is checked once it declares its first store. The private repository's declarations come in its
  own pull request; after that the check can require them there too.
- Cloudflare documents no size per Durable Object class, so Home shows their total only and compares none of them.
  Volumes are watched by Fleet's `disk_high`.
- A new or renamed store changes generated files: run `python3 tools/service-catalog/catalog.py`.
- A shared files library for the apps is paused by the owner's word; nothing here depends on it.
