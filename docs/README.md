# Documentation

English | [日本語](ja/README.md)

For the project overview and quick start, see the [top-level README](../README.md).

The English documentation is the authoritative version; the Japanese documentation under [ja/](ja/README.md) is a translation of it.

## Reading order

1. If you use the API: [API reference](api.md) → [Format selection rules](format-selection.md) when you need the exact inclusion rules
2. If you run it: [Configuration](configuration.md) → [Deployment and operations](deployment.md) → [Security](security-notes.md)
3. If you want to understand how it works, or change it: [Architecture](architecture.md) → [State and limits](state-and-limits.md) → [Development](development.md)

When something goes wrong, see the [FAQ](faq.md). To contribute, start with [CONTRIBUTING.md](../CONTRIBUTING.md), then [Development](development.md).

| Document | Audience | Contents |
|---|---|---|
| [API reference](api.md) | API users | Endpoint, response, usage examples, response headers, errors, concurrency and wait time, URL expiry and where to use URLs, quality and format availability, when fields are null, compatibility and retries, caching and state |
| [Format selection rules](format-selection.md) | API users and contributors | Missing track information, deduplication and audio tracks, format URL conditions |
| [Configuration](configuration.md) | Operators | Environment variables |
| [Deployment and operations](deployment.md) | Operators | Runtime environment, starting and stopping, before exposing it publicly, state and scaling, monitoring, upgrading, performance |
| [Security](security-notes.md) | Operators | Authentication and rate limiting; proxy authentication; validating upstream responses and format URLs; connecting upstream; other notes |
| [Architecture](architecture.md) | Readers who want to understand how it works; contributors | Terminology, upstream connections and state, fetch routes, bot-detection countermeasures, failure cache, concurrency limit, caches, module layout |
| [State and limits](state-and-limits.md) | Readers who want to understand how it works; contributors | Main state inventory, fetch and connection limits, how cache expiries are decided |
| [Development](development.md) | Contributors | Local checks, scripts, changing the Innertube client definitions, CI, changes and versioning, changing files and layout, CI failures and flakes, release automation |
| [FAQ](faq.md) | Everyone | Common questions and troubleshooting |

Each topic has one source of truth, and other documents link to it rather than restating it:

| Topic | Source of truth |
|---|---|
| Caller-facing contract and its numbers | [API reference](api.md) |
| Format selection and classification | [Format selection rules](format-selection.md) for which formats are returned; [Terminology](architecture.md#terminology) for the refusal definition and [Fetch routes](architecture.md#fetch-routes) for restriction classification |
| Environment variables | [Configuration](configuration.md) |
| Public exposure and operations | [Deployment and operations](deployment.md) |
| Internal state, limits, and expiries | [State and limits](state-and-limits.md) for internal numbers; [Caching and state](api.md#caching-and-state) for caller-facing cache periods and [Caches](architecture.md#caches) for the counted-size definition and body-cache retention rule |
| Route priority order and terminology | [Terminology](architecture.md#terminology) |
| Development and CI | [Development](development.md), except the Dependabot settings in `.github/dependabot.yml` and the required checks in branch protection |
| Examples and benchmarks | The [top-level README](../README.md); the response example is repeated in the API reference and in both Japanese counterparts, and all four copies are updated together. Benchmark numbers live only in the two READMEs and change together |

Restatements include the following, among others: examples repeat the response shape, summaries in the README and the FAQ restate outcomes without the full conditions, the coverage thresholds and test timeout are stated in `package.json`, the CI workflow, [Development](development.md), and its Japanese counterpart and change together, [Contributing](../CONTRIBUTING.md) repeats the local-check commands, the version-bump, label, bilingual-update, and no-dependency rules as a checklist, and a few summaries restate a condition where the reader needs it (the stream-URL conditions in [Security](security-notes.md), the counted-size unit in [State and limits](state-and-limits.md), the no-authentication warning in [Deployment and operations](deployment.md), and the body-cache retention rule in [API reference](api.md)); each restatement changes together with its source.
