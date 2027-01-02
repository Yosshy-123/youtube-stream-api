'use strict';
// Well-formed hostname check for the operator-configured
// proxy, on a parsed URL hostname (the parser has
// punycoded IDNA, normalized IPv4 spellings, and bracketed
// IPv6). Raw text and whole URLs are not valid input.
// IP literals pass when real; whether an address is an
// acceptable destination is the caller's judgment.
//
// DNS names: labels of 1-63 chars, 253 total after
// stripping one trailing dot (the only one allowed),
// alphanumeric and underscores with interior hyphens only.
// A single label passes, and an underscore may start or
// end a label -- a local name like "my_proxy" can
// legitimately resolve for a proxy; a hyphen still may
// not start or end a label.
const net = require('node:net');

// Strip one exact pair of IPv6 literal brackets; anything
// else — a second bracket pair, trailing text, an empty
// pair — passes through unchanged for the caller to judge.
const bareHost = (host) => host.replace(/^\[([^[\]]+)\]$/, '$1');
const IPV4_RE = /^\d+\.\d+\.\d+\.\d+$/;

// Parsed hostnames are already lower-cased by the parser, so
// the label shape needs no case-insensitive flag.
const LABEL_RE = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/;

function isWellFormedProxyHostname(hostname) {
  const host = bareHost(hostname).replace(/\.$/, '');
  // A colon names a host only inside a real IPv6 literal.
  if (host.includes(':') || IPV4_RE.test(host)) return net.isIP(host) !== 0;
  if (host.length > 253) return false;
  return host.split('.').every(
    (label) => label.length <= 63 && LABEL_RE.test(label)
  );
}

module.exports = { isWellFormedProxyHostname, bareHost };
