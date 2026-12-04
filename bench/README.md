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
- `/__bench/status` reads MySQL global counters. The driver diffs them around each ingest to count statements.
- `scripts/bench/ingest-bench.mjs` creates an investigation, ingests the synthetic corpus in `twitter_scrapes/`, and deletes the investigation. Inline ingest returns `200` when the pipeline is done, so the POST time is the ingest time.

Two arms use the same database:

| Arm | Placement |
|-----|-----------|
| `default` | None. The Worker runs in the colo nearest the caller. |
| `placed` | The database's cloud region (`placement.region`). |

## Run

1. Create a dedicated database and a least-privilege user on the origin.
   Apply the schema with `MYSQL_URL='mysql://USER:PASS@HOST:3306/DB?ssl=true' npm run db:migrate`.
2. Create a Hyperdrive config for that database with caching disabled.
3. Create the bucket: `npx wrangler r2 bucket create common-thread-archive-bench`.
4. Copy `wrangler.bench.toml.example` to `wrangler.bench.toml`. Fill in the ids.
5. Deploy both arms and set `BENCH_SECRET` on each (see the example file).
6. Run the driver once per arm:

```bash
BENCH_URL=https://common-thread-bench.SUBDOMAIN.workers.dev BENCH_SECRET=... \
  node scripts/bench/ingest-bench.mjs --label default
BENCH_URL=https://common-thread-bench-placed.SUBDOMAIN.workers.dev BENCH_SECRET=... \
  node scripts/bench/ingest-bench.mjs --label placed
```

Use `--concurrency 3` for a load run.
On a burstable database tier, record the CPU credit balance before and after each run.

## Tear down

Delete both Workers, the Hyperdrive config, the bucket, the database and the user.
