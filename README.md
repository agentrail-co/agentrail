<p align="center">
  <a href="https://www.agentrail.co">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/logo-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./.github/assets/logo-light.svg" />
      <img alt="Agentrail — Open-Source Agent Experience (AX) Platform" src="./.github/assets/logo-light.svg" width="280" />
    </picture>
  </a>
</p>

<h3 align="center">Open-core outside-in infrastructure for AI agents: 139-check local Agent Readiness CLI &amp; GitHub Action, passive cross-surface SDKs, deterministic journey linking, and self-hosted agent simulations.</h3>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="Apache-2.0 License" /></a>
  <a href="https://github.com/agentrail-co/agentrail/stargazers"><img src="https://img.shields.io/github/stars/agentrail-co/agentrail?style=flat" alt="GitHub Stars" /></a>
  <a href="https://www.npmjs.com/package/agentrail-cli"><img src="https://img.shields.io/npm/v/agentrail-cli" alt="npm agentrail-cli" /></a>
  <a href="https://github.com/agentrail-co/agentrail/actions/workflows/ci.yml"><img src="https://github.com/agentrail-co/agentrail/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://www.agentrail.co/docs"><img src="https://img.shields.io/badge/docs-agentrail.co-2563EB" alt="Docs" /></a>
  <a href="https://www.agentrail.co/research/following-the-agent"><img src="https://img.shields.io/badge/research-Following%20the%20Agent-111827" alt="Research Paper: Following the Agent" /></a>
  <a href="https://discord.gg/662VDDmDc"><img src="https://img.shields.io/badge/Discord-Join%20community-5865F2?logo=discord&logoColor=white" alt="Discord" /></a>
  <a href="https://x.com/agentrailco"><img src="https://img.shields.io/badge/X-%40agentrailco-000000?logo=x&logoColor=white" alt="X @agentrailco" /></a>
