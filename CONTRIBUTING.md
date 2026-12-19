# Contributing

English | [日本語](CONTRIBUTING.ja.md)

Thanks for helping improve youtube-stream-api. [Development](docs/development.md)
is the detailed reference for maintainers; this page is the short checklist
for making a change.

## Before you start

- For a bug, include the version (the `version` field in `package.json`),
  the Node.js version, the operating system, and the status code returned
  to the caller; if known, also say whether `X-Cache` was `HIT` or `MISS`
  and whether a proxy was used.
- Never paste stream URLs, proxy credentials, visitor identifiers, or other
  secrets into an issue or pull request.
- For a security-sensitive report, do not include exploit details or secrets
  in a public issue. The operational trust boundaries are documented in
  [Security](docs/security.md).

## Making a change

1. Work on a branch and open a pull request.
2. Bump `version` in `package.json` in line with the size of the change,
   including for documentation-, test-, and CI-only changes. See
   [Changes and versioning](docs/development.md#changes-and-versioning).
3. Update the English and Japanese documentation in the same change. The
   English text is authoritative and the Japanese is a translation of it;
   if they disagree, the English text prevails.
4. Do not add dependency packages.
5. Run the local checks:

   ```bash
   npm test
   npm run check
   ```

   Run `npm run test:coverage` as well when the change can affect coverage.
6. Apply a label such as `feature` or `fix`, based on what the change
   does; see [Release notes](docs/development.md#release-notes).

When a number in the documentation changes, update the source-of-truth
document named in the [documentation index](docs/README.md) and have other
documents link to it rather than repeating the number. The response
example appears in both the README and the API reference, in both
languages, so update all four copies together when its shape changes.
