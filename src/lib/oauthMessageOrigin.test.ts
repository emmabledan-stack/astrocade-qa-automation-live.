import test from 'node:test';
import assert from 'node:assert/strict';
import { isTrustedOAuthMessageOrigin } from './oauthMessageOrigin.ts';

test('accepts OAuth popup messages from the exact application origin', () => {
  assert.equal(isTrustedOAuthMessageOrigin('https://app.example.com', 'https://app.example.com'), true);
});

test('rejects sibling subdomains and suffix-spoofed run.app origins', () => {
  assert.equal(isTrustedOAuthMessageOrigin('https://attacker.run.app', 'https://app.run.app'), false);
  assert.equal(isTrustedOAuthMessageOrigin('https://app.run.app.attacker.example', 'https://app.run.app'), false);
});

test('rejects localhost substrings, opaque origins, and invalid expected origins', () => {
  assert.equal(isTrustedOAuthMessageOrigin('https://localhost.attacker.example', 'http://localhost:3000'), false);
  assert.equal(isTrustedOAuthMessageOrigin('null', 'https://app.example.com'), false);
  assert.equal(isTrustedOAuthMessageOrigin('https://app.example.com', 'not a URL'), false);
});
