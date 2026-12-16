'use strict';
// Well-formed DNS hostname check for a parsed URL hostname (the
// URL parser has already punycoded any IDNA name and normalized
// exotic IPv4 spellings). IP literals pass here — whether an
// address is an acceptable destination is each caller's own
// judgement. A DNS name must be labels of 1-63 characters within
// a 253-character total, each label alphanumeric with interior
// hyphens only: empty interior labels, underscores and
// hyphen-led or hyphen-ended labels name no host a client could
// resolve. A single trailing dot (the root) is allowed.
// requireDot additionally refuses single-label names, which a
// resolver with search domains could expand into an internal
// name the URL never spelled.
// allowUnderscore is for operator-configured destinations
// (proxy / PO provider), where a local name like "my_proxy" can
// legitimately resolve; stream URLs handed to clients stay
// strict DNS.
function isWellFormedHostname(hostname, { requireDot = false, allowUnderscore = false } = {}) {
  if (typeof hostname !== 'string' || hostname === '') return false;
  const host = hostname.replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  if (host.includes(':')) return true; // IPv6 literal
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true; // IPv4 literal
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

module.exports = { isWellFormedHostname };
