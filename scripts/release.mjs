#!/usr/bin/env node
// Prepares a release of Claude Hub (for the maintainer of the original repository).
//
//   npm run release -- patch|minor|major [--security]
//
// Checks the working tree is clean, runs the tests, bumps the version in package.json and
// src/version.js, commits, and tags vX.Y.Z. It does not publish: it prints the two commands that
// do, so you can read the changes first. Once the GitHub release exists, every hub's updater
// picks it up (after its waiting period; at once for --security; major versions wait for owners).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseVersion } from './update.mjs';

export function bump(version, part) {
  const v = parseVersion(version);
  if (!v) throw new Error(`not a version: ${version}`);
  if (part === 'major') return `${v[0] + 1}.0.0`;
  if (part === 'minor') return `${v[0]}.${v[1] + 1}.0`;
  if (part === 'patch') return `${v[0]}.${v[1]}.${v[2] + 1}`;
  throw new Error('say patch, minor or major');
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const part = process.argv[2];
  const security = process.argv.includes('--security');
  const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8', ...opts });

  if (run('git', ['status', '--porcelain']).trim()) throw new Error('commit or stash your changes first');
  run('npm', ['test'], { stdio: 'inherit', shell: process.platform === 'win32' });

  const pkgPath = path.join(root, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const next = bump(pkg.version, part);
  pkg.version = next;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  const verPath = path.join(root, 'src', 'version.js');
  fs.writeFileSync(verPath, fs.readFileSync(verPath, 'utf8').replace(/VERSION = '[^']*'/, `VERSION = '${next}'`));
  // Keep package-lock.json's copy of the version in step.
  run('npm', ['install', '--package-lock-only', '--no-audit', '--no-fund'], { stdio: 'inherit', shell: process.platform === 'win32' });

  run('git', ['add', 'package.json', 'package-lock.json', 'src/version.js']);
  run('git', ['commit', '-m', `Release v${next}`]);
  run('git', ['tag', '-a', `v${next}`, '-m', `v${next}`]);

  console.log(`\nTagged v${next}. To publish it:\n`);
  console.log('  git push --follow-tags');
  console.log(
    security
      ? `  gh release create v${next} --notes "[security] <what was fixed>"\n\n"[security]" in the notes makes hubs install it right away.\n`
      : `  gh release create v${next} --generate-notes\n`
  );
  if (part === 'major') console.log('Major release: hubs install it only when their owner chooses to.\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`Not released: ${err.message}`);
    process.exitCode = 1;
  }
}
