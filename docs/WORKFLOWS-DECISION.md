# Workflows for background jobs

This design proposal addresses #379. It keeps the API Worker, MySQL through
Hyperdrive, R2, and the manifest coordinator. It evaluates Cloudflare Workflows
for background ingest and attribution. PDF rendering remains a separate,
optional container because it uses wkhtmltopdf and Ghostscript.

## Which work can run in a Workflow

| Work | Proposed route |
|------|----------------|
| Unencrypted ingest | A Workflow can read the existing archived upload by reference. Start with synthetic data in a separate environment. |
| Unencrypted attribution with server credentials | A Workflow can load credentials from Worker secrets at execution time. Keep credentials out of inputs, outputs, and errors. |
| Attribution with caller model credentials | Keep the request-scoped path. A later attempt requires the caller to supply credentials again. |
| Encrypted ingest or attribution | Keep the current request or transient executor handoff. Encrypted investigations are the normal create path. Eligible unencrypted jobs cover only legacy plaintext investigations. |

For the legacy-only prototype, keep the investigation access token, the
derived key, and the sealed executor handoff out of Workflow parameters,
events, outputs, and logs. A sealed handoff
is still key material because it can be opened with the executor's secret. A
Workflow can run again after the request ends. It cannot recover an investigation
key under the current [privacy commitment](PRIVACY-COMMITMENT.md) and
[encryption design](ENCRYPTION-AT-REST.md). Waiting for an event provides no
exception. The event payload is stored and can be retrieved through the
[step-output API](https://developers.cloudflare.com/api/resources/workflows/subresources/instances/methods/step/).

Restrict instance inputs and outputs to job IDs, artifact references, and small
progress counters. Use MySQL for job state and provenance, and R2 for artifacts.
Cloudflare limits event payloads and ordinary step results to 1 MiB. Completed
state also has a retention period. [Workflow limits](https://developers.cloudflare.com/workflows/reference/limits/)

### Job-lifetime handoff proposal

The issue discussion accepts a sealed handoff for the lifetime of a running
job. Workflow state can remain after a job completes or fails. Instance
retention and deletion settings reduce that window. They do not enforce
when an envelope stops being usable.
[Issue discussion](https://github.com/skyphusion-labs/common-thread/issues/379#issuecomment-7451344380)
[Workflow retention](https://developers.cloudflare.com/workflows/reference/limits/)
[Instance deletion](https://developers.cloudflare.com/workflows/build/workers-api/#delete)

For a future encrypted path, give each job a separate wrapping key. Keep the
wrapping key outside Workflow state. Authorize unwrap only while the job is
active and before a hard expiry. Bind the envelope to the investigation,
job, and executor. Completion, terminal failure, cancellation, and expiry
must each prevent further unwraps. Instance deletion is cleanup after access
ends. Keep investigation tokens and caller model credentials out of the
handoff.

Prove this boundary with synthetic keys before changing the deployment or
privacy documentation. Test interrupted cleanup, retries after expiry,
replayed envelopes, and inspection of retained instance state. A job that
loses access needs a new authorized handoff from the caller. Encrypted
investigations continue to use the existing path until this design is
reviewed and verified.

The MySQL test uses a synthetic envelope and an in-memory wrapping key
authority. It checks the job row at unwrap and exercises the scope,
completion, and expiry rules with the envelope still present. A deployed
key authority and provider retention tests remain part of the product
prototype.

## Retry and rollout

- Keep the current job ID as the Workflow instance ID. On a duplicate create,
  inspect the existing instance. Enforce idempotency in MySQL even after the
  instance retention window ends. [Workflow rules](https://developers.cloudflare.com/workflows/build/rules-of-workflows/)
- Bound the number of distinct accounts before creating seeds or computing
  pairs. Chunk account and pair work using the database measurements from #378.
- Record progress with the investigation, job, stage, and input identity.
  Persist each completed batch in the same transaction as its progress marker.
  Check the seal at each write boundary. Then read the progress row by its
  primary key with `SELECT ... FOR UPDATE` in the same transaction.
  This read sees current committed progress even if an earlier read created a
  snapshot. Use the same coordination as #376 for manifest writes. Verify a
  retry preserves citations and provenance.
- Reconcile stalled jobs with #373 before moving job ownership to Workflows.
  Attribution can retry a batch after it commits without paying for that batch
  again. If a model call succeeds and the result cannot be committed, a retry
  can repeat that call. Report that behavior in the job telemetry.
- Prove the design using synthetic legacy data. Stop an instance between
  batches, resume it, and compare the final manifest, features, and job state
  with a single successful run. Check that the input, step outputs, and logs
  carry no keys or model credentials.

The proposal keeps the Worker as the entry point and leaves the whole-app
container migration from #356 outside its scope. Keep the existing job paths
for encrypted investigations and caller credentials until a later review
establishes an execution path consistent with the privacy commitment.

## Local retry prototype

Run `npm test -- --project workflows-proof`. The test uses the Workers
runtime and a local R2 binding. Its Workflow input contains only a synthetic
archive reference. The job ID names the instance and its checkpoint.

The Workflow reads the synthetic upload from R2 and runs the ingest
normalizer and Twitter parser. Its step output and checkpoint contain a
SHA-256 digest and item and account counts. Raw posts stay in R2.
The first attempt creates one checkpoint and then raises a synthetic error.
The retry verifies the same checkpoint and completes. The test verifies that repeated
submission uses the same job ID and leaves the checkpoint unchanged.
The retry also refuses a checkpoint with the same counts and a different
digest. Requests with additional fields never create an instance.

This exercises provider retry and duplicate submission in local tests. The
prototype uses an isolated test configuration. The eventual ingest path must
test its MySQL batch and progress marker in one transaction.

The MySQL proof runs in the Node database test project. It writes synthetic
batch rows and a progress marker in one transaction. An interruption before
the marker rolls back both. A duplicate with the same input keeps the
original result. Reuse of a batch ID with different input fails. The proof
also checks the investigation seal before publishing a batch. In this proof,
the investigation lock serializes retries before their first plain read.
Use the locking progress read above in the product writer.

The local Workflow proof still uses R2 for its checkpoint. The MySQL test
exercises the transaction independently. A product prototype still needs
to call the real ingest writers from a Workflow.
