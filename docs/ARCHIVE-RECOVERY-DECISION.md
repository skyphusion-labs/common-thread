# Archive recovery after an interrupted write

## Status

The manifest part of this proposal is implemented in a narrower form (#376).
The `MANIFEST_COORDINATOR` Durable Object owns every manifest append, seal and
purge for one investigation. It keeps one small record per public id: the
archive generation (migration 0019), a status (`open`, `sealed`, `purged`) and
the last 32 purged generations. The record holds no investigation data. The
coordinator refuses an append after a seal, after a purge, and from any
generation other than the current one. Seal closes the manifest before it sets
the SQL status, and purge sets a SQL `purging` status (migration 0021) before it
deletes R2 objects. Both are repeatable after a partial failure.

This status does not implement the staged candidate and published pointer
design below. It does not cover artifact objects or a deployment with no
coordinator binding. Those parts stay proposals.

This proposal addresses the remaining work in #376. Manifest appends and new
encrypted artifact writes take the investigation row lock before writing to
R2. Seal and purge take the same lock. R2 and MySQL still commit independently.
If the SQL connection is lost during an R2 operation, the operation can have
an uncertain outcome. Recovery needs a record that outlives that connection.

## Proposed publication rule

Use the MySQL investigation row as the record of which manifest is visible.
Assign each investigation creation a unique archive generation. A new
investigation that reuses an ID receives a new generation. Give each operation
a stable ID and write the candidate bytes to an immutable R2 object in the
generation. Keep the staged object outside the manifest path used by readers.

Migration 0019 adds a nullable generation column. The create route sets it
for new investigations. Add generation-aware readers and define how to
initialize older rows before switching writers to the new archive layout.

Publish a candidate in a short SQL transaction. Lock the investigation row
and check its generation and active status. For an append, also match the
previous published manifest version. In that transaction, update the manifest
pointer and record the operation ID. If the previous version has changed, read
the current version and stage a new candidate with the same operation ID. A retry
that finds a committed operation returns its outcome.

The published manifest keeps its existing JSONL bytes and hash input
(§3.1.2, §5.4.3). Signatures and evidence packets use the same published
snapshot. Published snapshots must remain available while required for
citations. Keep investigation tokens, derived keys, and executor handoffs
out of the SQL operation record. Stage encrypted artifact bytes for encrypted
investigations (§3.5). The manifest can reference an artifact only after its
write has completed.

## Bind writes to the original investigation

Purge rechecks the authorized capability under the investigation lock.
HTTP upload registration, inline manifest writes, encrypted artifact
writes, and inline seed registration also recheck the capability.
A legacy plaintext upload can leave an unreferenced raw blob in the shared
content-addressed store if upload registration rejects it. The replacement
investigation does not reference that blob. A remote manifest callback
supplies its job ID. The Worker checks the running job under the
investigation lock before appending. Tracked ingest jobs also recheck
their running job for local manifest and encrypted artifact writes and
seed registration. Extractor runs and feature transactions also check the
running job before replacing features or writing provenance. Inline
attribution checks its authorized capability before starting and before
writing result rows or derived investigation metadata. Standalone
extraction and async attribution still need write-time identity checks.
The generation column alone cannot stop an older writer from reaching a
replacement row.

Capture the generation when authorizing the request or dispatching the job.
Check that same generation at each write boundary while holding the
investigation lock. For a legacy row with no generation, establish its
identity from the original authorization or job before writing. Refuse the
write if the identity is absent or changed.

## Cleanup in an active generation

Before staging, register the candidate in MySQL with a unique R2 key for
that attempt and an expiry 24 hours after registration. Use MySQL time.
Publication requires an unexpired candidate and marks it published in the
same transaction that updates the manifest pointer.

For an expired candidate, cleanup takes the investigation lock and checks
that the candidate is still unpublished. It marks the candidate for deletion
in that transaction, then deletes the object from R2 and its replica.
Publication takes the same lock and rejects candidates marked for deletion.
If publication wins the lock and commits before expiry, cleanup skips the
published candidate, even if a later append has moved the pointer.

If an attempt expires, retry with a new candidate key and the same operation
ID. Keep the deletion record and revisit the key if an earlier R2 write may
still finish. A late write can recreate only an object that publication will
reject.

## Seal and purge

Seal takes the same SQL lock and freezes the published pointer. A candidate
arriving later stays unpublished.

Purge removes the SQL graph and records the retired archive generation
in one transaction. Migration 0020 stores the opaque generation and retirement
time without an investigation ID or a foreign key to the investigation.
The future cleanup worker uses the generation to find its R2 prefix and
retries deletions, including in the replica when configured. An old
operation can leave a staged object in the retired generation. It cannot
publish into a new generation. Cleanup needs a way to
revisit a retired generation after delayed writes finish. Retain legacy
shared content-addressed blobs under the existing purge policy.

Keep the current DELETE response contract until the API defines how callers
observe pending cleanup and retry it. A return that confirms archive removal
requires the relevant cleanup to finish. R2 deletion remains an operator
responsibility while a retired generation has work outstanding.

## Validation before rollout

- Interrupt a write after staging in R2 and before the SQL transaction
  commits. Verify the prior manifest remains visible and a retry can finish.
- Crash after staging and leave the investigation active. Advance the clock
  past the 24-hour expiry. Verify cleanup deletes the candidate in R2 and
  the replica. Race cleanup against publication at expiry in both lock orders.
  Verify cleanup preserves a published candidate and publication rejects a
  candidate marked for deletion. Complete a delayed R2 write after an initial
  delete and verify a later cleanup pass removes it.
- Interrupt the response after the SQL commit. Verify retrying the operation
  returns the recorded outcome and adds one line total.
- Test seal and purge during staging, including an investigation ID reused
  after purge. Check the published manifest, signature, and ciphertext
  retention rules.
- Purge and recreate an investigation while a previously authorized write is
  delayed. Verify the delayed write leaves the replacement's archive and SQL
  rows intact. Cover inline and remote ingest, extraction, and attribution.
- Verify the migration reads legacy manifests and signatures. Deploy readers
  that understand both layouts before switching writers. Measure the R2
  storage cost of snapshots and set a cleanup schedule before rollout.
