'use strict';
// The one child-environment builder, shared by the release
// script's subprocesses (scripts/create-releases.js) and the
// test harness's children (test-helpers/common.js): only what
// a child needs to start, plus the explicit overrides each
// spawn states, never the whole ambient environment --
// GIT_*/GH_* variables could otherwise redirect git/gh or
// inject configuration, and proxy variables or NODE_OPTIONS
// could move the behavior under test. Windows startup keys
// and the locale git/gh messages are read in are included.
// CHILD_ENV_KEYS is exported for the tests that judge the
// builder against this list.
const CHILD_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'windir',
  'SystemDrive',
  'PATHEXT',
  'ComSpec',
  'USERPROFILE',
  'APPDATA',
  'LANG',
  'LC_ALL',
];

function childEnv(overrides = {}) {
  const env = {};
  for (const key of CHILD_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

module.exports = { CHILD_ENV_KEYS, childEnv };
