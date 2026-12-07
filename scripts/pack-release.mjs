import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { buildPluginPackage, validatePluginPackage } from '@netcatty/plugin-cli';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const manifest = JSON.parse(await readFile('src/netcatty.plugin.json', 'utf8'));
const version = process.env.RELEASE_VERSION ?? pkg.version;
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw new Error('Expected release version X.Y.Z');
}
const directory = await mkdtemp(join(tmpdir(), 'netcatty-release-'));
try {
  await writeFile(join(directory, 'netcatty.plugin.json'), JSON.stringify({ ...manifest, version }, null, 2) + '\n');
  await copyFile('src/plugin.mjs', join(directory, manifest.main.browser));
  await copyFile('src/gist-git.mjs', join(directory, 'gist-git.mjs'));
  await copyFile('README.md', join(directory, 'README.md'));
  await mkdir('dist', { recursive: true });
  const output = resolve('dist', pkg.name + '-' + version + '.ncpkg');
  const result = await buildPluginPackage(directory, output);
  const checked = await validatePluginPackage(output);
  if (checked.manifest.version !== version || checked.contentSha256 !== result.contentSha256) {
    throw new Error('Packaged version or SHA-256 does not match the build');
  }
  console.log(output + '\nSHA-256 ' + result.sha256);
} finally {
  await rm(directory, { recursive: true, force: true });
}
