/**
 * Unit tests for utils/password.js — the password policy the profile form
 * advertises and the server now enforces.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LEGACY_DEFAULT_PASSWORD, isLegacyDefault, validatePassword, generateCompliantPassword } = require('../../utils/password');

test('a compliant password passes', () => {
  assert.equal(validatePassword('Grid#Sched2026'), null);
  assert.equal(validatePassword('Str0ng!pass'), null);
});

test('the old shared default is refused, in any letter case', () => {
  assert.match(validatePassword(LEGACY_DEFAULT_PASSWORD), /publicly known/);
  assert.ok(isLegacyDefault(LEGACY_DEFAULT_PASSWORD.toUpperCase()));
  assert.ok(!isLegacyDefault('Grid#Sched2026'));
});

test('a lowercase letter is required', () => {
  assert.match(validatePassword('ALLUPPER1@X'), /lowercase/);
});

test('a password may not contain the username', () => {
  assert.match(validatePassword('Dadri#2026x', 'dadri@nrldc'), /username/);
  assert.equal(validatePassword('Grid#Sched2026', 'dadri@nrldc'), null);
});

test('a password longer than 64 characters is refused', () => {
  assert.match(validatePassword('Aa1@' + 'x'.repeat(61)), /at most 64/);
});

test('each rule is enforced independently', () => {
  assert.match(validatePassword('short1@A'.slice(0, 6)), /requirements/); // too short
  assert.notEqual(validatePassword('alllowercase1@'), null);             // no uppercase
  assert.notEqual(validatePassword('NoSpecial123'), null);               // no special
  assert.notEqual(validatePassword('NoNumber@abcD'), null);              // no digit
});

test('an empty or non-string password is rejected', () => {
  assert.match(validatePassword(''), /required/);
  assert.match(validatePassword(null), /required/);
  assert.match(validatePassword(12345678), /required/);
});

test('generated passwords always satisfy the policy', () => {
  for (let i = 0; i < 200; i++) {
    assert.equal(validatePassword(generateCompliantPassword()), null);
  }
});

test('generated passwords honour a requested length', () => {
  assert.equal(generateCompliantPassword(20).length, 20);
  // shorter-than-minimum requests are floored at the minimum, never returned weak
  assert.ok(generateCompliantPassword(4).length >= 8);
});
