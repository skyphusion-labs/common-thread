# Privacy (historical: the hosted instance, retired 2026-11-09)

> **Status: HISTORICAL. There is no hosted instance.** Skyphusion Labs retired all Common Thread
> hosting on 2026-11-09. The project operates no instance, collects no data through one, and
> offers no hosted API. The former URLs (`common-thread`, `common-thread-backend` and
> `common-thread-ops` under `skyphusion.org`) no longer resolve.

> **Not legal advice, and not a compliance certification.** Written by Ernst (Conrad's
> legal-affairs helper, who is named after a lawyer and is not one). It does not certify
> compliance with GDPR, CCPA/CPRA or any other law. Items marked **COUNSEL** need a licensed
> lawyer; items marked **DECISION** are Conrad's.

## What applies now

**We hold no visitor data, because there is nothing to visit.** The product-wide
[privacy commitment](PRIVACY-COMMITMENT.md) makes a self-host argument: no hosted instance, so no
user data at Skyphusion Labs. For Common Thread that argument was false while the instance ran,
and this document said so. As of 2026-11-09 it is true.

- **If you run an instance**, you are the operator and the data path is yours. The code's data
  handling has not changed: everything the historical sections below say the instance held,
  derived, encrypted and could not delete is what the code does for whoever runs it, with one
  addition since then: completed-run import from Apify, described in its own section below. Read "we" as
  "the operator", use the inventory to write your own disclosure, and make the DECISION items
  (retention, EXIF GPS, follower lists, author registration, log retention, region and backups)
  your own calls. `docs/ENCRYPTION-AT-REST.md` has the threat model.
- **If you only read the code or the paper**, nothing is collected. The repository is on GitHub,
  which has its own privacy policy for what it logs about you.
- **This project's own channels**: writing to `common-thread@skyphusion.org` or opening a GitHub
  issue gives us what you send and nothing more ([contact.md](contact.md)).

## Completed-run import from Apify (added 2026-12)

