# Security Policy

English | [日本語](SECURITY.ja.md)

## Supported versions

Security fixes are made on main and published in the next release. Only the latest release is supported; older releases do not receive separate fixes.

## Reporting a vulnerability

Do not include exploit details or secrets in a public issue or pull request.

Report privately through GitHub: open this repository's Security tab, choose "Report a vulnerability" (private vulnerability reporting), and submit the form. If that button is not available, open a public issue that contains no exploit details or secrets and ask the maintainer to enable private vulnerability reporting or to name another private channel in that issue. Once the maintainer replies that private vulnerability reporting is available, submit the details through that form; if the maintainer names another private channel instead, submit the details through that channel. Until one of those happens, do not post the details publicly.

Include the version (the `version` field in `package.json`), the Node.js version, the operating system, and the configuration relevant to the report (for example, whether a proxy is used and whether the server is exposed publicly), without stream URLs, proxy credentials, visitor identifiers, or other secrets.

## Documented behavior

The operational trust boundaries are documented in [Security](docs/security-notes.md). Behavior documented there — for example, no authentication or per-caller rate limiting, plaintext HTTP, and format URLs being fetched by the caller — is the design as documented. If the server behaves contrary to that document, or a boundary it describes can be bypassed, report it as above.
