import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FILES, vendorDesignSystem } from '../scripts/vendor-design-system.mjs';

const here = new URL('..', import.meta.url).pathname;
const vendorDir = join(here, 'public/vendor');
const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');
const versions = {
  '@nyt87/tokens': '1.0.0',
  '@nyt87/ui': '2.0.0',
  '@nyt87/icons': '3.0.0',
};

// A fake `pack` that builds a package directory containing every mapped file (and a theme-scope.js that must not be copied).
function fakePack({ skip } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gori-pack-'));
  return {
    root,
    pack: async (name, version) => {
      const dir = join(root, `${name.replace('/', '_')}-${version}`);
      for (const file of FILES.filter(
        (f) => f.pkg === name && f.from !== skip,
      )) {
        mkdirSync(dirname(join(dir, file.from)), { recursive: true });
        writeFileSync(
          join(dir, file.from),
          `/* ${name}@${version} ${file.from} */\n`,
        );
      }
      mkdirSync(join(dir, 'dist'), { recursive: true });
      writeFileSync(
        join(dir, 'dist/theme-scope.js'),
        '/* must not be vendored */',
      );
      return dir;
    },
  };
}

test('vendorDesignSystem copies the mapped files and writes a manifest with checksums', async () => {
  const { root, pack } = fakePack();
  const out = mkdtempSync(join(tmpdir(), 'gori-out-'));
  try {
    await vendorDesignSystem({ versions, outDir: out, pack });
    for (const file of FILES)
      assert.ok(existsSync(join(out, file.to)), file.to);
    const manifest = JSON.parse(
      readFileSync(join(out, 'manifest.json'), 'utf8'),
    );
    assert.deepEqual(manifest.packages, versions);
    for (const entry of manifest.files)
      assert.equal(entry.sha256, sha(readFileSync(join(out, entry.to))));
    const notice = readFileSync(join(out, 'NOTICE.md'), 'utf8');
    assert.match(notice, /MIT/);
    assert.match(notice, /LICENSE/);
    assert.match(notice, /THIRD-PARTY-NOTICES\.md/);
    assert.doesNotMatch(
      notice,
      /distributed here under this repository's/,
      'the files keep their own licence',
    );
    assert.ok(!existsSync(join(out, 'theme-scope.js')));
    assert.ok(!readdirSync(out).some((name) => name.includes('theme-scope')));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test('the file map never includes the theme-scope element, which sets inline styles', () => {
  assert.ok(
    !FILES.some(
      (file) => /theme-scope/.test(file.from) || /theme-scope/.test(file.to),
    ),
  );
});

test('vendorDesignSystem fails with a clear message when a mapped file is missing', async () => {
  const { root, pack } = fakePack({ skip: 'dist/themes/gori.css' });
  try {
    await assert.rejects(
      () =>
        vendorDesignSystem({
          versions,
          outDir: mkdtempSync(join(tmpdir(), 'gori-out-')),
          pack,
        }),
      /Missing dist\/themes\/gori\.css in @nyt87\/tokens@1\.0\.0/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Checks on the committed output.
test('versions.json matches the committed manifest', () => {
  const pinned = JSON.parse(
    readFileSync(join(here, 'vendor/versions.json'), 'utf8'),
  );
  const manifest = JSON.parse(
    readFileSync(join(vendorDir, 'manifest.json'), 'utf8'),
  );
  assert.deepEqual(manifest.packages, pinned);
});

test('every vendored file exists and matches its recorded checksum (no hand edits)', () => {
  const manifest = JSON.parse(
    readFileSync(join(vendorDir, 'manifest.json'), 'utf8'),
  );
  assert.deepEqual(
    manifest.files.map((f) => f.to).sort(),
    FILES.map((f) => f.to).sort(),
  );
  for (const entry of manifest.files)
    assert.equal(
      sha(readFileSync(join(vendorDir, entry.to))),
      entry.sha256,
      entry.to,
    );
});

test('the Gori theme and the dashboard behaviours are vendored', () => {
  assert.match(
    readFileSync(join(vendorDir, 'gori.css'), 'utf8'),
    /data-accent='gori'/,
  );
  for (const name of ['menu.js', 'modal.js', 'tabs.js', 'copy.js'])
    assert.ok(existsSync(join(vendorDir, name)), name);
});

test('no vendored script sets inline styles (the CSP forbids them)', () => {
  for (const name of readdirSync(vendorDir).filter((f) => f.endsWith('.js'))) {
    assert.doesNotMatch(
      readFileSync(join(vendorDir, name), 'utf8'),
      /\.style\b|cssText|createElement\(['"]style|setAttribute\(['"]style/,
      name,
    );
  }
});

test('the sprite contains every icon the dashboard uses', () => {
  const sprite = readFileSync(join(vendorDir, 'sprite.svg'), 'utf8');
  for (const icon of [
    'layout-dashboard',
    'plug',
    'link',
    'activity',
    'rotate-ccw-clock',
    'key-round',
    'lock-keyhole',
    'menu',
    'x',
    'copy',
    'check',
    'plus',
    'trash',
    'refresh-cw',
    'sun',
    'moon',
    'external-link',
    'log-out',
  ]) {
    assert.match(sprite, new RegExp(`id="${icon}"`), icon);
  }
});

test('the design system licence and third-party notices travel with the vendored files', () => {
  const license = readFileSync(join(vendorDir, 'LICENSE'), 'utf8');
  assert.match(license, /^MIT License\n/);
  assert.match(license, /Copyright \(c\) 2026 NYT87/);
  const notices = readFileSync(
    join(vendorDir, 'THIRD-PARTY-NOTICES.md'),
    'utf8',
  );
  for (const needle of [
    'Lucide Icons and Contributors',
    'GitHub Inc.',
    'Simple Icons',
  ])
    assert.match(notices, new RegExp(needle), needle);
  assert.match(readFileSync(join(vendorDir, 'NOTICE.md'), 'utf8'), /MIT/);
});