The code gained a new data path after the hosted instance was retired: import of a completed
Apify run ([API.md](API.md#post-investigationsidingestapify-run)). The historical disclosure below
does not describe it. This section does. It is an inventory for the operator of a self-hosted
instance, read from the code on 2026-12-18
([#502](https://github.com/skyphusion-labs/common-thread/issues/502)). "You" is the operator.

**New sources.** The import reads a dataset from the user's own Apify account. The dataset comes
from a third-party scraper for X, Instagram, Reddit, Bluesky, Mastodon, TikTok, YouTube or a
public Facebook Page. Common Thread does not run the scraper.
[APIFY-PLATFORM-POLICY.md](APIFY-PLATFORM-POLICY.md) states what each platform's terms say and
what Apify keeps.

**What the import keeps about the accounts.** The import keeps a projection of each row for an
active seed account. It drops the other fields and the other rows.

| Source | Fields kept in the archive |
| --- | --- |
| X posts | Post ID, URL, text, time, language, client app, reply, quote and conversation IDs, the handle that a reply answers, the ID and author handle of a quoted or reposted post, links, mentioned handles, media URLs. The author profile: ID, display name, bio, account creation time, stated location, follower, following and post counts, verification flags, pinned post ID, profile and banner image URLs, profile link. |
| X user runs | The same profile fields for one seed. For a follower or following run: the seed handle, each member handle, and the direction. These are other people's accounts. |
| Instagram | Post ID and short code, URL, caption, time, post type, owner handle and owner ID. |
| Reddit | Post or comment ID, URL, title, body, time, parent ID, community name, username. For a profile row: ID, name, karma counts, moderator flag, account creation time. |
| Bluesky | Post URI, URL, text, time, author handle and author DID. |
| Mastodon | Status ID, URI, URL, text, time, author `user@instance` and author ID. Public posts only. |
| TikTok | Video ID, URL, caption text, time, author handle and author ID. |
| YouTube | Video ID, URL, title, description, time, channel ID and channel handle. For a comment: comment ID, video ID, comment text, time, and the author's channel ID. |
| Facebook Pages | Post ID, URL, text, time, numeric Page ID. |

Post text, captions, comments and bios are free text. They can hold names, locations, health,
politics and other personal matter about the author and about other people. The features in
historical section 5 are derived from these rows in the same way: posting-time patterns and
writing-style measures for every platform, and community overlap for Reddit.

**What the import keeps about the user.** The archive manifest records the platform, the Apify
Actor ID and build ID, the Apify run ID and dataset ID, the selected dates, the row counts, the
run and dataset times, and a hash of the reviewed rows. The run ID and the dataset ID point at
the user's Apify account. The ingest job ID is a hash made from the run ID. The historical
disclosure said the instance holds "very little" about the visitor. These IDs are an addition to
that.

**The Apify credential.**

- With an API token, the token travels in a request header. The API Worker uses it to call
  `api.apify.com` and does not store it.
- With **Connect Apify**, the Web Worker sets cookies. The Apify access token sits in an
  encrypted HttpOnly cookie for up to one hour ([DEPLOYMENT.md](DEPLOYMENT.md#connect-apify-on-the-web-worker)).
  Historical section 3 says there are no cookies. That is no longer true for an instance that
  turns on Connect Apify. The grant is `full_api_access`. A scoped token gives the instance less.

**Where the data goes.** One new destination: `api.apify.com`. The API Worker sends the run ID and
the credential. Apify sees your Worker's address and the time of each read. Apify already holds
the run input (the seed accounts and dates) and the full dataset under the user's account. An X
import follows the existing X ingest path, which fetches images from the platform's image CDN
(historical section 7).

**Retention and deletion.** The rules in historical section 8 apply to the imported rows. Two
copies are outside them:

- The run input and the full dataset at Apify, under the user's account and Apify's retention
  rules. Deletion in Common Thread does not reach them.
- Anything the Actor's developer holds. Apify's terms state that the developer has access to the
  run input.

**Not checked.** This inventory lists fields from the import code. It did not re-test encryption
at rest for the new rows; historical section 6 and
[ENCRYPTION-AT-REST.md](ENCRYPTION-AT-REST.md) describe the archive and database rules that the
import path uses. It did not test a live import.

> **DECISION (operator):** whether your instance accepts follower and following runs, YouTube
> comment runs, and Connect Apify with full API access. Each is a keep-and-disclose or a drop.

## If you used the hosted instance before 2026-11-09

**No Common Thread user data exists.** Conrad, the operator, 2026-11-09: "there is no common
thread data". Specifically:

- The investigation database (MySQL, reached through Hyperdrive; section 7 below) ran on the
  Hetzner fleet. That fleet was cancelled in September 2026 and the host was destroyed with it,
  database included.
- The Cloudflare stores were deleted on 2026-11-09: the R2 archive bucket (uploads, timelines,
  manifests), D1, the Hyperdrive connection, the Workers, the custom domains and DNS, and the
  Access application ([#349](https://github.com/skyphusion-labs/common-thread/pull/349) records the
  inventory).
- Edge request logs (historical section 3) were the infrastructure provider's, under its own
  retention; the project never held them.

Consequences:

- **Searches are no longer possible.** Historical section 9 offered to search the unencrypted
  records for a handle. There are no records and no system to search them with.
- **Access tokens** open nothing. Encrypted content was readable only with the token and only
  through the instance; the instance and the data are both gone.
- **Evidence packets you downloaded** are the only copies and remain yours. See
  [TERMS.md](TERMS.md) for how they still verify offline, and why they cannot be bound to the
  retired instance.
- **No notice beyond this repository.** There was never an account, name or email on file, so
  there is nobody to write to, and there is no data a notice could concern. This document is the
  notice.

---

## Historical disclosure: the hosted instance (retired 2026-11-09)

> Kept as a record, with its section numbers unchanged so that earlier references
> ([#318](https://github.com/skyphusion-labs/common-thread/issues/318),
> [#331](https://github.com/skyphusion-labs/common-thread/issues/331)) still land, and because it
> is the most complete description of what the code does with data. It was a draft revision under
> review when the instance was retired; it was never finalised. "We" below means the operator of
> an instance that no longer exists; for a self-hosted deployment it means you.

## The short version

We do not want your data. **Self-host and we never see any of it**; that is the option we prefer.

The hosted instance is different, and we will not pretend otherwise: here we are in the data
path. We hold the investigation material you upload, what is derived from it, and the results.
That is material about real accounts, and sometimes about real people. This page says exactly
what we hold, what is encrypted and what is not, and what we cannot delete.

## Scope

This covered **only the hosted instance** (retired 2026-11-09) at
`common-thread.skyphusion.org` (API:
`common-thread-backend.skyphusion.org`). If you self-host, none of it applies: you run your own
instance and set your own posture. The AGPL-3.0 governs the code, not your data handling.

## 1. Who operates this

> **DECISION (Conrad, #318 section 8 item 1):** the legal name of the operator.

Contact: `common-thread@skyphusion.org`. See [contact.md](contact.md).

## 2. Two groups of people

1. **You, the visitor.** You create investigations, bring credentials and read results.
2. **The people behind the accounts in your data.** They did not give us anything and were not
   asked. Section 9 is written to them.

## 3. What we hold about you

Very little, by design.

| What | Detail |
|---|---|
| Account, name, email | **None.** There are no accounts. |
| Cookies, analytics, trackers | **None.** The UI loads nothing from third parties. |
| Access token | Only a SHA-256 hash. We cannot recover the token. |
| Your IP address | Used as a rate-limit key when you create an investigation, kept in the edge cache for the length of the window (10 minutes by default), then it expires. |
| Request logs | Our infrastructure provider keeps request logs (time, route, status, IP as seen at the edge). Job logs record job and investigation ids. |
| AI credentials | **Never stored.** Read from the request, used, dropped. |
| Practitioner name on a packet | Rendered into the packet you download. Not stored. |

In **your browser**, not on our servers: the UI keeps your access tokens in `localStorage`, and
your AI credentials too if you tick "remember". Both are unencrypted on your device.

> **DECISION:** the retention window for request logs. Open since the v0.1.2 disclosure.

## 4. What we hold about the accounts in your data

This is the part the earlier disclosure understated.

**It is wider than the accounts you meant to look at.** On Twitter/X ingest, every author present
in the export is registered as a seed account. Follower and following lists, and the accounts a
seed replied to or mentioned, are stored as well.

**It includes things that can identify a person.** The methodology's *output* names accounts by
handle and clusters by an opaque id, and never names a person. Its *inputs* are another matter:

| Data | Stored as |
|---|---|
| The export you upload, and per-account timelines with the full post objects, including quoted and reposted third-party posts | Archive |
| Profile: display name, username, platform id, bio, stated location | Archive and database |
| Coordinates looked up from the stated location (offline city table; nothing is sent to a geocoder) | Database |
| Image metadata (EXIF): camera make and model, lens, software, timestamps, and **GPS latitude, longitude and altitude** where an image carries them | Archive and database |
| Image URLs and hashes of posted, profile and banner images. The image bytes are not kept. | Archive |
| Follower and following lists; reply and mention targets | Archive and database |
| Client app and language distributions | Database |
| Your basis statements: your own prose about why an account is in the set | Database |

> **DECISION (Conrad, #318 section 8 item 2):** whether the hosted instance keeps extracting EXIF
> GPS, storing follower lists, and registering every author in an upload. Privacy ranks above
> feature completeness here, so each is a keep-and-disclose or a drop. This section describes the
> code as it is today.

## 5. What we derive

From the data above the system computes behavioral features, and it is plain profiling: posting
hours by hour and by weekday, quiet periods and bursts, writing-style measures, shared links and
images, device and client fingerprints, and location distance between accounts. These are
compared across pairs of accounts, and a language model reasons over the comparison to produce
a confidence band.

Posting-time patterns say something about a person's timezone and daily routine. We say so
because the code's own comments do.

## 6. What is encrypted, and what is not

New investigations are encrypted **in part**. The key is derived from your access token and is
never stored, so we cannot read the encrypted part, and neither can anyone who copies the
database.

| Encrypted in the database | **Not encrypted** |
|---|---|
| Feature values | Investigation id, name and description |
| Event data (including reply and mention targets) | Account handles and platforms |
| Your basis statements and removal reasons | Confidence band per pair |
| Attribution output and summary | All timestamps, counts, feature names |
| Investigation metadata | Job records, including error text |
| Archive artifact bytes, and manifest lines | The plaintext hash in an archive object key |

So a copy of the database shows **which accounts were examined, when, and with what result
band**, but not the reasoning. A copy of the archive shows ciphertext, not the collected
material. The object key still contains the plaintext hash, so the host can test whether a
known artifact was stored. The host cannot read the bytes. Legacy objects written before
this encryption still read as plaintext.

Two more limits. The key leaves the Worker, sealed, when ingest or a server-key attribution
job runs as a Cloudflare Workflow. For a Workflow job the sealed key sits in the
instance's stored params for the length of the job. (There is no ingest container any more.) It is wrapped under a per-job salt that we
delete when the job ends, so the copy that Cloudflare retains afterwards (3 days on Workers
Free, 7 days by default on Workers Paid) cannot be opened. Anyone with access to the
Cloudflare account can see the params (Cloudflare's documentation does not say who can read instance state, so we assume every account member and every API token with Workflows access can; see [Workflow limits](https://developers.cloudflare.com/workflows/reference/limits/), and we do not delete instances early because the sealed copy is already dead), which hold ids and that sealed blob only; step results
hold counts, never feature values or model output. And investigations created before
encryption shipped, if any remain, are not encrypted at all.

## 7. Where the data goes

| Where | What |
|---|---|
| **Cloudflare** | Runs the Workers, the archive (R2) and the database connection, and keeps request logs. |
| **Vultr** (our server host) | Runs the database and the ingest and PDF containers. The PDF container handles a fully decrypted evidence packet while it renders it. |
| **The AI gateway you name, and the model provider behind it** | When you run attribution: the investigation id, handles and platforms, your basis statements, control accounts, time bounds, and the full signal table. |
| **The platform's image CDN** | On Twitter/X ingest, **our** servers fetch the images referenced in your upload in order to hash them. The CDN sees our address, not yours. |

We do not sell data, share it for advertising, or send it to data brokers. There is no email,
webhook or analytics call anywhere in the code.

> **DECISION (Conrad, #318 section 8 item 4):** state the region the server runs in, and whether
> provider backups or snapshots are enabled. `[CONFIRM: region and backups]`

## 8. Retention and deletion

**Nothing expires on its own.** There is no scheduled purge.

| Action | What happens |
|---|---|
| Remove a seed | It is marked removed. The row stays. |
| Seal an investigation | It becomes read-only, permanently. **It can no longer be deleted**, and there is no unseal. |
| Delete an active investigation (needs your token) | Its database rows are deleted, and its manifest and signature log are deleted from the archive. |
| Archived artifacts | Encrypted objects under that investigation are deleted with it. Legacy `sha256/` objects are kept, because an older investigation may share them. |
| Lose your token | The encrypted content is unreadable for good. The unencrypted rows stay, and you can no longer delete them. |

Two consequences we would rather state than have you discover:

- **Deleting an investigation removes its encrypted archive and its manifest.** Legacy
  plaintext objects at the old content-addressed paths are kept. Those paths can still be
  shared with an older investigation.
- **Backups are copies that deletion does not reach**: any backup of the database or the
  archive, and any snapshot of the server.

**Do not upload anything you need to be erasable.**

> **DECISION (Conrad, #318 section 8 item 3):** a fixed retention window, and whether unreferenced
> artifacts should be collected.

## 9. If an account of yours is in someone's investigation

You did not choose to be here, and you are owed a straight answer about what we can do.

- **Write to** `common-thread@skyphusion.org`.
- **What we can do:** search the unencrypted records for a handle and tell you whether it
  appears.
- **What we cannot do:** read the encrypted content of any investigation, tell you who created
  it (we do not know), or reliably find archived artifacts once the investigation that pointed to
  them has been deleted.
- **If you are a member of a group this tool must never be pointed at**, see
  [ACCEPTABLE-USE.md](ACCEPTABLE-USE.md) and report it with the subject prefix `[ABUSE]`.

> **COUNSEL (#318 section 9 items 1 to 4):** what rights you have in law, and what we are obliged
> to do about them, depends on questions we have not had answered. We will not promise a legal
> right we have not confirmed we can honour.

## 10. Our role, and the legal basis

> **COUNSEL (#318 section 9 items 1 to 3).** The earlier disclosure described the visitor as the
> controller and the host as a processor. **That framing is withdrawn pending advice.** The host
> decides which features are derived, how long data is kept and what cannot be deleted; it shares
> artifacts across investigations; and it fetches images itself. Those are not the acts of a party
> that only follows instructions. Whether the host is a controller, a joint controller or a
> processor, and on what legal basis, is for counsel.

## 11. Security and breach

Access is by capability token, compared in constant time. Investigations cannot be listed. The
containers are reachable only over a private network. See
[ENCRYPTION-AT-REST.md](ENCRYPTION-AT-REST.md) for the threat model, including what it does not
protect against.

> **COUNSEL:** breach notification duties. We have no contact details for visitors, which limits
> who we could notify.

## 12. Legal process

See [TERMS.md](TERMS.md) section 14 for what we could and could not produce.

## 13. Children

> **DECISION / COUNSEL:** the minimum age for visitors.

Investigating an account run by a minor is prohibited, and meeting one is a stop condition
([ACCEPTABLE-USE.md](ACCEPTABLE-USE.md)). There is no technical gate behind that rule. It depends
on you.

## 14. The one exception to hands-off

We do not monitor what visitors do. The product-wide
[privacy commitment](PRIVACY-COMMITMENT.md) states the single bright-line exception to that, and
it applies here.

## 15. Changes

This document is versioned in this repository. The git history of this file is the change log,
and it is public.

---

**Status:** HISTORICAL draft revision; the hosted instance it described was retired 2026-11-09 (#318, #351). Where this document and the code disagree, the code
is what actually happens, and the document is the defect.
