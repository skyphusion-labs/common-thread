# Common Thread setup

First-time setup for the Common Thread reference implementation. Skip
ahead if you've already done a step.

- **HTTP API:** [API.md](API.md)
- **Deployment:** [DEPLOYMENT.md](DEPLOYMENT.md)
- **Web UI + BYOK:** [README.md](../README.md#web-frontend)

## Prerequisites

- **macOS or Linux** (bash or zsh). Windows is not a supported platform for local development or deployment.
- Node.js 18 or later
- Rustup for the backend image decoder build
- A Cloudflare account with Workers, R2, and Hyperdrive enabled
- A MySQL 8+ instance (local Docker, PlanetScale, or another managed MySQL)
- Wrangler authenticated to your account (`wrangler login`)

## 1. Install dependencies

```bash
git clone https://github.com/SkyPhusion/common-thread
cd common-thread
npm install
rustup toolchain install 1.92.0 --profile minimal --target wasm32-unknown-unknown
npm run build:image-decoder
cp wrangler.toml.example wrangler.toml
cp web/wrangler.toml.example web/wrangler.toml
```

This installs Wrangler, TypeScript, and the Workers type definitions
as devDependencies.

The decoder build is only needed to decode images. If you skip it, `npm test`
still loads every suite. The tests that decode a PNG or JPEG (in
`tests/collection/image-decode.test.ts` and `tests/ingest/apify-artifacts-ingest.test.ts`)
then fail. With `CI` set, Vitest refuses to start without the build.

## 2. Create MySQL database and Hyperdrive

Create a MySQL database (example using the mysql CLI):

```bash
mysql -h HOST -u USER -p -e "CREATE DATABASE IF NOT EXISTS common_thread CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;"
MYSQL_URL='mysql://USER:PASS@HOST:3306/common_thread' npm run db:migrate
```

Use MySQL 8.0 or later. The collation `utf8mb4_0900_ai_ci` decides which
account identifiers are one identity. If your database has another collation,
read [Table collation](DEPLOYMENT.md#table-collation).

For a managed MySQL that enforces TLS (`require_secure_transport=ON`), add
`?ssl=true` to `MYSQL_URL`. The scripts then verify the server certificate.

### PlanetScale (the reference host)

The reference deployment uses PlanetScale MySQL (Vitess), billed through the Cloudflare
account. Facts measured on 2026-12-04 (sprint ps1204):

- Turn on foreign keys for the database (`pscale database update <db> --allow-foreign-key-constraints=true`).
  The schema has 14 FOREIGN KEYs.
- The PlanetScale database name is the schema name. `CREATE DATABASE IF NOT EXISTS` in
  `npm run db:migrate` is accepted for the existing name.
- Apply the schema through `pscale connect <db> main --port 3309` (a local TLS proxy), then
  `MYSQL_URL='mysql://root@127.0.0.1:3309/<db>' npm run db:migrate`. Or connect directly with
  `?ssl=true` and an admin password.
- For Hyperdrive, create a `readwriter` password (`pscale password create <db> main <name> --role readwriter`)
  and give its user and password to the Hyperdrive config, port 3306. Use the DIRECT region
  host (`<region>.connect.psdb.cloud`, for example `us-east.connect.psdb.cloud`), not the
  anycast host `aws.connect.psdb.cloud` that `pscale password create` prints: pagefeather
  measured the anycast host about 27 ms slower per query through Hyperdrive.
- Region: create the database in the region nearest your Worker placement. The reference
  database is in AWS `us-east-1`; use `placement = { region = "aws:us-east-1" }` for benches.
- To dump a PlanetScale database, use MySQL's `mysqldump` without `--single-transaction`
  (Vitess refuses `ROLLBACK TO SAVEPOINT`).

Create a Hyperdrive configuration pointing at that database:

```bash
npm run db:hyperdrive:create -- 'mysql://USER:PASS@HOST:3306/common_thread'
```

Paste the printed Hyperdrive `id` into `wrangler.toml` under `[[hyperdrive]] binding = "DB"`.

For local `wrangler dev`, set `localConnectionString` on the Hyperdrive binding or export
`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB`.

> **Production over Workers VPC: disable TLS cert verification on the MySQL service.**
> When the production MySQL backend is reached through a **Workers VPC** service (Type TCP,
> e.g. host `mysql`, port 3306) that Hyperdrive points at, that VPC service's TLS
> certificate-verification mode **must be DISABLED**. Workers VPC defaults to FULL
> verification, which rejects the MySQL container's certificate and breaks the
> Hyperdrive -> MySQL path **silently** (the failure surfaces only as connection errors at
> query time, not at deploy). Disable verification explicitly on the TCP/MySQL VPC service
> when you (re)create it. This is a property of the VPC service, not the `mysql2` client:
> `implementation/db.ts` sets no `ssl` option and must not -- the verification toggle lives
> on the VPC service config. Not required for the default direct-MySQL setup above (no VPC).

## 3. Create the R2 bucket

```bash
npm run r2:create
```

The bucket name in `wrangler.toml` is `common-thread-archive` by
default; adjust the script and the binding if you want a different
name.

## 4. Apply the schema

If you did not run `npm run db:migrate` in step 2:

```bash
MYSQL_URL='mysql://USER:PASS@HOST:3306/common_thread' npm run db:migrate
```

Verify tables exist:

```bash
mysql -h HOST -u USER -p common_thread -e "SHOW TABLES;"
mysql -h HOST -u USER -p common_thread -e "SELECT value FROM schema_metadata WHERE \`key\` = 'schema_version';"
```

Current schema version is **0008** (investigation capability tokens:
`investigations.access_token_hash`). Fresh installs via `mysql-schema.sql` or
`npm run db:migrate` on an empty database include this column.

**Upgrading an existing database:** apply incremental migrations in order:

```bash
mysql -h HOST -u USER -p common_thread < mysql-migrations/0008_investigation_access_token.sql
```

Investigations created before migration 0008 have no recoverable token and
cannot be accessed via the API. For dev databases, dropping and recreating is
often simpler (see [Common issues](#common-issues)).

## 5. Generate a signer keypair

```bash
npm run keygen
```

Output:

```
Common Thread keypair generated.

Public key  (publish this, add to .dev.vars as SIGNER_PUBLIC_KEY):
  <32 base64 chars>

Private key (store securely, never commit):
  <32 base64 chars>
```

Save the private key in your password manager or hardware token.

For **in-Worker evidence-packet signing** (§8.1.3), set the private key as the
`SIGNER_PRIVATE_KEY` secret (see step 10); the packet export route then attaches
a detached Ed25519 signature over the canonical Markdown. The same key signs the
manifest when an investigation is sealed (§3.1.3). Leaving it unset
exports packets unsigned; sign such a packet offline instead with `npm run
sign:packet -- --key key.txt packet.json`, which reads the private key from a
file (or `SIGNER_PRIVATE_KEY`), never prints it, and populates `packet_signature`
identically to the Worker. Verify any exported or offline-signed packet with
`npm run verify:packet -- packet.json`.

A full offline round trip (keypair, sign, verify):

```bash
# npm run keygen  -> save the private-key seed into key.txt (chmod 600)
npm run sign:packet -- --key key.txt packet.json > signed.json
npm run verify:packet -- signed.json   # prints VALID, exits 0
```

## 6. Configure local secrets

Copy the template:

```bash
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` and paste the public key from the previous step:

```
SIGNER_PUBLIC_KEY=<your public key>
INVESTIGATION_NAMESPACE=local-dev
```

`.dev.vars` is gitignored.

Generate a dedicated `WORKFLOW_HANDOFF_SECRET` with `openssl rand -hex 32`.
Save it in the backend's `.dev.vars`. The example config enables Workflows.
They need this secret to run ingest and server-funded attribution on encrypted investigations.

## 7. Run the Worker locally

```bash
npm run dev
```

Wrangler will start the Worker on `http://localhost:8787`. Verify the
bindings:

```bash
curl http://localhost:8787/
```

Expected response:

```json
{
  "name": "common-thread",
  "version": "0.1.0",
  "environment": "development",
  "status": "ok"
}
```

This request checks HTTP routing. Create an investigation to check the MySQL connection.

## 8. Web frontend (optional)

```bash
cp web/wrangler.toml.example web/wrangler.toml
npm run dev:web
```

`npm run dev:web` starts both Workers and exposes the web UI on the URL Wrangler
prints. Stop the standalone `npm run dev` first if it uses the same port.
The Web Worker reaches the API Worker through the `BACKEND` service binding.
Use **Test connection** in **Setup** and create an investigation to check the connection.

To use HTTP with a separately running API Worker, remove the top-level
`[[services]]` block in `web/wrangler.toml` and set `DEFAULT_BACKEND_URL` under
`[vars]`. Run `npx wrangler dev --config web/wrangler.toml --port 8788`.

Add a **Claude API key** or an **OpenAI API key** in **Setup**. Save the settings
and select the provider in **Attribution**. Use the gateway settings in **Setup**
if you route requests through AI Gateway.

Attribution credentials stay in your browser (BYOK); they are not stored on the server.

## 9. Create your first investigation

These commands use the standalone API Worker. If you started both Workers with
`npm run dev:web`, add `/api/proxy` before `/investigations` in the URLs.

```bash
curl -s -X POST http://localhost:8787/investigations \
  -H "Content-Type: application/json" \
  -d '{"id": "test-001", "name": "Test investigation", "description": "Verifying setup"}'
```

Save the `access_token` from the JSON response (shown only once). Then verify
access with the token:

```bash
# Replace ct_… with the token from the create response
export CT_TOKEN='ct_…'

curl -s http://localhost:8787/investigations/test-001/summary \
  -H "Authorization: Bearer $CT_TOKEN"
```

You should get seed and artifact counts. `GET /investigations` (listing) returns
`404`,  investigations are not enumerable.

**Web UI:** Creating an investigation shows the token once with copy/share-link
buttons. The UI can save tokens in this browser's `localStorage`; see the
honest security note on the Investigation tab.

## 10. Production deployment

When you're ready to deploy:

```bash
# Apply the schema to your production MySQL database
MYSQL_URL='mysql://USER:PASS@HOST:3306/common_thread' npm run db:migrate

# Create a production Hyperdrive config and paste its id into
# wrangler.toml under [env.production.hyperdrive]

# Create the production R2 bucket
npm run r2:create:prod

# Set the public key as a Worker secret
echo "<your public key>" | npx wrangler secret put SIGNER_PUBLIC_KEY --env production

# Deploy
npm run deploy:prod
```

For deployment, VPC containers, and secrets, see `docs/DEPLOYMENT.md`.

## Common issues

### `401` / `missing_token` / `invalid_token` on investigation routes

All `/investigations/:id` routes require the capability token returned at
creation. Pass `Authorization: Bearer ct_…` or `X-Investigation-Token: ct_…`.

If you upgraded an old database without migration **0008**, the
`access_token_hash` column may be missing,  re-apply schema or run
`mysql-migrations/0008_investigation_access_token.sql`. Pre-migration
investigations have no recoverable token.

### "Database not found" or connection errors

Confirm MySQL is running and reachable from your machine. Re-apply the
schema with `MYSQL_URL=... npm run db:migrate`. For `wrangler dev`, set
`localConnectionString` on the Hyperdrive binding or export
`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB`.

### "Bucket not found"

Local development uses a simulated R2 bucket. You don't need to create
the bucket remotely until you deploy. If you want the local sandbox to
persist between `wrangler dev` sessions, leave `.wrangler/` in place.

### "Ed25519 not supported"

Check that your `compatibility_date` in `wrangler.toml` is recent enough
(2024-09-23 or later). Ed25519 was added to the Workers Web Crypto API
around that date.

### TypeScript errors about `crypto.subtle` Ed25519 types

Ensure `@cloudflare/workers-types` is up to date. Run:

```bash
npm install --save-dev @cloudflare/workers-types@latest
```

## What's next

You now have a working Worker with the full v1 HTTP API (see **`docs/API.md`**).

Typical next steps:

1. **Web UI or API**:  create an investigation, **save the `access_token`**, upload Apify Twitter JSON.
2. **Ingest**:  `POST /investigations/:id/ingest/apify-twitter` (requires token; VPC container in production).
3. **Attribution**:  BYOK via web Setup tab, or set `AI_GATEWAY_URL` + `ANTHROPIC_API_KEY` secrets.
4. **Evidence packet**:  Results tab or `GET /investigations/:id/packet/:run_id` (`?format=pdf` with VPC PDF).
5. **Seal** (optional),  `POST /investigations/:id/seal` when the investigation is complete (read-only thereafter).

See **`docs/API.md`** for investigation access headers and error codes.

For deployment, VPC containers, and secrets, see `docs/DEPLOYMENT.md`.
