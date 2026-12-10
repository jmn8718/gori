// Copies a pinned, built copy of the nyt87 design system into public/vendor/ so the dashboard needs no private
// package at install or build time. Maintainers run it when bumping vendor/versions.json (the packages are public on
// npmjs.org, so no token is needed); the output is committed. Do not edit the vendored files by hand: the
// manifest's checksums are verified by the tests.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Package file -> vendored file. theme-scope.js is deliberately absent: it sets inline styles, which the CSP forbids.
export const FILES = [
  { pkg: '@nyt87/tokens', from: 'dist/tokens.css', to: 'tokens.css' },
  { pkg: '@nyt87/tokens', from: 'dist/themes/gori.css', to: 'gori.css' },
  { pkg: '@nyt87/ui', from: 'dist/styles.css', to: 'ui.css' },
  { pkg: '@nyt87/ui', from: 'dist/menu.js', to: 'menu.js' },
  { pkg: '@nyt87/ui', from: 'dist/modal.js', to: 'modal.js' },
  { pkg: '@nyt87/ui', from: 'dist/tabs.js', to: 'tabs.js' },
  { pkg: '@nyt87/ui', from: 'dist/copy.js', to: 'copy.js' },
  { pkg: '@nyt87/icons', from: 'dist/sprite.svg', to: 'sprite.svg' },
  // The licence travels with the files: the design system's MIT licence, and the notices for the artwork in the sprite.
  { pkg: '@nyt87/ui', from: 'LICENSE', to: 'LICENSE' },
  {
    pkg: '@nyt87/icons',
    from: 'THIRD-PARTY-NOTICES.md',
    to: 'THIRD-PARTY-NOTICES.md',
  },
];

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

// `pack(name, version)` resolves to the directory of the extracted package (the one holding dist/). Injectable for tests.
export async function vendorDesignSystem({ versions, outDir, pack }) {
  mkdirSync(outDir, { recursive: true });
  const dirs = new Map();
  for (const [name, version] of Object.entries(versions))
    dirs.set(name, await pack(name, version));
  const files = [];
  for (const file of FILES) {
    const source = join(dirs.get(file.pkg), file.from);
    if (!existsSync(source))
      throw new Error(
        `Missing ${file.from} in ${file.pkg}@${versions[file.pkg]}`,
      );
    copyFileSync(source, join(outDir, file.to));
    files.push({
      from: `${file.pkg}/${file.from}`,
      to: file.to,
      sha256: sha256(readFileSync(source)),
    });
  }
  writeFileSync(
    join(outDir, 'manifest.json'),
    `${JSON.stringify({ packages: versions, files }, null, 2)}\n`,
  );
  writeFileSync(
    join(outDir, 'NOTICE.md'),
    [
      '# Vendored design system',
      '',
      'These files are a pinned, built copy of the nyt87 design system, which is MIT licensed (see `LICENSE`). The icons',
      'sprite also contains artwork under other licences: see `THIRD-PARTY-NOTICES.md`. Both files must stay with the',
      'copy. Do not edit the vendored files: regenerate with `npm run vendor:dashboard` (maintainers; no token needed,',
      'the packages are public on npmjs.org) after changing `apps/dashboard/vendor/versions.json`.',
      '',
      ...Object.entries(versions).map(
        ([name, version]) => `- \`${name}\` ${version}`,
      ),
      '',
      ...files.map((file) => `- \`${file.to}\` from \`${file.from}\``),
      '',
    ].join('\n'),
  );
}

// Downloads and extracts one package from npmjs.org into a temp directory.
function npmPack(name, version, scratch) {
  const npmrc = join(scratch, '.npmrc');
  writeFileSync(npmrc, '@nyt87:registry=https://registry.npmjs.org/\n');
  const out = join(scratch, `${name.replace('/', '_')}-${version}`);
  mkdirSync(out, { recursive: true });
  execFileSync(
    'npm',
    [
      'pack',
      `${name}@${version}`,
      '--pack-destination',
      out,
      '--userconfig',
      npmrc,
      '--silent',
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const tarball = `${out}/${name.replace('@', '').replace('/', '-')}-${version}.tgz`;
  execFileSync('tar', ['-xzf', tarball, '-C', out]);
  return join(out, 'package');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const versions = JSON.parse(
    readFileSync(join(root, 'vendor/versions.json'), 'utf8'),
  );
  const scratch = mkdtempSync(join(tmpdir(), 'gori-vendor-'));
  try {
    await vendorDesignSystem({
      versions,
      outDir: join(root, 'public/vendor'),
      pack: (name, version) => npmPack(name, version, scratch),
    });
    console.log('Vendored into apps/dashboard/public/vendor');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
