import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function compare(a, b) {
  const left = a.slice(1).split('.').map(Number);
  const right = b.slice(1).split('.').map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}
export function releaseVersion(tags, atHead, base) {
  const existing = atHead.filter(tag => stable.test(tag)).sort(compare).at(-1);
  if (existing) return existing.slice(1);
  const latest = tags.filter(tag => stable.test(tag)).sort(compare).at(-1);
  if (!latest || compare('v' + base, latest) > 0) return base;
  const [major, minor, patch] = latest.slice(1).split('.');
  return [major, minor, Number(patch) + 1].join('.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tags = (...args) => execFileSync('git', ['tag', '--list', ...args], { encoding: 'utf8' }).trim().split(/\r?\n/);
  const base = JSON.parse(readFileSync('package.json', 'utf8')).version;
  console.log(releaseVersion(tags(), tags('--points-at', 'HEAD'), base));
}
