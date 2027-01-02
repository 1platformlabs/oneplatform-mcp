# One Platform MCP server

Connects a coding agent to the One Platform documentation and to the One Platform API with your own keys, on
**QA by default**.

## Tools

Three documentation tools work without keys: `docs_search`, `docs_get_page` and `api_get_operation`. The
documentation itself is written in Spanish. With keys, the server adds the API tools, grouped by product vertical
(*toolset*):

| Toolset | What the agent can do |
|---|---|
| `account` | Profile, balance history, consumption, businesses, branches (**edit** a branch: name, pickup point, FEL establishment) and notices. Always enabled: this is where the `businessId` comes from |
| `payments` | Payment links (list, view, **create** and **cancel**), transactions and embedded checkout domains (list, **register** and **remove**) |
| `payouts` | Withdrawable balance, movements, withdrawals, withdrawal methods (masked) and charges that can move to the withdrawable balance (read only) |
| `subscriptions` | The business's plans, subscriptions and customers; **create, edit, publish and archive** plans, **create and edit** customers, **issue** an invitation and **cancel** a subscription |
| `terminal` | Card terminal requests, their status and the detail of a terminal payment; **create, correct and withdraw** a request (submission and documents stay in the dashboard) |
| `invoicing` | Electronic invoices and whether a business can already issue them (read only: the MCP does not issue, void or repair the signature) |
| `shipping` | Shipments and the courier catalogue of states and cities (read only: the MCP does not dispatch) |
| `sites` | Sites, articles, generation jobs, categories and search performance; content sites: modules, referral links and clicks, standard pages, theme, publishing conditions, directory listings and reports (read), and **import directory listings** (always rehearse with `dry_run` first); **create** a site on a domain you own, read and **check** its connection, **point** its domain where the platform asked, and **set** the directory's categories, fields and sources |
| `analytics` | Analytics status, property, streams, dimensions, key events, tag and metrics; ad status, accounts, revenue, alerts and policy issues; heatmap sites, maps and snapshots (read only) |
| `email` | Transactional email senders, templates, quota and messages; business email conversations, per-address mailbox (`address_id`, `folder`) and per-folder counts; a domain's addresses; **send** a new conversation and **reply** to one |
| `domains` | Domains, availability, prices, transfers and email records; **buy** a domain (charges the balance right away) |
| `telemetry` | Projects, errors, latest event, logs, performance and usage; **mark an error** as resolved or ignored |
| `sales` | Readiness, channels, offers, leads, board and funnel report |
| `agents` | Agents, catalog, tools, budget, runs and pending actions; read one agent and **edit** it (name, persona, instructions); **stop** a run; **install** one from the catalog, assign its sites, set its **budget** (authorizes spending) and its target keywords; read the **content plans** with their topics and **discard** a topic (approving it stays in the dashboard); knowledge base sources, usage and sync selection, and **try a search** in it (charged per search) |
| `scheduling` | Calendar, visits, free slots, advisors and booking links; **book, move, reassign, complete and cancel** a visit; **get** the booking link of a record or an offer's own link (without revoking the current one) |
| `social` | Settings, portfolios, connected accounts, a page's public profile, posts, calendar, comments, analytics and approvals; **upload** an image or a video; **create and edit** a draft, **schedule** (or send for approval), **move** and **cancel** a post; **invite** an editor to the own portfolio and **accept** an invitation; **change** a page's description and website; read the daily **review** of the accounts, **run** it, and save its **settings** and decisions |
| `tasks` | Tasks, subtasks, the available-subtasks inbox and files; **create, edit and assign** tasks, **create** subtasks and **take or complete** a subtask |
| `studio` | Creative studio template catalog, orders, delivered pieces and their links, debts and presenters; **order** a piece (charged when it is delivered; photos as base64, never a URL) |
| `prospecting` | Goals, readiness, funnel, metrics and prospect list **without contact data**; **add** and **import** prospects (the MCP never approves or sends messages); goals with their own columns: goal types, board and cards (without the contact), **create** a type or a goal, **edit** a type, and **add, import, edit and move** cards |
| `coupons` | Coupons of the workspace and its stores: list, view and export a batch as CSV; **create** a workspace coupon and **edit** it (pause, reactivate or archive) |
| `ads` | Advertising status per network, the workspace's effective limits and, for an administrator, the search accounts that can be linked (read only: linking, funding, publishing, pausing and budgets stay in the dashboard) |
| `data` | Data catalog, queries over your own copies (merchants, charges, transactions, funnel, invoices, your stores' sales) and the list of dashboards (read-only: the MCP creates no dashboards and no deliveries) |

All toolsets are listed by default. For a client that supports few tools, pick the verticals you use:
`ONEPLATFORM_TOOLSETS=payments,shipping` (local) or the `X-OnePlatform-Toolsets: payments,shipping` header (hosted).
`all` lists everything. The Spanish names used up to 0.3.0 (`cuenta`, `pagos`, `envios`…) are still accepted as
aliases.

Writes (in bold) do not charge balance on the spot, do not issue tax documents and do not move money, and the
client asks for confirmation before running them. Four known exceptions, the same as in the dashboard: buying a domain
(`registerDomain`) charges the balance right away and demands the confirmed price (`expected_total`; if it went up nothing is charged) and a
`request_id` so a retry does not buy twice; booking,
moving or cancelling a visit sends the scheduling notices to the person and the advisor, scheduling a post
queues it to go out on the network on the chosen date, when it is charged (cancelling it before costs nothing), and
a knowledge base search (`searchKnowledge`) charges one search from the balance on every call, also when nothing is
found (US$0.02 at the time of writing; the tool description states it).
Sending e-mail (`createMailThread`, `replyToMailThread`) reaches other people and cannot be unsent: the tool tells the
model to show recipients, subject and body first; it takes plain text only, without hidden copies or attachments. A new
conversation demands a `request_id`; a reply has no retry key in the API, so read the thread before sending again.
`createSocialPost` and `createCoupon` demand a `request_id` too, so a retry does not create a second one.
The social review (`getSocialReview`, `runSocialReview` and three settings tools) is off until the platform team switches it
on for the workspace (`409 social_review_disabled`). Running it can correct public links and open tasks; none of the five
charges.
`updateSocialAccountPageProfile` is public at once: the server reads the page first, writes nothing if it cannot, and
answers with the previous values. A new picture or cover is uploaded with `uploadSocialMedia` (JPEG or PNG) and passed by id;
the old one is only a temporary address, so download it first if it may be needed again.
Publishing right away, approving, replying to comments and paying stay outside the MCP. Ordering a studio piece (`createStudioOrder`) charges nothing on the spot: the price the person confirmed (`expected_amount`) is sealed and charged when the piece is delivered; its 1 to 5 photos travel as base64 text (JPEG, PNG or WebP, 10 MB in total) and the server never downloads a URL. The call demands `expected_amount` and a `request_id` (one per confirmed piece, the same on every retry): the Idempotency-Key is sha256 of the user key and that id, so a retry returns the existing order. A model can only write small images as arguments: large ones need a client that fills the argument from the file. In
`prospecting`, approving, sending, marking as sent, changing the mode, handing over to sales, excluding companies
and reading contact data also stay outside: drafts are reviewed by a person in the dashboard. The measurements of a search opportunity stay outside too: they come from a measured source, never from a model. In `coupons`, balance
redemption, the stores' redemption protocol, batch issuance and creating a store coupon (which may charge its fee)
stay outside; a store's coupons can be read but are edited only in the dashboard. In the knowledge base, uploading, reindexing and deleting a source (indexing is
charged and deleting does not refund it) and changing which FAQs and sites stay in sync also stay outside. In `social` the tools work on the
person's own portfolio unless `space_owner_id` (from `listSocialSpaces`) names one they are an active member of; the API
applies their role there. Images are uploaded here (JPEG, PNG or WebP, 10 MB). A video never travels in the arguments:
`createSocialMediaUpload` answers one signed address per part, the client sends each part there with a plain `PUT`, and
`completeSocialMediaUpload` gives the id; a client that cannot send an HTTP request uploads it in the dashboard. Inviting an admin, changing a
role, removing a member and leaving a portfolio stay in the dashboard. Making a draft from a studio piece, a site blog post or a sales offer stays in the dashboard (those drafts are
recorded as made there; an agent writes its own draft with `createSocialPost`), and so do the balance forecast and
turning a comment into a sales lead. In content sites, transferring or renewing a domain, choosing nameservers, switching modules on or off, writing referral links, pages, themes and single listings, settling reports, and the public `/sites/{slug}` reads stay outside. The exact list is in
[`tools.manifest.json`](tools.manifest.json) and what can never be exposed, in [`denylist.json`](denylist.json):
administration, credentials, webhooks, charges, tax issuance and money movements. Payouts are read only; the only domain write is the purchase (`delegateWebsiteDomain` only sends the nameservers the site's own check asked for). `startTenantProvisioning` creates a catalogue site on a domain you own (content only, never a store); follow it with `getTenantProvisioning`. Triggering an agent run, building one from scratch, deleting agents or keywords, approving a content plan topic, creating or archiving a plan and writing an article on demand stay outside.

“Resend link” (`sendPaymentLinkAgain`, VD-30) is explicitly excluded: it emails a customer and needs a person's
action in the dashboard. The `data` toolset only keeps reads. The idempotent creation of the starter dashboard
(`initializeDataDashboard`) is excluded too: listing dashboards from the MCP does not create the starter dashboard
or its seed mark. `queryData.time_field` can query by creation date (`created_date`) or payment date (`paid_date`)
when the dataset's catalog allows it; it keeps `local_date` by default for existing dashboards.

## Local use (stdio)

```bash
ONEPLATFORM_APP_KEY=ak-XXXX… ONEPLATFORM_USER_KEY=sk-XXXX… npx -y @oneplatformlabs/mcp
```

| Variable | Value |
|---|---|
| `ONEPLATFORM_APP_KEY` | App key (`ak-…`). Optional: without keys only the documentation tools are available |
| `ONEPLATFORM_USER_KEY` | User key (`sk-…`) |
| `ONEPLATFORM_ENV` | `qa` (default) or `prod` |
| `ONEPLATFORM_TOOLSETS` | Optional: comma-separated verticals to list (default: all) |

Per-client setup: https://developer.1platform.pro/docs/saas/1platform-api/integrar-con-ia

## Hosted use (HTTP)

`node dist/cli.js --http` serves stateless Streamable HTTP on `POST /mcp` and `GET /healthz`. Keys arrive in
`X-OnePlatform-App-Key` and `X-OnePlatform-User-Key` on every request; the environment is set by `ONEPLATFORM_ENV` at
startup. Limits: 30 requests per minute per IP, 120 per key pair and 256 KiB per body (a tool call that takes files may
reach about 13.6 MiB, with valid keys and a declared `Content-Length`, one at a time: 429 if the same keys already have
one in flight, 503 if somebody else does, both with `Retry-After`. That body has 60 s to arrive, or the answer is 408 and the connection is closed).

| URL | API |
|---|---|
| `https://mcp-qa.1platform.pro/mcp` | QA |
| `https://mcp.1platform.pro/mcp` | Production |

The URL decides the environment; no header or parameter changes it.

```bash
claude mcp add --transport http oneplatform https://mcp-qa.1platform.pro/mcp \
  --header "X-OnePlatform-App-Key: $ONEPLATFORM_APP_KEY" \
  --header "X-OnePlatform-User-Key: $ONEPLATFORM_USER_KEY"
```

### Deployment

| Variable | Value |
|---|---|
| `ONEPLATFORM_API_URL` | Internal API URL of the same environment (`http(s)://host[:port]/api/v1`). Without it, the public one |
| `MCP_TRUSTED_PROXY_CIDRS` | Trusted public hops in addition to the private ones (`["185.125.168.236/32"]`). An invalid entry, or one wider than /16 (IPv4) or /32 (IPv6), stops the process |

The client IP is resolved behind Cloudflare and the front door with a port of the API's resolver
([`src/http/client-address.ts`](src/http/client-address.ts), shared vectors in
[`test/vectors/client-address.json`](test/vectors/client-address.json)). That IP rate-limits the client in the MCP
and travels to the API as the only `X-Forwarded-For` entry, written anew and never copied from the request: the
container calls the API over the private Docker network, so the API counts one bucket per client.

That network is `mcp-net-{qa,prod}`: the Core compose creates it with an explicit subnet and only the API and this
container are on it (until #6 the MCP shared the telemetry engine's network). That is why the Core deploys first:
without the network, `up` fails and the deploy goes back to the previous image. An old Core branch on QA takes the
API off the network until it brings in `main`.

`deploy/compose.{qa,prod}.yml` and [`deploy/remote-deploy.sh`](deploy/remote-deploy.sh) (forced command of the deploy
key: `<qa|prod> <main sha>` or `<qa|prod> rollback`); the `Deploy hosted MCP` workflow deploys QA and then production
on every push to `main` when the `MCP_DEPLOY_ENABLED` variable is `true`.

## Documentation freshness

The documentation tools read the `llms.txt`, the Markdown pages and the OpenAPI published by the portal, with a
ten-minute cache. The portal must publish its updated contract for `api_get_operation` to return it; reinstalling the
MCP package does not fix an outdated specification on the portal.

`npm run check:docs-freshness` compares the portal's paths, operations, schemas and authentication with the live
API. It fails on differences or download errors, with no silent fallback; each download has 120 s and a single retry
on a network error or timeout (not on an HTTP error). It ignores prose and sanitized examples; it does not replace
editorial review. It no longer runs in GitHub Actions: run it locally (`/local-checks`, `npm run check:docs-freshness`).
To verify a candidate portal, set `ONEPLATFORM_DOCS_OPENAPI_URL` to its OpenAPI; for a local bench you can also set
`ONEP_API_OPENAPI_URL`. Those URLs are never printed.

Tool generation (`fetch-openapi` and `check:tools`) uses the API's public OpenAPI directly, so an outdated copy on
the portal cannot hide changes to the executable tools. The allowlist, the toolsets and the write limits stay in
`tools.manifest.json` and `denylist.json`.
