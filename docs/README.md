# Documentation

English | [日本語](ja/README.md)

For the project overview and quick start, see the [top-level README](../README.md).

The English documentation is the authoritative version; the Japanese documentation under [ja/](ja/README.md) is a translation of it.

## Reading order

1. If you use the API: [API reference](api.md) → [Format selection rules](format-selection.md) when you need the exact inclusion rules
2. If you run it: [Configuration](configuration.md) → [Deployment and operations](deployment.md) → [Security](security.md)
3. If you want to understand how it works, or change it: [Architecture](architecture.md) → [State and limits](state-and-limits.md) → [Development](development.md)

When something goes wrong, see the [FAQ](faq.md). To contribute, start with [CONTRIBUTING.md](../CONTRIBUTING.md), then [Development](development.md).

| Document | Audience | Contents |
|---|---|---|
| [API reference](api.md) | API users | Endpoint, response, usage examples, response headers, errors, concurrency and wait time, URL expiry and where to use URLs, quality and format availability, when fields are null, compatibility and retries, caching and state, terms of use |
| [Format selection rules](format-selection.md) | API users and contributors | Missing and blank track information, deduplication and audio tracks, format URL conditions |
| [Configuration](configuration.md) | Operators | Environment variables |
| [Deployment and operations](deployment.md) | Operators | Runtime environment, starting and stopping, before exposing it publicly, state and scaling, monitoring, upgrading, performance |
| [Security](security.md) | Operators | Authentication and rate limiting; proxy authentication; validating upstream responses and format URLs; connecting upstream; other notes; terms of use |
| [Architecture](architecture.md) | Readers who want to understand how it works; contributors | Terminology, upstream connections and state, fetch routes, bot-detection countermeasures, failure cache, concurrency limit, caches, module layout |
| [State and limits](state-and-limits.md) | Readers who want to understand how it works; contributors | Main state inventory, fetch and connection limits, how cache expiries are decided |
| [Development](development.md) | Contributors | Local checks, scripts, changing the Innertube client definitions, CI, changes and versioning, changing files and layout, CI failures and flakes, release automation |
| [FAQ](faq.md) | Everyone | Common questions and troubleshooting |

Each set of numbers has one source of truth: the [API reference](api.md) for the caller-facing contract, [Configuration](configuration.md) for environment variables, [Deployment and operations](deployment.md) for public exposure and operations, and [State and limits](state-and-limits.md) for internal state and limits. Other documents link to these rather than duplicating the numbers.
