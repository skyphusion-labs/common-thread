# Ingest benchmark

This directory holds a throwaway benchmark for the ingest database path.
It measures inline ingest through Hyperdrive to a MySQL origin.
It is not part of the product deploy.

## What it measures

`implementation/db.ts` usually opens a MySQL connection for each standalone statement or transaction.
Through Hyperdrive, each statement then costs about one round trip between
the Worker and the database region.
The benchmark tests that model.

- `/__bench/probe` times `SELECT 1` with one connection per statement, and with one reused connection.
- `/__bench/status` reads per-user statement counts, transaction totals and time, and physical origin connections from MySQL Performance Schema. The driver reads counters immediately before and after ingest. It subtracts the baseline cost of one counter read from statement and transaction totals. Origin connection counts include connections used by the status reads and pool activity. They do not measure client connections from the Worker to Hyperdrive.
- The benchmark uses aggregate counters. The transaction duration is the mean from MySQL, including instrumented autocommit work. It is not a percentile of application transaction durations. [MySQL transaction summaries](https://dev.mysql.com/doc/refman/8.4/en/performance-schema-transaction-summary-tables.html)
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
   `BENCH_DB_NAME` must start with `common_thread_bench` and `BENCH_DB_USER` with `ct_bench`.
   The call fails if the user already exists; check first, and drop a leftover only once you know whose it is.
   The user gets `SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES` on the bench database only, with `MAX_USER_CONNECTIONS 25`.
   It also gets `SELECT` on `performance_schema.events_statements_summary_by_user_by_event_name`, `performance_schema.events_transactions_summary_by_user_by_event_name`, and `performance_schema.users`. These tables expose account names and aggregate counts or timers for other users. They contain no statement text or application row values. Use an isolated MySQL origin for this benchmark. The origin must collect and time transaction events. The serial driver checks that its status reads produce measurable counters before running ingest.
3. Create the bench Hyperdrive config for the new user, with caching disabled and a low origin connection limit.
4. Add `BENCH_DB` to the admin Worker, redeploy, and call `POST /migrate` and then `GET /verify`. `/migrate` runs once, on an empty database.
   `/verify` shows the grant on the escaped name, `common\_thread\_bench`.
5. Delete the admin Worker.
6. Create the bucket: `npx wrangler r2 bucket create common-thread-archive-bench`.
7. Copy `wrangler.bench.toml.example` to `wrangler.bench.toml`. Fill in the ids.
8. Deploy both arms and set `BENCH_SECRET` on each (see the example file).
   Keep the secret in a file with mode 600, for example `~/credentials/ct-bench-secret`, and pipe it to `wrangler secret put`.
9. Run the driver once per arm:

```bash
BENCH_URL=https://common-thread-bench.SUBDOMAIN.workers.dev \
  BENCH_SECRET="$(cat ~/credentials/ct-bench-secret)" \
  node scripts/bench/ingest-bench.mjs --label default
BENCH_URL=https://common-thread-bench-placed.SUBDOMAIN.workers.dev \
  BENCH_SECRET="$(cat ~/credentials/ct-bench-secret)" \
  node scripts/bench/ingest-bench.mjs --label placed
```

The driver refuses a plain-http `BENCH_URL` (except localhost) and does not follow redirects, since the secret rides on every request.

Use `--concurrency 3` for a load run. Per-ingest database counters require serial runs.
On a shared origin, contention changes the timings but not the per-user statement counts.
On a burstable tier, record CPU and the CPU credit balance before and after each arm.

## Tear down

Delete both bench Workers, the bench Hyperdrive config and the bucket.
Redeploy the admin Worker with `ADMIN_DB` only, call `POST /drop-user`, and delete it.
Drop the database through the control plane.

## Local synthetic baseline

Run the local driver when an isolated Hyperdrive benchmark is unavailable.
It invokes the backend Worker handler directly against disposable MySQL and
in-memory R2. It creates 12 synthetic posts per account and uses no model or
media fetch. Each case runs three times. The output is one JSON object per run.

Start a disposable MySQL 8.4 container with the general log directed to a
table. The general log stores SQL with values, so use an empty local instance
with synthetic data only.

```bash
docker run --rm -d --name ct-local-ingest-bench \
  -e MYSQL_ALLOW_EMPTY_PASSWORD=yes -e MYSQL_DATABASE=common_thread_bench \
  -p 127.0.0.1:33920:3306 mysql:8.4 --general-log=ON --log-output=TABLE
export BENCH_MYSQL_URL='mysql://root@127.0.0.1:33920/common_thread_bench'
MYSQL_URL="$BENCH_MYSQL_URL" npm run db:migrate
npx tsx scripts/bench/local-ingest-baseline.mjs
docker stop ct-local-ingest-bench
```

For another revision, install its dependencies and bootstrap its schema on a
fresh local instance. Run the driver from this checkout with the other checkout
path as the last argument. The driver reads only SQL command names from the log.
Connection and transaction durations are measured between request arrivals on
the server. They exclude client setup and network time before the first command.
The general log does not guarantee event order when timestamps match to the
microsecond. A tie can affect the pairing and duration of connection and
transaction events.

### Results from MySQL 8.4

Measured on an Apple Silicon development machine using a local Docker
database and Node 26. Each row reports the median of three runs. Duration
columns for connections and transactions report the median of the per-run
medians.

| Checkout | Accounts | Ingest ms | Connections | Statements | INSERTs | Transactions | Connection p50 ms | Transaction p50 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v0.7.0 | 1 | 563 | 149 | 713 | 240 | 114 | 2.36 | 1.27 |
| v0.7.0 | 4 | 3,217 | 932 | 4,940 | 1,836 | 744 | 2.39 | 1.35 |
| v0.7.0 | 8 | 9,685 | 2,507 | 15,493 | 6,105 | 2,315 | 2.51 | 1.42 |
| main at 3f5bbd4 | 1 | 550 | 152 | 722 | 240 | 117 | 2.50 | 1.36 |
| main at 3f5bbd4 | 4 | 3,498 | 941 | 4,673 | 1,542 | 753 | 2.41 | 1.33 |
| main at 3f5bbd4 | 8 | 9,278 | 2,524 | 14,127 | 4,688 | 2,332 | 2.38 | 1.28 |
| main without #430 write batching | 1 | 553 | 152 | 722 | 240 | 117 | 2.15 | 1.21 |
| main without #430 write batching | 4 | 2,917 | 941 | 4,967 | 1,836 | 753 | 2.24 | 1.25 |
| main without #430 write batching | 8 | 8,672 | 2,524 | 15,544 | 6,105 | 2,332 | 2.44 | 1.42 |

The third checkout reverses only the three production files changed by
#430. At eight accounts, batching saves 1,417 INSERT statements while
connection count stays at 2,524. The median ingest time was 9,278 ms with
batching and 8,672 ms without it. Treat that difference as local timing
variation for this baseline. Three runs per case are too few to establish a
slowdown. A separate Hyperdrive run is needed to measure network and pooling
effects.

### Pair feature connection reuse

Compared with main at `143716c` on local MySQL 8.4. Each row reports the
median of three runs on the same synthetic corpus.

| Accounts | Connections before | Connections after | Statements | Transactions | Ingest ms before | Ingest ms after |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 155 | 155 | 787 | 134 | 519 | 546 |
| 4 | 950 | 746 | 4,912 | 815 | 2,990 | 3,080 |
| 8 | 2,541 | 1,544 | 14,390 | 2,402 | 9,340 | 8,014 |

Statement and transaction counts were equal in both arms. This local run
measures direct MySQL connections. A separate Hyperdrive run is needed to
measure network and pooling effects.

### Batched feature writes (#378)

Compared with main at `83a2c2e` on local MySQL 8.4.9 (a tarball build, not
Docker), Node 26, no Hyperdrive. `BENCH_ACCOUNTS=4,16` selects the sizes. Each
row reports the median of three runs on the same synthetic corpus.

| Checkout | Accounts | Ingest ms | Connections | Statements | INSERTs | Transactions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| main at 83a2c2e | 4 | 928 | 743 | 5,678 | 1,542 | 817 |
| batched writes | 4 | 259 | 38 | 860 | 152 | 122 |
| main at 83a2c2e | 16 | 10,466 | 3,966 | 59,643 | 16,914 | 8,545 |
| batched writes | 16 | 2,000 | 86 | 3,513 | 776 | 476 |

The row counts match in both arms: 448 active account features, 294 active
pair features (4 accounts), and 1,792 and 6,630 at 16 accounts, with the same
provenance row counts. Each batch is one transaction of at most 50 rows. It
takes the investigation lock and the running-job check first, as each single
write did. The event, engagement pair and response latency writers still write
one feature per transaction. This run measures direct MySQL connections on one
machine. A separate Hyperdrive run is needed to measure network and pooling
effects.

