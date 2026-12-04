# Ingest benchmark

This directory holds a throwaway benchmark for the ingest database path.
It measures inline ingest through Hyperdrive to a MySQL origin.
It is not part of the product deploy.

## What it measures

`implementation/db.ts` opens one MySQL connection per statement.
Through Hyperdrive, each statement then costs about one round trip between
the Worker and the database region.
The benchmark tests that model.

- `/__bench/probe` times `SELECT 1` with one connection per statement, and with one reused connection.
- `/__bench/status` reads the bench user's statement counters from `performance_schema`. They are per user, so other workloads on a shared server do not leak in. The driver diffs two reads; it never truncates the table, because that resets every user's counters.
- `scripts/bench/ingest-bench.mjs` creates an investigation, ingests the synthetic corpus in `twitter_scrapes/`, and deletes the investigation. Inline ingest returns `200` when the pipeline is done, so the POST time is the ingest time.

Every path on the bench Workers needs the `x-bench-secret` header, the product API included.
Without it they return 404.
The bench lifts the investigation create cap, so the product routes must not be open.

Two arms use the same database:

| Arm | Placement |
|-----|-----------|
| `default` | None. The Worker runs in the colo nearest the caller. |
| `placed` | The database's cloud region (`placement.region`). |

## Run

The setup never opens the database firewall to a client IP.
A one-shot admin Worker (`admin-worker.ts`) runs the user and schema statements through Hyperdrive.
Deploy it for one step, call it, and delete it.

1. Create an empty database through your provider's control plane (for example `az mysql flexible-server db create`).
2. Deploy the admin Worker with `ADMIN_DB` only (a Hyperdrive config that logs in as the server admin). Call `POST /create-user`. Send the password in the request body from a file, never on a command line.
3. Create the bench Hyperdrive config for the new user, with caching disabled and a low origin connection limit.
4. Add `BENCH_DB` to the admin Worker, redeploy, and call `POST /migrate` and then `GET /verify`. `/migrate` runs once, on an empty database.
5. Delete the admin Worker.
6. Create the bucket: `npx wrangler r2 bucket create common-thread-archive-bench`.
7. Copy `wrangler.bench.toml.example` to `wrangler.bench.toml`. Fill in the ids.
8. Deploy both arms and set `BENCH_SECRET` on each (see the example file).
9. Run the driver once per arm:

```bash
BENCH_URL=https://common-thread-bench.SUBDOMAIN.workers.dev BENCH_SECRET=... \
  node scripts/bench/ingest-bench.mjs --label default
BENCH_URL=https://common-thread-bench-placed.SUBDOMAIN.workers.dev BENCH_SECRET=... \
  node scripts/bench/ingest-bench.mjs --label placed
```

Use `--concurrency 3` for a load run.
On a shared origin, contention changes the timings but not the per-user statement counts.
On a burstable tier, record CPU and the CPU credit balance before and after each arm.

## Tear down

Delete both bench Workers, the bench Hyperdrive config and the bucket.
Redeploy the admin Worker with `ADMIN_DB` only, call `POST /drop-user`, and delete it.
Drop the database through the control plane.
