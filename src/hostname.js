'use strict';
// Well-formed hostname check. The premise is a parsed URL hostname:
// the URL parser has already punycoded any IDNA name, normalized
// exotic IPv4 spellings, and bracketed any IPv6 literal. Raw user
// text and whole URLs are not valid inputs here. IP literals pass
// when they are real addresses — whether an address is an
// acceptable destination is each caller's own judgement.
//
// A DNS name must be labels of 1-63 characters within a
// 253-character total, each label alphanumeric with interior
// hyphens only: empty interior labels, underscores and hyphen-led
// or hyphen-ended labels name no host a client could resolve. A
// single trailing dot (the root) is allowed.
//
// requireDot additionally refuses single-label names, which a
// resolver with search domains could expand into an internal name
// the URL never spelled.
//
// allowUnderscore is for operator-configured destinations (proxy /
// PO provider), where a local name like "my_proxy" can legitimately
// resolve; stream URLs handed to clients stay strict DNS.
const net = require('net');

// Strip the brackets of an IPv6 literal spelling; any other
// host passes through unchanged.
const bareHost = (host) => host.replace(/^\[(.*)\]$/, '$1');

function isWellFormedHostname(hostname, { requireDot = false, allowUnderscore = false } = {}) {
  if (typeof hostname !== 'string' || hostname === '') return false;
  const host = bareHost(hostname).replace(/\.$/, '');
  // A colon only names a host as part of a real IPv6 literal:
  // any other colon-bearing string ("a:b", ":::") is not a
  // hostname a client could resolve.
  if (host.includes(':')) return net.isIP(host) === 6;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return net.isIP(host) === 4; // IPv4 literal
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
