'use strict';
// Well-formed hostname check for a parsed URL hostname (the
// parser has punycoded IDNA, normalized IPv4 spellings, and
// bracketed IPv6). Raw text and whole URLs are not valid input.
// IP literals pass when real; whether an address is an
// acceptable destination is the caller's judgment.
//
// DNS names: labels of 1-63 chars, 253 total after stripping
// one trailing dot (the only one allowed), alphanumeric with
// interior hyphens only. Both options are stated by every
// caller. requireDot refuses single-label
// names, which search domains could expand into an internal
// name the URL never spelled. allowUnderscore is for the
// operator-configured proxy, where a local name like
// "my_proxy" can legitimately resolve; an underscore may start
// or end a label there, a hyphen still may not.
const net = require('node:net');

// Strip IPv6 literal brackets; other hosts pass through.
const bareHost = (host) => host.replace(/^\[(.*)\]$/, '$1');

function isWellFormedHostname(hostname, { requireDot, allowUnderscore }) {
  if (hostname === '') return false;
  const host = bareHost(hostname).replace(/\.$/, '');
  // A colon names a host only inside a real IPv6 literal.
  if (host.includes(':')) return net.isIP(host) === 6;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return net.isIP(host) === 4;
  if (host.length > 253) return false;
  const labels = host.split('.');
  if (requireDot && labels.length < 2) return false;
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      (allowUnderscore
        ? /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/i
        : /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i
      ).test(label)
  );
}

module.exports = { isWellFormedHostname, bareHost };
