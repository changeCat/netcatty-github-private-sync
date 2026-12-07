import assert from 'node:assert/strict';
import test from 'node:test';
import { releaseVersion } from '../scripts/release-version.mjs';

test('first release, patch increments, new baseline and reruns', () => {
  assert.equal(releaseVersion([], [], '1.0.0'), '1.0.0');
  const tags = ['v1.0.9', 'v1.0.10', 'v2.0.0-rc.1'];
  assert.equal(releaseVersion(tags, [], '1.0.0'), '1.0.11');
  assert.equal(releaseVersion(tags, [], '1.1.0'), '1.1.0');
  assert.equal(releaseVersion(tags, ['v1.0.9'], '1.0.0'), '1.0.9');
});
