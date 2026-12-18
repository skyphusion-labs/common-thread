# Apify platform policy

**Not legal advice.** Ernst wrote this review. Ernst is the project's legal-affairs helper and is
not a lawyer. This document is research. It gives a project ruling for each platform. A ruling says
what the project documents as supported. It does not say that a collection is lawful where you
are. The project has no lawyer gate. If you rely on collected data in a dispute, consult counsel
(paper §5.3.5, §10.4).

Review date: 2026-12-18. Issue: [#502](https://github.com/skyphusion-labs/common-thread/issues/502).
All sources were read on 2026-12-18. The [source list](#sources) gives each URL, its stated date,
and how this review read it.

Conrad decided two points on 2026-12-18, after the review:

- **X is not supported.** Completed-run import has no X Actor. See [X](#x).
- **The import refuses a logged-in run.** See
  [How the import refuses a logged-in run](#how-the-import-refuses-a-logged-in-run).

## Scope

Completed-run import reads a finished Apify run from the Actors pinned in
[`apify-run-actors.ts`](../implementation/ingest/apify-run-actors.ts). The platforms are
Instagram, Reddit, Bluesky, Mastodon, TikTok, YouTube and public Facebook Pages. X is not one of
them. The [X](#x) section states why and what to do instead.
[APIFY-ACTOR-COVERAGE.md](APIFY-ACTOR-COVERAGE.md) holds the Actor selection and the test status
of each mapping. This document does not change that status. A ruling here is about terms and
policy only. It does not say that a field mapping is correct.

## Who does what

Four parties take part. Common Thread does not run a scraper.

| Party | What it does | What binds it |
| --- | --- | --- |
| Actor developer (Apify calls this the Creator) | Its code sends the requests to the platform. | The platform terms, if it accepted them or if they reach a visitor. The Apify Store Publishing Terms. |
| Apify | Hosts the run and its storage. | Its own terms. Apify states that Actors are not part of its services (General Terms 3.1). |
| Investigator | Chooses the accounts and dates, starts the run on their own Apify account, and pays for it. | The Apify terms. The platform terms, if the investigator has an account on that platform or if the terms reach a person who causes a collection. Data protection law where it applies. |
| Operator of a Common Thread instance | Reads the finished dataset from Apify with the investigator's credential. Stores the projected rows. | The law that applies to stored personal data. The operator does not access the platform for this import. When a user uploads an X export file, the operator's server fetches images from the X image CDN ([PRIVACY.md](PRIVACY.md) section 7). |

Apify puts the compliance duty on the investigator. These are its words:

- "You decide what to scrape and how to use the results. Compliance with applicable laws, target
  website terms, and data protection regulations for the data you collect is your responsibility."
  (Shared responsibility model)
- "You are solely responsible for conducting your own due diligence on the Community Actor's code
  (if available), reputation, and functionality before use." (Actor Terms 9.3)
- "You are responsible for: (i) ensuring you have a lawful basis under applicable data protection
  law for any personal data processing carried out through the Actor" (Standard Actor Contract
  5.2.4). Under that contract the investigator is the controller and the Creator is a processor
  (5.2.1).
- The investigator indemnifies Apify for claims that arise from the investigator's use of an Actor
  (Actor Terms 7.1).

Two limits on this table:

- **A platform contract binds the people who agree to it.** Whether a platform's terms bind an
  investigator who has no account there, or who never visits the site, is a question of law. It
  differs by country. This review does not answer it. Two United States district court cases
  (Meta Platforms v. Bright Data, N.D. Cal. No. 23-cv-00077, order of 2024-01-23; X Corp. v. Bright
  Data, N.D. Cal. No. 23-cv-03698, order of 2024-05-09) are reported to have gone against the
  platform on logged-out collection of public data. This review read summaries of those orders. It
  did not read the orders. Do not rely on them without counsel.
- **Some terms reach past the party that sends the request.** Reddit's terms cover a person who
  causes a collection. The Reddit section quotes them.

## Rules for every platform

1. **Public data only, with no login.** Import a run only if the Actor collected what a
   logged-out visitor can see. Do not import a run that used a cookie, a session token, a password
   or an account. A logged-in run breaks the platform terms in your own name. It also gives your
   platform credential to a third-party Actor. Apify states that "the Creator will have access to
   and control over any Actor Inputs you provide" (Actor Terms 9.4). **A logged-in run is not
   supported on any platform, and the import refuses one.** See
   [How the import refuses a logged-in run](#how-the-import-refuses-a-logged-in-run).
2. **Stay in scope.** Collect the seed accounts and the dates that the investigation states. Turn
   off comments, follower sections and media downloads unless the investigation needs them.
3. **Protected populations and minors.** The limits in [ACCEPTABLE-USE.md](ACCEPTABLE-USE.md)
   apply to collection, not only to attribution. An account that a minor operates is a stop
   condition.
4. **A collection against platform terms needs the context in paper §10.4.** The paper defends
   collection in the contexts that the methodology supports. A use outside those contexts needs
   its own justification.
5. **Prefer an official interface when one fits.** Each platform section names it. Completed-run
   import reads Apify runs only. Data from an official interface needs the manual upload path or
   its own adapter.

## How the import refuses a logged-in run

Rule 1 is enforced in code for completed-run import. For every pinned Actor, the import reads the
run's input record before it accepts the run. The input record is the `INPUT` record in the run's
key-value store at Apify.

- **Login material is refused.** The import answers `422 apify_logged_in_run` and stores nothing
  if the input holds login material. Login material is:
  - a key at any depth with a login name and a value that is set. A login name is one of
    `cookie`, `cookies`, `session`, `sessionToken`, `sessionId`, `login`, `password`, `passwd`,
    `auth`, `authorization`, `bearer`, `token`, `accessToken`, `credentials`, `apiKey`, `csrf`
    and `sid`. It is also a name that contains `cookie`, `password`, `passwd`, `sessionId`,
    `sessionToken`, `accessToken`, `authToken`, `apiKey`, `csrf`, `bearer`, `authorization`,
    `authHeader` or `credential`. It is also a name that ends with `token`, `session`, `secret`,
    `jwt` or `pwd`. Case, `-`, `_` and spaces do not count. A value is set if it is a string, a
    list or an object that is not empty, a number that is not zero, or `true`.
  - a `headers` or `payload` field that is set on an item of a `startUrls` list, for every
    Actor. A public run does not need these fields.

  [API.md](API.md#logged-in-runs-are-refused) holds the rule that the code applies. If this list
  and API.md differ, API.md is correct.
- **A run that cannot be checked is refused.** The import answers
  `422 apify_input_unverifiable` if the run has no input record, if the record is larger than
  64 KiB, if the record is not a JSON object, or if the record is nested deeper than 32 levels.
  It gives the same answer for a run that Apify resurrected (`stats.resurrectCount` above 0),
  because the input of a resurrected run can be replaced before the restart. The import does not
  assume that a run with no readable input was a public run.
- **The answer shows key names only.** The import never repeats an input value. A key name that
  can hold a secret shows as `?`.
- **An X run is refused.** The import answers `422 apify_x_not_supported` for a run of an X
  Actor and for a request that selects X. See [X](#x).

Limits of this check:

- **It reads key names.** It does not know what an Actor does with a field, and it does not read
  string values. A login field with a name that is not in the list passes. A harmless field with
  a name in the list is refused. Use an Actor input with no such field.
- **It does not look inside `customLabels`.** The user chooses the key names in that field, so
  the import skips them. A login that is hidden there is not found.
- **It cannot see inside the Actor.** An Actor developer can use accounts of its own. The input
  record does not show that.
- **It reads the record that Apify holds now, not the input that the Actor read.** Apify keeps
  no fixed copy of a run's input. A person who holds the Apify token can overwrite the input
  record. The import refuses a run if the input store changed more than 60 seconds after the run
  finished ([API.md](API.md#post-investigationsidingestapify-run)). It cannot refuse a change
  that was made while the run was in progress, or in those 60 seconds. A person can start a run
  with a login, replace the input record before the run finishes, and the import will accept
  the run. So the check finds an honest mistake. It does not stop a person who holds the token
  and hides a login.
- **It covers completed-run import only.** A JSON file that you upload has no run record to read.
  For an uploaded file, rule 1 depends on the investigator.

The check stops a mistake. It does not prove that a collection was public, and it does not stop
a person who gives false input on purpose. The duty in rule 1 stays with the investigator.

## Rulings

| Platform | Ruling | Reason |
| --- | --- | --- |
| X | Not supported | The X terms prohibit scraping without written consent. Common Thread does not connect to X collection. |
| Instagram | Supported with a warning | The terms prohibit automated collection without permission. The research tool is limited to qualifying research organizations. |
| Reddit | Supported with a warning. A run that used `sessionToken` is not supported, and the import refuses it. | The terms prohibit scraping without written consent and reach a person who causes a collection. An Actor that took a login cookie (trudax/reddit-scraper-lite) is no longer accepted. |
| Bluesky | Supported | The terms that this review read hold no ban on automated collection. The public API serves author feeds with no login. |
| Mastodon | Supported with a warning | There is no single set of terms. Each instance sets its own. The public API serves public posts with no login. |
| TikTok | Supported with a warning | The terms prohibit all automated extraction. The research API is limited to qualifying researchers. Many users are minors. |
| YouTube | Supported with a warning | The terms prohibit automated access and the harvest of usernames. A free official API covers the same public data. |
| Facebook Pages | Supported with a warning | The terms prohibit automated collection without permission. Public Pages only. |

One platform is ruled "not supported" as a whole: X. One mode is "not supported" on every
platform: a logged-in run (rule 1). That includes a Reddit run that used a session token. The
import refuses a logged-in run.

"Supported with a warning" means: the project documents the import, the collection is against
the platform's stated terms, and the investigator accepts that risk. The risk includes loss of
the investigator's own account on that platform and a claim by the platform.

### X

- **Terms.** The X Terms of Service state: "crawling or scraping the Services in any form, for any
  purpose without our prior written consent is expressly prohibited". The summary states: "you
  cannot scrape the Services without X's express written permission". The page shows a version
  effective 2026-10-09 and a version effective 2027-01-17. Both hold these words.
  The terms also set liquidated damages for access to more than 1,000,000 posts in 24 hours.
- **Ruling.** Not supported. Because of X's terms of service, Common Thread does not connect to X
  collection. Completed-run import has no X Actor. The two X Actors that it had,
  `apidojo/twitter-scraper-lite` (`nfp1fpt5gUlBwPcor`) and `apidojo/twitter-user-scraper`
  (`V38PZzpEgOfeeWvZY`), are removed. The import refuses a run from either Actor, and a request
  that selects X, with `422 apify_x_not_supported`.
- **If you want X data.** Run the collection yourself, directly in
  [Apify](https://apify.com/store), under your own Apify account and on your own responsibility.
  Common Thread does not start that run, read it from Apify, or check it. Read the X terms and
  the Apify terms before you run it.
- **JSON upload stays.** If you export a dataset file from Apify, you can upload it. The upload
  path is supported as before ([API.md](API.md#ingest-apify)). The rules for every platform apply
  to the file. Prohibited use 9 in [ACCEPTABLE-USE.md](ACCEPTABLE-USE.md) covers every import
  path.
- **API alternative.** The X API is paid per use. The X Developer Agreement (last updated
  2026-04-27) states that, unless X approves in writing, a developer shall not use X Content for
  "conducting or providing surveillance or gathering intelligence, including but not limited to
  investigating or tracking X users or X Content". So the official API does not clearly permit
  this use.

### Instagram

- **Terms.** The Instagram Terms of Use (effective 2025-01-01) state: "You can't attempt to create
  accounts or access or collect information in unauthorized ways. This includes creating accounts
  or accessing or collecting information in an automated way without our express permission,
  regardless of whether such automated access or collection is undertaken while logged-in to an
  Instagram account."
- **Who is bound.** The pinned Actor is `apify/instagram-post-scraper`. Its README states: "The
  Actor sees the logged-out version of the page". An investigator who holds an Instagram account
  accepted these terms.
- **API alternative.** Meta Content Library and its API cover posts from business and creator
  accounts, and from personal accounts that are verified or have at least 100 followers. Access is
  by application. The applicant must belong to an academic institution or to a not-for-profit
  whose core activity is scientific or public interest research.
- **Ruling.** Supported with a warning.

### Reddit

- **Terms.** The Reddit User Agreement (effective 2026-12-15) prohibits a user to "Access, search,
  or collect data from the Services or cause the access, search or collection of data from the
  Services by any means (automated or otherwise) ... except as permitted in these Terms or in a
  separate written agreement signed by Reddit (we conditionally grant permission to crawl the
  Services in accordance with the parameters set forth in our robots.txt file, but scraping the
  Services without Reddit's prior written consent is prohibited)".
- **Who is bound.** These terms define "you" as "any person or entity that accesses or uses the
  Services, whether or not through an Account, whether by automated, agentic or any other means,
  and whether acting on its own behalf or on behalf of another". The words "cause the access"
  point at the person who starts the run. Of the platforms in this review, these terms point most
  directly at the investigator.
- **The session token.** `trudax/reddit-scraper-lite` has an optional `sessionToken` input. Its
  README states that the Actor gets data "using authenticated session cookies". Its input text
  asks for "the value of your 'reddit_session' cookie from a dedicated Reddit account". A run with
  that input is a logged-in collection from an account that accepted the terms, and it gives a
  Reddit credential to a third party. **Not supported.** Measured 2026-12-18 (build 6.4.3): for a
  user profile the Actor logs "User profiles require a sessionToken" and returns 0 items, so it
  cannot supply a user's history without a login. Completed-run import no longer accepts it; a run
  of it returns `422 unsupported_apify_run`. `harshmaur/reddit-user-scraper` states "no login or
  cookies".
- **Enforced by the import.** The import refuses the Actor itself. Its general input check still
  refuses any run whose input holds login material with `422 apify_logged_in_run`. See
  [How the import refuses a logged-in run](#how-the-import-refuses-a-logged-in-run) for the
  limits of that check.
- **API alternative.** The Reddit Data API (terms last revised 2026-07-20) has rate limits. Its
  terms state that "commercial purposes, research in excess of rate limits, or ... any use that is
  not expressly permitted" needs a separate agreement with Reddit.
- **Ruling.** Supported with a warning for a public run. Not supported for a run that used
  `sessionToken`. The import refuses that run.

### Bluesky

- **Terms.** The Bluesky Terms of Service (last updated 2025-08-14) hold no clause on scraping,
  crawling or automated collection that this review found. The Developer Guidelines prohibit
  automated or bulk interactions that notify a user. A read of public posts is not an interaction.
  The guidelines also state: "All services must have a method for deleting content a user has
  requested to be deleted."
- **Who is bound.** The pinned Actor states that it "Uses public AT Protocol endpoints" with no
  login.
- **API alternative.** The public endpoint `public.api.bsky.app` returned an author feed with no
  credential on 2026-12-18 (HTTP 200 for `app.bsky.feed.getAuthorFeed`). The official interface
  serves the same data. An Actor is a convenience here.
- **Limit.** The archive keeps a post after its author deletes it. That is the purpose of an
  evidence archive. It is also contrary to what the network asks of services. Keep the collection
  narrow.
- **Ruling.** Supported.

### Mastodon

- **Terms.** Mastodon has no single operator. Each instance sets its own terms and rules. This
  review read the terms of one instance, `mastodon.social` (effective 2026-08-31). They hold no
  ban on automated collection that this review found. They tell the user: "Anyone, or any
  computer, might access your Content via RSS aggregators and readers, embed your Content in web
  pages and other media, or index and store your Content in search engines and databases." Other
  instances can and do set stricter rules. This review did not read them.
- **Who is bound.** The pinned Actor states that it uses "the public API" with "No authentication
  required". The Mastodon API documents `GET /api/v1/accounts/:id/statuses` as public for public
  posts.
- **API alternative.** The public API of the home instance is the official interface.
- **Warning.** Read the rules of each seed account's home instance before you collect. Many
  instances serve communities that [ACCEPTABLE-USE.md](ACCEPTABLE-USE.md) protects. The import
  accepts public posts only.
- **Ruling.** Supported with a warning.

### TikTok

- **Terms.** The TikTok Terms of Service for the United States (last updated 2026-07-15) prohibit
  a user to "scrape, crawl, export or otherwise extract any data or content in any form, for any
  purpose, from the Platform using any automated system or software, including automated 'bots,'
  except as approved in writing by TikTok USDS Joint Venture". This review did not read the terms
  for other regions.
- **Who is bound.** The two pinned Actors show no login input. Their READMEs name a "login wall" as
  a reason for empty results. An investigator who holds a TikTok account accepted these terms.
- **API alternative.** TikTok Research Tools accept applicants from academic institutions in the
  United States, EEA, United Kingdom, Canada or Switzerland, and some not-for-profit research
  bodies. A pro se litigant or a small newsroom does not qualify on the published criteria.
- **Minors.** The terms describe a separate "Under 13 Experience", and the general service admits
  users from age 13. Expect accounts that minors operate. That is a stop condition.
- **Ruling.** Supported with a warning.

### YouTube

- **Terms.** The YouTube Terms of Service (effective 2023-12-15) do not allow a user to "access
  the Service using any automated means (such as robots, botnets or scrapers) except (a) in the
  case of public search engines, in accordance with YouTube's robots.txt file; or (b) with
  YouTube's prior written permission". They also do not allow a user to "collect or harvest any
  information that might identify a person (for example, usernames or faces), unless permitted by
  that person or allowed under section (3) above".
- **Who is bound.** The two pinned Actors show no login input. A Google account holder accepted
  these terms. The comment Actor returns the channel IDs and names of every commenter on a video.
  The import keeps only comments from seed channels. Apify keeps the full dataset.
- **API alternative.** The YouTube Data API is free within a default quota. Google states the
  default as 100 `search.list` calls and "10,000 units per day combined for all other endpoints"
  (uploads excluded). It returns channel uploads and comment threads. It has its own terms. This is the strongest
  official alternative among the platforms in this review. Use it when you can. The completed-run import
  does not read it.
- **Ruling.** Supported with a warning.

### Facebook Pages

- **Terms.** The Meta Terms of Service (effective 2025-01-01) state: "You may not access or
  collect data from our Products using automated means (without our prior permission) or attempt
  to access data you do not have permission to access, regardless of whether such automated access
  or collection is undertaken while logged-in to a Facebook account."
- **Who is bound.** The pinned Actor is `apify/facebook-posts-scraper`. Its input has no cookie or
  login field. An investigator who holds a Facebook account accepted these terms.
- **API alternative.** Meta Content Library covers public Pages. Access has the same limits as for
  Instagram.
- **Scope.** Public Pages only. The import requires the numeric Page ID and rejects a row marked
  as a personal profile. Do not collect personal profiles, groups, friends lists or contact
  fields.
- **Ruling.** Supported with a warning.

## What Apify keeps

The run belongs to the investigator's Apify account. Common Thread reads it. Common Thread does
not control it.

- **The input and the dataset stay at Apify.** The input holds the seed accounts and the dates.
  That is a record of who you investigate. The dataset holds every row that the Actor returned,
  including rows that the import drops.
- **Retention.** Apify states: "Unnamed storages and Actor runs are deleted automatically when
  your plan's retention period ends. Named storages are retained indefinitely." On the free plan,
  "Your 10 most recent runs are retained for 4 months." A paid plan sets the period in billing
  settings.
- **The Actor developer.** "You acknowledge that the Creator will have access to and control over
  any Actor Inputs you provide. Apify has no control over or responsibility for how Creator of
  Community Actors handle or secure Actor Inputs or Actor Outputs." (Actor Terms 9.4). Eight of the
  ten pinned Actors come from independent developers. Two come from Apify.
- **Run sharing.** The account setting "Share run data with developers" lets the developer of a
  selected public Actor see the input and output of your runs. Apify documents it as opt-in. A
  report of an issue that includes a run URL also shares that run with the developer.
- **Access by ID.** With the account setting "Anyone with ID can read", a person who knows a
  dataset ID can read it with no token. Set General resource access to Restricted.
- **Apify staff and usage data.** Apify personnel "may access your Account and Customer Data
  solely to resolve issues" (General Terms 4.4). Apify's "Usage Data" includes "information
  derived from Actor Inputs, Actor Outputs" (General Terms 1.8).
- **Permission level.** All ten pinned Actors showed limited permissions on 2026-12-18. A
  developer can change that. Check the Store page before each run.

Limits:

- **Deletion is separate on each side.** Deletion of an investigation in Common Thread does not
  delete the run or the dataset at Apify. Deletion at Apify does not delete the Common Thread
  archive.
- **The platform's view.** The platform sees requests from the Actor's infrastructure. This review
  cannot see what each Actor sends, or whether a developer uses accounts of its own. All ten
  pinned Actors hide their source code.
- **Connect Apify asks for full API access.** A scoped token that can read one run and its dataset
  gives Common Thread less. See [DEPLOYMENT.md](DEPLOYMENT.md#connect-apify-on-the-web-worker).
- **Provenance.** [API.md](API.md#post-investigationsidingestapify-run) states what the run and
  dataset IDs can and cannot show.
- **Creator terms.** The Standard Actor Contract applies unless a developer publishes its own
  terms on the Actor's Store page. The public Actor metadata does not show which applies. Read the
  Store page.

## Text for the UI before the first import

This is proposed text. This pull request does not change `web/worker.js`. Show the text before the
first completed-run import in an investigation, with a control that the investigator must select.

> **Before you import an Apify run**
>
> - You ran this collection on your own Apify account. You are responsible for it. Common Thread
>   did not run it and cannot check how the Actor collected the data.
> - Most platforms prohibit automated collection in their terms. Read the
>   [platform policy](https://github.com/skyphusion-labs/common-thread/blob/main/docs/APIFY-PLATFORM-POLICY.md)
>   for this platform.
> - Import only a run that collected public data with no login, cookie or session token. The
>   import reads the run input and refuses a run that holds login material.
> - Import only accounts in your stated scope. Do not import accounts of minors or of the
>   protected groups in the Acceptable Use policy.
> - Apify keeps the run input and the full dataset under your account. If you delete this
>   investigation, the copy at Apify stays. Delete it in Apify.
> - An imported run is a partial collection. A missing post does not show a deletion.
>
> [ ] I have read this, and this collection is mine to answer for.

One line for each platform, to show when the platform is selected:

| Platform | Line |
| --- | --- |
| Instagram | Instagram prohibits automated collection without permission. Use a logged-out run only. |
| Reddit | Reddit prohibits scraping without written consent, and its terms cover a person who causes a collection. The import refuses a run that used a session token. |
| Bluesky | Bluesky serves public posts through a public API. Keep the collection narrow. |
| Mastodon | Each Mastodon instance has its own rules. Read the rules of the home instance first. |
| TikTok | TikTok prohibits all automated extraction. Stop if an account belongs to a minor. |
| YouTube | YouTube prohibits automated access. The free YouTube Data API returns the same public data. |
| Facebook | Meta prohibits automated collection without permission. Public Pages only. No personal profiles. |

X is not in the platform list for completed-run import. Where a user looks for X, show this line:

> Common Thread does not connect to X collection, because of X's terms of service. To use X data,
> run the collection yourself in Apify, under your own account, and upload the JSON file that you
> export.

## What this review could not do

- It did not start an Actor run. It did not test what an Actor sends to a platform.
- It did not test the refusal of a logged-in run. That code came after the review. The section
  above states what the code is to do. The tests for it are in the code change.
- It read the Meta and Instagram terms through a fetch tool that returns the page text in short
  pieces. The quotes above join those pieces. Check them against the page before you cite them.
- It could not reach the Reddit Public Content Policy (HTTP 403) or the Bluesky rate limit and
  endpoint pages (redirects). It tested the Bluesky public endpoint instead.
- It read United States or English-language terms. Terms for other regions can differ.
- It read summaries of the two court orders, not the orders.
- It read one Mastodon instance's terms.
- It did not find Creator-specific terms for the pinned Actors, and it did not open each Store
  page in a browser.
- Terms change. Reddit's terms changed three days before this review. X shows a new version for
  2027-01-17. Review this document again when a pinned Actor or a platform's terms change.

## Sources

All read on 2026-12-18. "Text" means this review downloaded the page and searched its text.
"Fetch tool" means a tool returned the rendered page text in pieces.

| Source | Stated date | Method |
| --- | --- | --- |
| [X Terms of Service](https://x.com/en/tos) | Effective 2026-10-09 and 2027-01-17 | Text |
| [X Developer Agreement](https://docs.x.com/developer-terms/agreement) | Last updated 2026-04-27 | Text |
| [X API pricing](https://docs.x.com/x-api/getting-started/pricing) | None shown | Text |
| [Meta Terms of Service](https://www.facebook.com/terms/) | Effective 2025-01-01 | Fetch tool |
| [Instagram Terms of Use](https://www.facebook.com/help/instagram/581066165581870) | Effective 2025-01-01 | Fetch tool |
| [Meta Content Library](https://transparency.meta.com/researchtools/meta-content-library) | None shown | Fetch tool |
| [Reddit User Agreement](https://redditinc.com/policies/user-agreement) | Effective 2026-12-15 | Text |
| [Reddit Data API Terms](https://redditinc.com/policies/data-api-terms) | Effective 2023-06-19, last revised 2026-07-20 | Text |
| [Bluesky Terms of Service](https://bsky.social/about/support/tos) | Last updated 2025-08-14 | Text |
| [Bluesky Developer Guidelines](https://docs.bsky.app/docs/support/developer-guidelines) | None shown | Text |
| [mastodon.social Terms of Service](https://mastodon.social/terms-of-service) | Effective 2026-08-31 | Text, through the instance API (`/api/v1/instance/terms_of_service`) |
| [Mastodon API, accounts](https://docs.joinmastodon.org/methods/accounts/) | None shown | Text |
| [TikTok Terms of Service, United States](https://www.tiktok.com/legal/page/us/terms-of-service/en) | Last updated 2026-07-15 | Text |
| [TikTok Research API](https://developers.tiktok.com/products/research-api/) | None shown | Text |
| [YouTube Terms of Service](https://www.youtube.com/static?template=terms) | Effective 2023-12-15 | Text |
| [YouTube Data API overview](https://developers.google.com/youtube/v3/getting-started) | None shown | Text |
| [Apify General Terms and Conditions](https://docs.apify.com/legal/general-terms-and-conditions) | Effective 2026-07-09 | Text |
| [Apify Actor Terms and Conditions](https://docs.apify.com/legal/actor-terms-and-conditions) | Effective 2026-07-09 | Text |
| [Apify Standard Actor Contract](https://docs.apify.com/legal/standard-actor-contract) | Version 1.0 | Text |
| [Apify Store Publishing Terms](https://docs.apify.com/legal/store-publishing-terms-and-conditions) | Last updated 2026-09-15 | Text |
| [Apify Acceptable Use Policy](https://docs.apify.com/legal/acceptable-use-policy) | Last updated 2026-02-20 | Text |
| [Apify Data Processing Addendum](https://docs.apify.com/legal/data-processing-addendum) | Last updated 2026-07-08 | Text |
| [Apify shared responsibility model](https://docs.apify.com/security/shared-responsibility) | None shown | Text |
| [Apify storage, data retention](https://docs.apify.com/storage#data-retention) | None shown | Text |
| [Apify general resource access](https://docs.apify.com/account/collaboration/general-resource-access) | None shown | Text |
| [Apify restricted access](https://docs.apify.com/actors/running/restricted-access) | None shown | Text |
| Apify Store metadata and default build README for each of the twelve Actors that were pinned on 2026-12-18 (`https://api.apify.com/v2/acts/<owner>~<name>` and `/builds/default`) | Build numbers as served on 2026-12-18 | Text |

On 2026-12-18 `apify-run-actors.ts` pinned twelve Actors, and their IDs matched the Store names in
its comments. The two X Actors were removed after this review. Ten Actors stay pinned.
