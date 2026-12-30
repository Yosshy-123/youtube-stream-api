# Documentation

English | [日本語](ja/README.md)

For the project overview and quick start, see the [top-level README](../README.md).

The English documentation is the authoritative version; the Japanese documentation under [ja/](ja/README.md) is a translation of it.

## Reading order

1. If you use the API: [API reference](api.md) → [Format selection rules](format-selection.md) when you need the exact inclusion rules
2. If you run it: [Configuration](configuration.md) → [Deployment and operations](deployment.md) → [Security](security-notes.md)
3. If you want to understand how it works, or change it: [Architecture](architecture.md) → [State and limits](state-and-limits.md) → [Development](development.md)

When something goes wrong, see the [FAQ](faq.md). To contribute, start with [CONTRIBUTING.md](../CONTRIBUTING.md).

Each topic below has a designated source of truth. Other documents may summarize it where their readers need it, linking to the source; update any such summary in the same change as the source.

| Topic | Source of truth |
|---|---|
| Caller-facing contract and its numbers | [API reference](api.md) |
| Format selection and classification | [Format selection rules](format-selection.md); [Terminology](architecture.md#terminology); [Fetch routes](architecture.md#fetch-routes) |
| Environment variables | [Configuration](configuration.md) |
| Public exposure and operations | [Deployment and operations](deployment.md) |
| Security and trust boundaries | [Security](security-notes.md); [Security policy](../SECURITY.md) for reporting |
| Internal state, limits, and expiries | [State and limits](state-and-limits.md); [Caching and state](api.md#caching-and-state); [Caches](architecture.md#caches) |
| Route priority order and terminology | [Terminology](architecture.md#terminology) |
| Development and CI | [Development](development.md); the Dependabot, release-note, workflow, and branch-protection settings themselves |
| Examples and benchmarks | The [top-level README](../README.md); all copies are updated together |
