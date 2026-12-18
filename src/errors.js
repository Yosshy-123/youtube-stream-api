'use strict';
// The throw contract for the whole codebase: a thrown value is
// always an Error (the abort DOMException below, identified by
// name, is the one exception). Callers therefore read fields
// like code, name and message directly, with no guard for a
// non-object throw -- nothing here throws one.
//
// An Error carrying the HTTP status code the API should answer with,
// plus any extra response headers that status requires (Allow on a
// 405).
const httpError = (code, message, headers) =>
  Object.assign(new Error(message), { code, ...(headers ? { headers } : {}) });

// Client-disconnect aborts travel through the same promise chains as
// real failures; they are identified by name alone, never by HTTP
// code, so no layer mistakes one for an upstream answer worth
// caching. The name is the whole test: any error bearing it — ours
// or a foreign AbortError — is treated as a disconnect.
const abortError = () => new DOMException('client disconnected', 'AbortError');
const isAbortError = (e) => e.name === 'AbortError';

module.exports = { httpError, abortError, isAbortError };