</p>

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-agentrail-co-agentrail-af79c270/badge.svg)](https://www.tensorblock.co/mcp/servers/github-agentrail-co-agentrail-af79c270)

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#research-and-benchmarks">Benchmarks</a> ·
  <a href="#packages-and-ecosystem">Packages</a> ·
  <a href="#open-source-vs-agentrail-cloud">Open Source vs. Cloud</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#contribute">Contribute</a>
</p>

---

## Why Agentrail

External AI agents move across your **docs → browser → auth → API → MCP server → CLI** without shared cookies, often without running JavaScript, and fail silently when OpenAPI schemas, `llms.txt`, OAuth metadata, or MCP tool descriptions drift. Traditional web analytics split one agent run into disconnected hits, basic scanners stop at `robots.txt`, and blanket bot blockers break paying customers' coding agents while missing multi-account farming rings.

| Problem                    | Traditional Stack (Web Analytics / Static WAF)     | Agentrail                                                                                                                                                                            |
| :------------------------- | :------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Pre-ship readiness**     | Manual checks or `robots.txt` / `llms.txt` linters | 139 checks across HTTP, OpenAPI, OAuth & MCP (`agentrail check` + PR Action + `--baseline` + `--fix-prompt`)                                                                         |
| **Cross-surface journeys** | Breaks without cookies or browser JS               | Passive edge/browser/server/CLI SDKs → deterministic proof-based linker in Core (`0 / 2,193` proof errors); probabilistic `prove → infer → abstain` linkage in Cloud (`0.750 B³ F1`) |
| **Agent testing & trust**  | Prompt-only evals or binary bot blocks             | Sandboxed multi-harness product simulations (9 harnesses, BYOK or Cloud) + Cloud Actor Trust starting in fail-open Shadow Mode                                                       |

---

## Quickstart

Nothing touches inline production traffic on day 1: `agentrail check` is read-only and contacts only the URL you scan, the open-source SDKs record passively without capturing request or response bodies by default, and Cloud Actor Trust starts in fail-open **Shadow Mode**.

### 1. Run a read-only Agent Readiness check (no signup, no Docker)

Requires **Node.js 22.12.0+**. Contacts only the site you scan (no Agentrail account, no telemetry, no update check).

```bash
npx agentrail-cli check https://example.com
```

Works on production, a PR preview, or a local dev server (`http://localhost:3000`). To test against the bundled synthetic site right away:

```bash
node examples/demo-site/server.mjs &
npx agentrail-cli check http://127.0.0.1:4321
```

Actual output from `agentrail-cli` `0.3.1` against `examples/demo-site/server.mjs` (the final `Cloud` line is printed text only — no request is sent to `agentrail.co`):

```text
  Agentrail Readiness 0.3.1   http://127.0.0.1:4321/
  Profile   local · HTTP only · User-Agent Agentrail-Readiness/0.3.1 (+https://www.agentrail.co/docs/guides/agent-readiness)
  Catalog   139 checks: 93 scored · 46 emerging (run and shown, never scored)
  Counted   35 of 93 scored checks; the rest are listed below and left out of the score

  Score 69/100 (C)   local profile; not comparable with Cloud leaderboard scores

  Layer      Weight  Score  Passed  Not counted
  discovery     20     67     2/3  2 not applicable · 2 need Cloud site facts · 3 Cloud-only lookups
  access        30     79   11/18  2 need Cloud site facts · 2 need --emulate-agents
  usability     40     63    8/14  22 not applicable · 6 need Cloud site facts · 1 Cloud-only lookup · 11 need a rendered page (Cloud; --browser planned) · 1 not observed · 1 not judged
  payments      10      —     0/0  5 not applicable

  Falling short (14; top 5 by score gain)
  ✗ ard-catalog             +8  No /.well-known/ard.json, no same-site rel="ard" link, and no legacy /.well-known/ai-catalog.json.
  ✗ oauth-support           +5  No OAuth or OpenID Connect server metadata found.
  ! content-no-js           +4  1 of 3 other pages read have almost no text without JavaScript, such as http://127.0.0.1:4321/pricing.
  ✗ api-error-model         +3  No error schema and no typed error responses in the API description.
  ✗ api-versioning-policy   +3  No versioning in the URL or headers and no deprecation markers.

  Not counted   29 not applicable · 10 need site facts Agentrail Cloud decides with a model · 4 Cloud-only lookups · 11 need a rendered page (Cloud; --browser planned) · 2 need --emulate-agents · 1 not observed by this run · 1 not judged by the scoring method
  Emerging      7 of 46 passed (not scored)
  More          --format markdown for the full list · --format json for CI · --fix-prompt for a coding agent
  Cloud         Full score (rendered pages, registry lookups, site facts): https://www.agentrail.co/agent-readiness
```

Catch regressions against a saved baseline or print a deterministic, template-rendered fix prompt for your coding agent:

```bash
# Save a baseline and exit 1 on any score drop or newly failing check
npx agentrail-cli check http://127.0.0.1:4321 --format json > baseline.json
npx agentrail-cli check http://127.0.0.1:4321 --baseline baseline.json

# Print only the fix-steps prompt (no model in the loop)
npx agentrail-cli check http://127.0.0.1:4321 --fix-prompt-only
```

<details>
<summary>CLI options, JSON excerpt, exit codes, and URL/port policy</summary>

```text
--docs <url>          Also read your docs site (a second surface).
--api <url>           Also read your app or API origin (the "app" surface).
--emulate-agents      Ask as named AI agents (ChatGPT-User and others) too.
--format <format>     table (default), json, or markdown.
--fail-below <n>      Exit 1 when the score is below n (0-100). Default 0.
--baseline <path>     Compare with an earlier --format json report; exit 1 on regression.
--fix-prompt          Append a template-rendered fix-steps prompt for a coding agent.
--fix-prompt-only     Print only that prompt (nothing when no check fell short).
--json-file <path>    Also write the JSON report to this file, whatever --format prints.
--timeout <seconds>   Stop reading after this long. Default 120.
--no-color            No ANSI colors (also NO_COLOR=1, or when not a terminal).
--quiet               Suppress the progress line on stderr.
--browser             Not available yet (waits until Chrome honors UrlPolicy at the socket).
```

Abridged `--format json` output from the same `0.3.1` run:

```json
{
  "tool": { "name": "agentrail-cli", "version": "0.3.1" },
  "url": "http://127.0.0.1:4321/",
  "score": 69,
  "grade": "C",
  "comparable": false,
  "profile": {
    "kind": "local",
    "browser": false,
    "userAgent": "Agentrail-Readiness/0.3.1 (+https://www.agentrail.co/docs/guides/agent-readiness)",
    "emulateAgents": false,
    "siteFacts": "decided by code; model facts undecided",
    "lookups": "not asked (Agentrail Cloud only)",
    "method": 3
  },
  "coverage": {
    "catalog": 139,
    "scored": 93,
    "emerging": 46,
    "counted": 35,
    "emergingPassed": 7
  },
  "exitCode": 0
}
```

| Exit code | Meaning                                                                               |
| :-------: | :------------------------------------------------------------------------------------ |
|    `0`    | Scan finished at or above `--fail-below`, with no regression against `--baseline`     |
|    `1`    | Scan finished below `--fail-below` or regressed against `--baseline`                  |
|    `2`    | Usage error: bad flag, URL refused by local `UrlPolicy`, or invalid `--baseline` file |
|    `4`    | Target could not be reached (DNS, connection refused, or timeout)                     |
|    `5`    | Unexpected error (`DEBUG=1` prints the stack)                                         |

`agentrail check` never signs in, so it never returns `3`. **Ports & SSRF guards:** local/private targets (`localhost`, `127.0.0.1`, private IPs) allow any explicit port; public targets allow only standard ports (`80`/`443`), and every discovered redirect, OpenAPI server, or MCP endpoint from a public target is held to public addresses only. Cloud metadata (`169.254.169.254`) and link-local ranges are always refused.

</details>

### 2. Add passive SDK observation & Actor Trust Shadow Mode

The Apache-2.0 SDKs ([JS/Edge/Browser/Node](https://github.com/agentrail-co/agentrail-js), [Python](https://github.com/agentrail-co/agentrail-python), [Go](https://github.com/agentrail-co/agentrail-go)) passively export step metadata and keyed identity hashes over HTTP/OTLP to self-hosted Core or Agentrail Cloud. Request/response bodies and raw identities never leave your process by default.

```ts
// npm install agentrail-node — passive HTTP, fetch, MCP & milestone capture over OTLP
import { init } from 'agentrail-node';

export const agentrail = await init({
  collector: {
    endpoint: 'https://collector.example.com/ingest/otlp',
    secret: process.env.AGENTRAIL_SECRET!,
  },
  hashKey: process.env.AGENTRAIL_HASH_KEY!,
  serviceName: 'orders-api',
});
```

<details>
<summary>Actor Trust Shadow Mode (Agentrail Cloud Free tier — fail-open, zero traffic blocked)</summary>

In [Agentrail Cloud](https://www.agentrail.co/docs/guides/actor-trust), new workspaces start in **Shadow Mode** (`Observing`). Agentrail evaluates every checkpoint and logs `shadowRuleMatches`, while `effectiveTrustAction(verdict)` always returns `'allow'` and the SDK fails open if unreachable:

```ts
import {
  createTrustClient,
  effectiveTrustAction,
  trustRequestOf,
} from 'agentrail-node';

const trust = createTrustClient({
  secretKey: process.env.AGENTRAIL_SECRET!,
  onDegraded: (reason) =>
    console.warn('Actor Trust degraded (fail-open):', reason),
});

const verdict = await trust.checkpoint({
  surface: 'api',
  checkpoint: 'signup',
  account: { kind: 'user', id: account.id },
  incomingRequest: trustRequestOf(req),
});
// Always 'allow' while workspace is in Shadow Mode (enforced: false)
if (effectiveTrustAction(verdict) === 'allow') return res.json(account);
```

</details>

### 3. Gate every pull request (GitHub Action)

Runs against a local preview build or deploy preview with read-only permissions (safe on fork PRs). Writes a Job Summary and JSON artifact, and optionally updates one PR comment in place when `pull-requests: write` is granted. See [`action/README.md`](./action/README.md) for Vercel, Netlify, and baseline recipes.

```yaml
name: Agent readiness
on: pull_request
permissions:
  contents: read
jobs:
  readiness:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - run: npm ci && npm run build
      - run: npm run preview -- --port 4321 &
      - run: curl --retry 30 --retry-connrefused --retry-delay 1 -sf http://127.0.0.1:4321 > /dev/null
      - uses: agentrail-co/agentrail/action@v1
        # Pin a commit SHA for strict supply-chain pinning (# cli-v0.3.1)
        with:
          url: http://127.0.0.1:4321
          fail-below: 70
```

### 4. Self-host Agentrail Core (Docker Compose)

Requires Docker Engine 28+ (or Docker Desktop 4.39+) with Docker Compose 2.26+. No Cloud account or external credentials required.

```bash
git clone https://github.com/agentrail-co/agentrail.git && cd agentrail
cp .env.example .env
docker compose up -d --wait
```

Open `http://localhost:3000`, create your first account, and verify it in the bundled Mailpit inbox at `http://127.0.0.1:8025`. Connect the CLI with `agentrail login --server http://localhost:3000` (or wire Claude Code, Codex, and Cursor via `agentrail agent setup --server http://localhost:3000`, `/plugin marketplace add agentrail-co/agentrail`, or [`npx agentrail-skills@latest`](https://github.com/agentrail-co/agentrail-skills)). See [`docs/self-hosting.md`](./docs/self-hosting.md) for TLS, SMTP, BYOK keys, and optional local simulations.

---

## Architecture

```text
Readiness track (zero signup, zero telemetry):
  Target Site / Docs / API / MCP
        │  HTTP + MCP only · UrlPolicy (socket-checked) · honest User-Agent
        ▼
  readiness-probe  ──▶  agent-readiness (pure TS, 139 checks)  ──▶  CLI / GitHub Action / --fix-prompt

Self-hosted Core track (Docker Compose, Apache-2.0):
  Passive SDKs (edge · browser · node · python · go · cli-sdk)
        │  POST /ingest/events · /ingest/browser · /ingest/otlp/v1/{traces,logs}
        ▼
  Core API (Fastify, no cloud-vendor SDKs)  ──▶  journey-linker (5 deterministic proof rules)
        │                                   └──▶  PostgreSQL 18 · Redis 7 · Inngest · Web UI · /mcp
        ▼  (optional --profile simulations)
  simulation-runner (9 agent harnesses)  ──▶  credential-gateway (per-run tokens, BYOK keys)
```

- **Pure engine & strict network isolation:** [`packages/agent-readiness/`](./packages/agent-readiness/) never touches the network; [`packages/readiness-probe/`](./packages/readiness-probe/) collects observations and never scores. `agentrail check` never imports CLI telemetry, update-check, or sign-in modules — verified by ESLint, static import tests, and `pnpm e2e:packed` recording every DNS lookup and socket connection.
- **Honest denominator & deterministic fix prompts:** Every report declares its profile (`local · HTTP only`) and omits checks needing Cloud site facts, external registry lookups, or headless Chrome from the denominator instead of penalizing them. `--fix-prompt` renders maintained templates with captured evidence quoted as untrusted data.
- **Proof-based journey linking:** [`packages/journey-linker/`](./packages/journey-linker/) reconstructs journeys deterministically across 5 proof rules (`trace`, `marker`, `registration`, `session`, `trace_link`) with single-principal verification (`joinOnIdentity`) so distinct verified principals never merge, paired with [`packages/agent-identity/`](./packages/agent-identity/) for known agent and crawler classification.
- **Self-contained Core & optional BYOK simulations:** The API image fails its build if any AWS, Vercel, Sentry, ClickHouse, or WorkOS SDK enters the bundle. Self-hosted Core includes readiness scans, Agent Feedback collection, Brand Vault, and optional `--profile simulations` running 9 real agent harnesses (`claude-code`, `codex`, `cursor`, `antigravity`, `grok-build`, `opencode`, `pi`, `openclaw`, `muse-code`) behind `credential-gateway` using per-run tokens so sandboxed containers never receive raw provider keys.

### What `agentrail check` checks

<!-- prettier-ignore-start -->
<!-- readiness-counts:start -->

**139 checks · 4 layers · 93 scored, 46 emerging** (emerging checks run and are shown, never scored).

| Layer (scored + emerging) | Weight | Examples | Code |
| :-- | --: | :-- | :-- |
| **Discovery (10 + 5)** | 20 | ARD discovery (`ard-catalog`), robots.txt AI crawler policy (`robots-ai-policy-quality`), Homepage not hidden from search (`noindex-directives`), Listed in MCP registries (`mcp-registry-listed`), Wikipedia / Wikidata entity presence (`wikipedia-presence`) | [`agent-interfaces/`](./packages/agent-readiness/src/checks/agent-interfaces/), [`foundations/`](./packages/agent-readiness/src/checks/foundations/), [`lookups/`](./packages/agent-readiness/src/checks/lookups/) |
| **Access (22 + 18)** | 30 | Sitemap exists (`sitemap`), llms.txt exists (`llms-txt-exists`), Content without JavaScript (`content-no-js`), Not blocked by bot detection (`bot-detection`), JSON-LD structured data (`json-ld`), OpenAPI spec published (`openapi-spec`), Markdown agent docs (`markdown-negotiation`) | [`foundations/`](./packages/agent-readiness/src/checks/foundations/), [`pages/`](./packages/agent-readiness/src/checks/pages/), [`api-auth/`](./packages/agent-readiness/src/checks/api-auth/) |
| **Usability (56 + 23)** | 40 | MCP server / manifest (`mcp-server`), MCP tool descriptions (`mcp-tool-descriptions`), MCP OAuth metadata (`mcp-oauth-metadata`), OAuth 2.0 support (`oauth-support`), JSON error responses (`json-error-responses`), REST pagination pattern (`pagination-shape`), WebMCP support (`webmcp`) | [`agent-interfaces/`](./packages/agent-readiness/src/checks/agent-interfaces/), [`api-auth/`](./packages/agent-readiness/src/checks/api-auth/), [`pages/`](./packages/agent-readiness/src/checks/pages/) |
| **Payments (5 + 0)** | 10 | x402 payment protocol (`x402-support`), UCP - Universal Commerce Protocol (`ucp-support`), ACP - Agentic Commerce Protocol (`acp-support`) | [`discovery-commerce/`](./packages/agent-readiness/src/checks/discovery-commerce/) |

<!-- readiness-counts:end -->
<!-- prettier-ignore-end -->

Scoring weights and caps live in [`packages/agent-readiness/src/domain/score.ts`](./packages/agent-readiness/src/domain/score.ts); changes to scored checks or weights go through an [RFC](./rfcs/) (see [GOVERNANCE.md](./GOVERNANCE.md)).

---

## Research and benchmarks

Metrics from [**Following the Agent: Journey Linkage and Behavioral Identification of AI Harnesses and Models**](https://www.agentrail.co/research/following-the-agent) (Agentrail Research, published 23 November 2026):

| Evaluation                        | Published Result                                            | Scope & Baselines                                                                                                                        |
| :-------------------------------- | :---------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------- |
| **Production journey linkage**    | **`0.750 B³ F1`** (Cloud) / **`0.550 B³ F1`** (proofs only) | 12,000 prod runs · 2,024,877 scored events · 9 harnesses · 15 models · 3 products (vs. `0.409` 30-min and `0.380` 10-sec sessionization) |
| **Within-run judged proof links** | **`0 / 2,193` errors**                                      | One-sided 95% upper bound `0.14%` (vs. `32.6%` error rate on judged inferred links)                                                      |
| **Simulated benchmarks**          | **`0.866 B³ F1`** (archived mean & revised aggregate)       | 501,332 simulated journeys across 10 regimes (revised baselines: `0.382` 10-sec, `0.343` 30-min, `0.293` proofs only)                    |
| **Harness identification (lab)**  | **`146 / 146` runs**                                        | Controlled lab runs of Claude Code & Codex; signature evaluation covers 7 of 9 production harnesses                                      |

Open-source Core ([`packages/journey-linker/`](./packages/journey-linker/)) implements the deterministic proof stage (`0 / 2,193` within-run proof errors); Agentrail Cloud adds the probabilistic `prove → infer → abstain` inference stage (`0.750 B³ F1` on production runs).

---

## Packages and ecosystem

| Component / Repo                                                                                           |  License   | What it does                                                                                                       |
| :--------------------------------------------------------------------------------------------------------- | :--------: | :----------------------------------------------------------------------------------------------------------------- |
| [`cli/`](./cli/) (`agentrail-cli`)                                                                         | Apache-2.0 | Local `agentrail check` CLI plus signed-in Core/Cloud commands and `agentrail agent setup`                         |
| [`action/`](./action/) & [`readiness-action`](https://github.com/agentrail-co/readiness-action)            | Apache-2.0 | Composite GitHub Action (`agentrail-co/agentrail/action@v1`) for PR readiness gating                               |
| [`packages/agent-readiness/`](./packages/agent-readiness/)                                                 | Apache-2.0 | Pure TypeScript check engine (139 checks), scoring, and remediation templates                                      |
| [`packages/readiness-probe/`](./packages/readiness-probe/)                                                 | Apache-2.0 | HTTP & MCP collector with socket-checked `UrlPolicy` and `UserAgentPolicy`                                         |
| [`packages/journey-linker/`](./packages/journey-linker/) & [`agent-identity/`](./packages/agent-identity/) | Apache-2.0 | Deterministic proof-based journey linker and agent/crawler classifier                                              |
| [`apps/`](./apps/) & [`docker-compose.yml`](./docker-compose.yml)                                          | Apache-2.0 | Self-hosted Core API, Next.js web UI, local simulation runner, and credential gateway                              |
| [`agentrail-js`](https://github.com/agentrail-co/agentrail-js)                                             | Apache-2.0 | `agentrail-edge` (Cloudflare/Vercel), `agentrail-browser`, `agentrail-node`, `agentrail-cli-sdk`, `agentrail-core` |
| [`agentrail-python`](https://github.com/agentrail-co/agentrail-python)                                     | Apache-2.0 | Python SDK for FastAPI, Starlette, Django, Flask, ASGI/WSGI, httpx, requests, and MCP                              |
| [`agentrail-go`](https://github.com/agentrail-co/agentrail-go)                                             | Apache-2.0 | OpenTelemetry-based Go SDK for `net/http`, `slog`, MCP, and Actor Trust checkpoints                                |
| [`agentrail-skills`](https://github.com/agentrail-co/agentrail-skills)                                     | Apache-2.0 | Standalone Agent Skills (`npx agentrail-skills@latest`) for guided setup and Cloud readiness checks                |

---

## Deployment modes

- **Read-Only Local & CI Scanning (Open Source):** Run `agentrail check` locally or in GitHub Actions against `localhost`, preview URLs, or production — zero inline proxy, zero signup, zero telemetry.
- **Passive SDK Observation & Shadow Mode (Open Source SDKs / Cloud Free):** Instrument edge, browser, server, or CLI passively over HTTP/OTLP without blocking requests or exporting bodies. Cloud [Actor Trust](https://www.agentrail.co/docs/guides/actor-trust) starts in fail-open **Shadow Mode (`Observing`)** so you verify verdicts before enabling Active Mode rule by rule.
- **Self-Hosted Core (Open Source, Docker Compose):** Run the full Apache-2.0 Core stack (`api`, `web`, PostgreSQL, Redis, Inngest, Mailpit) on your own Docker host with local auth, deterministic journey linking, and optional BYOK simulations (`--profile simulations`).
- **Agentrail Cloud & Enterprise BYOC:** Managed Cloud or private VPC/BYOC deployments adding probabilistic journey linkage, hosted multi-harness simulations, Actor Trust Active Mode, and the managed [Rust Agent Gateway](https://www.agentrail.co/use-cases/reactive-security) (standalone proxy, sidecar, or Envoy `ext_authz`/`ext_proc`).

---

## Open Source vs. Agentrail Cloud

Agentrail's code in this repository is licensed under [Apache-2.0](./LICENSE) and runs without an Agentrail Cloud account. [Agentrail Cloud](https://www.agentrail.co/pricing) builds on the same engine and Core platform for hosted infrastructure, probabilistic linkage, managed simulations, and runtime trust.

| Capability                | Open Source (this repo, Apache-2.0)                                                                                                                             | Agentrail Cloud (Free & Usage-Based)                                                                                                                                             | Enterprise (BYOC / VPC)                                                                                      |
| :------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------- |
| **Agent Readiness**       | All 139 checks (93 scored, 46 emerging) over HTTP & MCP via `agentrail check`, GitHub Action, and Core UI; `--baseline`, `--fix-prompt`, `--emulate-agents`     | Model-decided site facts, external registry/search lookups, headless Chrome rendered checks, scheduled scans, and [public leaderboard](https://www.agentrail.co/agent-readiness) | Custom scale, dedicated onboarding & SLAs                                                                    |
| **Journey Analytics**     | Passive SDKs, HTTP/OTLP ingest, deterministic proof-based linker (`packages/journey-linker/`), and agent/crawler classification                                 | Probabilistic cross-surface linkage (`prove → infer → abstain`), ClickHouse analytics, and journey alerts                                                                        | Private VPC / BYOC data residency; Databricks Marketplace (planned Jan 2027)                                 |
| **Agent Simulations**     | Optional local runner (`--profile simulations`) + `credential-gateway` across 9 harnesses on your Docker host (BYOK)                                            | Managed cloud sandboxes across 9 harnesses & 9 model families with browser session replays and PR Checks                                                                         | Dedicated capacity & Forward-Deployed Engineering (FDE)                                                      |
| **Actor Trust & Gateway** | Core capture, verified identity hashing, and open-source fail-open SDK clients                                                                                  | Actor Trust Shadow Mode (Free tier) & Active Mode, Grant Ledger ring revocation, and Hosted Rust Agent Gateway (Pay-as-you-go)                                                   | BYOC Rust Agent Gateway, ES256 runtime policy control, dynamic scoped access & non-self-approvable approvals |
| **Platform & Auth**       | Docker Compose stack, local email/password auth, Agent Feedback & Brand Vault, self-hosted `/mcp` endpoints, no monthly caps (`agentrail login --server <url>`) | Hosted workspaces (`app.agentrail.co` / `mcp.agentrail.co`), unlimited seats, free forever tier + usage-based pricing                                                            | WorkOS SSO, SOC 2, BYOC / private VPC, custom SLAs                                                           |

> **Local vs. Cloud readiness scores.** Every `agentrail check` output states its profile (`local · HTTP only`) and which checks were counted vs. omitted. Cloud-only checks are excluded from the denominator rather than failed, and local scores are never presented as comparable with [Cloud leaderboard](https://www.agentrail.co/agent-readiness) scores.

---

## Roadmap

- [x] 139-check local Agent Readiness CLI (`agentrail check`) with `--baseline` regression gating, `--fix-prompt-only`, and GitHub Action (`@v1`)
- [x] Self-hosted Apache-2.0 Agentrail Core (Docker Compose, local auth, readiness scans, deterministic proof-based journey linker, optional 9-harness BYOK simulation runner)
- [x] Open-source passive SDKs (`agentrail-edge`, `agentrail-browser`, `agentrail-node`, `agentrail-cli-sdk`, `agentrail-python`, `agentrail-go`) and Agent Skills (`agentrail-skills`)
- [x] Published journey linkage & harness identification research ([_Following the Agent_](https://www.agentrail.co/research/following-the-agent))
- [ ] Local headless browser checks (`--browser` in `agentrail check`, once Chrome connections pass `UrlPolicy` at the socket)
- [ ] Additional CI reporters & docs recipes (`--format junit` [#8](https://github.com/agentrail-co/agentrail/issues/8), GitLab CI / CircleCI [#9](https://github.com/agentrail-co/agentrail/issues/9), Docusaurus/Mintlify/Nextra/Starlight [#11](https://github.com/agentrail-co/agentrail/issues/11), `agentrail explain <check-id>` [#12](https://github.com/agentrail-co/agentrail/issues/12))
- [ ] Enterprise Databricks Marketplace availability (planned Jan 2027)

---

## Contribute

Testing against a new agent harness, OpenAPI edge case, or MCP server? Open a check-dispute issue or submit a PR with a minimal synthetic fixture — every check is a pure TypeScript function with no Docker, database, or API keys needed. Requires Node 24 (`.node-version`) and pnpm 11 (`corepack enable`).

```bash
git clone https://github.com/agentrail-co/agentrail.git && cd agentrail
corepack enable && pnpm install && pnpm build && pnpm test
node examples/demo-site/server.mjs &                   # synthetic site to scan
node cli/dist/cli.js check http://127.0.0.1:4321       # run your local CLI build
pnpm scaffold:check <family> <check-id>                # stub a check + 5 synthetic cases
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the DCO sign-off (`git commit -s`) and CI checks (`pnpm lint`, `pnpm typecheck`, `pnpm verify:notice`, `pnpm check:catalog-docs`, `pnpm e2e:packed`).

**Open `good first issue` picks:** [`--format junit` (#8)](https://github.com/agentrail-co/agentrail/issues/8) · [GitLab CI & CircleCI recipes (#9)](https://github.com/agentrail-co/agentrail/issues/9) · [Docs framework recipes (#11)](https://github.com/agentrail-co/agentrail/issues/11) · [`agentrail explain <check-id>` (#12)](https://github.com/agentrail-co/agentrail/issues/12) · [`NO_COLOR` & `--quiet` (#13)](https://github.com/agentrail-co/agentrail/issues/13) · [Windows packed-CLI CI (#14)](https://github.com/agentrail-co/agentrail/issues/14) · [Generated spec-version page (#15)](https://github.com/agentrail-co/agentrail/issues/15) · [Browse all](https://github.com/agentrail-co/agentrail/issues?q=is%3Aopen+label%3A%22good+first+issue%22)

Join the [Discord community](https://discord.gg/662VDDmDc), follow [@agentrailco on X](https://x.com/agentrailco), or read the [docs](https://www.agentrail.co/docs) and [`cli/README.md`](./cli/README.md).

## Security and license

Report vulnerabilities privately via [SECURITY.md](./SECURITY.md). Agentrail Core is licensed under [Apache-2.0](./LICENSE). Third-party software, fonts, artwork, and vendored specifications retain their own terms — see [NOTICE](./NOTICE), [LICENSES/](./LICENSES/), and [`docs/third-party-notices.md`](./docs/third-party-notices.md). "Agentrail" and the Agentrail logo are trademarks of AETERNUS INC; see [TRADEMARKS.md](./TRADEMARKS.md).
