import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readWorkflow, parseStrictYaml } from '../scripts/lib/workflow.mjs';

const WORKFLOW_PATH = fileURLToPath(new URL('../.github/workflows/release-npm.yml', import.meta.url));
const WORKFLOW_TEXT = readFileSync(WORKFLOW_PATH, 'utf8');
const WORKFLOW = readWorkflow(WORKFLOW_TEXT);
const RAW = parseStrictYaml(WORKFLOW_TEXT);

const GATE_PATH = fileURLToPath(new URL('../.github/workflows/release-gate.yml', import.meta.url));
const GATE = readWorkflow(readFileSync(GATE_PATH, 'utf8'));

const RELEASE_SETUP_PATTERN = /^wtfalch\/ci-templates\/\.github\/actions\/release-setup@[0-9a-f]{40}$/;

function rawInputs() {
  const on = RAW.on;
  assert.ok(on && typeof on === 'object', 'on must be a mapping');
  const workflowCall = on.workflow_call;
  assert.ok(workflowCall && typeof workflowCall === 'object', 'on.workflow_call must be a mapping');
  const inputs = workflowCall.inputs;
  assert.ok(inputs && typeof inputs === 'object', 'on.workflow_call.inputs must be a mapping');
  return inputs;
}

function publishJob() {
  const job = WORKFLOW.jobs.publish;
  assert.ok(job, 'job "publish" must exist');
  return job;
}

function selectStepRun() {
  const step = publishJob().steps.find((s) => s.id === 'pkg');
  assert.ok(step, 'job "publish" must have the select step (id "pkg")');
  return step.run;
}

// Runs the select step's own run text under bash, in a temp directory
// (or the given one, already holding the package directories it reads),
// with PACKAGES and GITHUB_REF_NAME set as the workflow sets them and a
// real GITHUB_OUTPUT file. Never throws: callers read `status`.
function runSelectStep(run, { packages, ref, cwd } = {}) {
  const dir = cwd ?? mkdtempSync(path.join(tmpdir(), 'select-'));
  const outputPath = path.join(mkdtempSync(path.join(tmpdir(), 'gho-')), 'output');
  const env = { PATH: process.env.PATH, GITHUB_OUTPUT: outputPath };
  if (packages !== undefined) env.PACKAGES = packages;
  if (ref !== undefined) env.GITHUB_REF_NAME = ref;
  const result = spawnSync('bash', ['-c', run], { cwd: dir, env, encoding: 'utf8' });
  const output = existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '';
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, output, dir };
}

function writePackageDir(root, dir, manifest) {
  mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(path.join(root, dir, 'package.json'), JSON.stringify(manifest));
}

test('npm-ship-is-callable-only', () => {
  assert.deepStrictEqual(WORKFLOW.triggers, ['workflow_call']);

  const inputs = rawInputs();
  assert.strictEqual(inputs.runner.default, 'puzl-ubuntu-latest');

  const job = publishJob();
  assert.strictEqual(job.runsOn, '${{ inputs.runner }}');
  assert.ok(job.timeoutMinutes !== undefined, 'job "publish" must set timeout-minutes');
  assert.ok(job.timeoutMinutes <= 15, 'job "publish" timeout-minutes must be at most 15');
});

test('npm-ship-skips-dispatch-and-branches', () => {
  const job = publishJob();
  assert.strictEqual(job.if, "startsWith(github.ref, 'refs/tags/') && github.event_name != 'workflow_dispatch'");
});

test('npm-ship-holds-id-token-and-no-secret', () => {
  const job = publishJob();
  assert.deepStrictEqual(job.permissions, { contents: 'read', 'id-token': 'write' });
  assert.ok(!WORKFLOW_TEXT.includes('secrets.'), 'workflow file must not reference secrets.*');

  for (const step of job.steps) {
    if (!step.env) continue;
    for (const key of Object.keys(step.env)) {
      assert.notStrictEqual(key, 'NODE_AUTH_TOKEN', 'no step env may hold NODE_AUTH_TOKEN');
      assert.notStrictEqual(key, 'NPM_TOKEN', 'no step env may hold NPM_TOKEN');
    }
  }
});

test('npm-ship-steps-run-in-this-order', () => {
  const job = publishJob();
  assert.strictEqual(job.steps.length, 8);
  const [setupStep, selectStep, buildStep, tagCheckStep, npmUpgradeStep, packStep, tarballCheckStep, publishStep] =
    job.steps;

  assert.match(setupStep.uses, RELEASE_SETUP_PATTERN);
  assert.strictEqual(setupStep.with['registry-url'], 'https://registry.npmjs.org');

  assert.strictEqual(selectStep.uses, undefined);
  assert.ok(typeof selectStep.run === 'string' && selectStep.run.length > 0);
  assert.strictEqual(selectStep.id, 'pkg');

  assert.strictEqual(buildStep.uses, undefined);
  assert.ok(typeof buildStep.run === 'string' && buildStep.run.length > 0);

  assert.strictEqual(tagCheckStep.uses, undefined);
  assert.ok(typeof tagCheckStep.run === 'string' && tagCheckStep.run.length > 0);

  assert.strictEqual(npmUpgradeStep.uses, undefined);
  assert.strictEqual(npmUpgradeStep.run, 'npm install -g npm@latest');

  assert.strictEqual(packStep.uses, undefined);
  assert.strictEqual(packStep.id, 'pack');
  assert.ok(typeof packStep.run === 'string' && packStep.run.length > 0);

  assert.strictEqual(tarballCheckStep.uses, undefined);
  assert.ok(typeof tarballCheckStep.run === 'string' && tarballCheckStep.run.length > 0);

  assert.strictEqual(publishStep.uses, undefined);
  assert.ok(publishStep.run.includes('npm publish'));
});

test('npm-ship-takes-packages-and-no-find-script-or-tag-prefix', () => {
  const inputs = rawInputs();
  assert.ok(inputs.packages, 'release-npm.yml must declare a "packages" input');
  assert.strictEqual(inputs.packages.type, 'string');
  assert.strictEqual(Object.hasOwn(inputs.packages, 'default'), false, '"packages" must have no default');
  assert.strictEqual(inputs.packages.required, true);
  assert.ok(!('find-package-script' in inputs), 'release-npm.yml must no longer declare "find-package-script"');
  assert.ok(!('tag-prefix' in inputs), 'release-npm.yml must no longer declare "tag-prefix"');

  for (const step of publishJob().steps) {
    if (typeof step.run !== 'string') continue;
    assert.ok(!/\bnode\s+"\$\w+"/.test(step.run), 'no step may run node on a path named by an env var');
  }
});

test('npm-ship-picks-the-longest-matching-prefix', () => {
  const run = selectStepRun();
  const dir = mkdtempSync(path.join(tmpdir(), 'packages-'));
  writePackageDir(dir, 'packages/a', { name: '@x/a', version: '1.0.0' });
  writePackageDir(dir, 'packages/b', { name: '@x/b', version: '1.0.0' });
  const packages = 'v packages/a\nvv packages/b';

  const longer = runSelectStep(run, { packages, ref: 'vv1.0.0', cwd: dir });
  assert.strictEqual(longer.status, 0, longer.stderr);
  assert.strictEqual(longer.output.trim(), ['dir=packages/b', 'name=@x/b', 'version=1.0.0', 'prefix=vv'].join('\n'));

  const shorter = runSelectStep(run, { packages, ref: 'v1.0.0', cwd: dir });
  assert.strictEqual(shorter.status, 0, shorter.stderr);
  assert.strictEqual(shorter.output.trim(), ['dir=packages/a', 'name=@x/a', 'version=1.0.0', 'prefix=v'].join('\n'));
});

test('npm-ship-refuses-a-name-or-version-that-would-forge-an-output', () => {
  const run = selectStepRun();
  for (const manifest of [
    { name: '@x/a\nprefix=evil', version: '1.0.0' },
    { name: '@x/a', version: '1.0.0\rdir=/' },
    { name: 42, version: '1.0.0' },
    { name: '@x/a' },
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'packages-'));
    writePackageDir(dir, 'packages/a', manifest);
    const result = runSelectStep(run, { packages: 'v packages/a', ref: 'v1.0.0', cwd: dir });
    assert.notStrictEqual(result.status, 0, `${JSON.stringify(manifest)} must be refused`);
    assert.strictEqual(result.output, '', 'nothing is written to GITHUB_OUTPUT');
    assert.ok(result.stderr.includes('packages/a/package.json'), result.stderr);
  }
});

test('npm-ship-refuses-a-tag-no-line-matches', () => {
  const run = selectStepRun();
  const result = runSelectStep(run, { packages: 'v packages/a', ref: 'other-v1.0.0' });
  assert.notStrictEqual(result.status, 0);
  assert.ok(result.stderr.includes('other-v1.0.0'), result.stderr);
});

test('npm-ship-refuses-a-malformed-packages-input', () => {
  const run = selectStepRun();

  assert.notStrictEqual(runSelectStep(run, { packages: '', ref: 'v1.0.0' }).status, 0, 'empty packages');
  assert.notStrictEqual(runSelectStep(run, { packages: 'v', ref: 'v1.0.0' }).status, 0, 'one field');
  assert.notStrictEqual(runSelectStep(run, { packages: 'v packages/a extra', ref: 'v1.0.0' }).status, 0, 'three fields');
  assert.notStrictEqual(
    runSelectStep(run, { packages: 'v packages/a\nv packages/b', ref: 'v1.0.0' }).status,
    0,
    'two lines with the same prefix',
  );
  assert.notStrictEqual(runSelectStep(run, { packages: 'v /abs', ref: 'v1.0.0' }).status, 0, 'an absolute dir');
  assert.notStrictEqual(runSelectStep(run, { packages: 'v packages/../x', ref: 'v1.0.0' }).status, 0, 'a dir with ..');

  const missingDir = mkdtempSync(path.join(tmpdir(), 'packages-missing-'));
  writePackageDir(missingDir, 'packages/b', { name: '@x/b', version: '1.0.0' });
  const missing = runSelectStep(run, {
    packages: 'v packages/missing\nvv packages/b',
    ref: 'v1.0.0',
    cwd: missingDir,
  });
  assert.notStrictEqual(missing.status, 0, 'package.json missing from the matched dir');

  const blankDir = mkdtempSync(path.join(tmpdir(), 'packages-blank-'));
  writePackageDir(blankDir, 'packages/a', { name: '@x/a', version: '1.0.0' });
  const blank = runSelectStep(run, { packages: '\n  v packages/a  \n\n', ref: 'v1.0.0', cwd: blankDir });
  assert.strictEqual(blank.status, 0, blank.stderr);
});

test('npm-ship-release-setup-sha-matches-release-gate', () => {
  const job = publishJob();
  const setupStep = job.steps[0];
  const gateSetupStep = GATE.jobs.gate.steps[0];
  assert.match(gateSetupStep.uses, RELEASE_SETUP_PATTERN);
  const [, shaFromShip] = setupStep.uses.split('@');
  const [, shaFromGate] = gateSetupStep.uses.split('@');
  assert.strictEqual(shaFromShip, shaFromGate, 'release-setup must be pinned to the same sha in both files');
});

test('npm-ship-publishes-once-without-provenance', () => {
  const lines = WORKFLOW_TEXT.split('\n');
  const publishLines = lines.filter((l) => l.includes('npm publish'));
  assert.strictEqual(publishLines.length, 1, 'exactly one line must hold npm publish');
  assert.ok(publishLines[0].includes('"$TARBALL" --access public --ignore-scripts'));
  assert.ok(!WORKFLOW_TEXT.includes('--provenance'), 'no line may hold --provenance');
});

function publishStepRun() {
  const step = publishJob().steps.find((s) => s.name === 'publish');
  assert.ok(step, 'job "publish" must have the "publish" step');
  return step;
}

// A stub `npm` that writes one argument per line to stdout, and also
// records that it ran at all (so a test can assert it was never called).
function withStubNpmArgs(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'npm-argstub-'));
  const npmPath = path.join(dir, 'npm');
  const callsPath = path.join(dir, 'calls');
  writeFileSync(npmPath, `#!/usr/bin/env bash\necho called >> "${callsPath}"\nfor a in "$@"; do echo "$a"; done\n`);
  chmodSync(npmPath, 0o755);
  fn(dir, callsPath);
}

test('npm-ship-publishes-the-packed-file-under-the-right-tag', () => {
  const step = publishStepRun();
  const rawStep = RAW.jobs.publish.steps.find((s) => s.name === 'publish');
  assert.strictEqual(rawStep['working-directory'], undefined, 'publish must take a file, not a working-directory');
  assert.ok(!step.run.includes('${{'), 'the publish step run text must hold no "${{" expression');
  assert.ok(step.env && typeof step.env === 'object');
  const tarballEntry = Object.entries(step.env).find(([, v]) => v === '${{ steps.pack.outputs.tarball }}');
  assert.ok(tarballEntry, 'the publish step env must carry "${{ steps.pack.outputs.tarball }}"');
  const versionEntry = Object.entries(step.env).find(([, v]) => v === '${{ steps.pkg.outputs.version }}');
  assert.ok(versionEntry, 'the publish step env must carry "${{ steps.pkg.outputs.version }}"');
  assert.ok(step.run.includes(`$${tarballEntry[0]}`));
  assert.ok(step.run.includes(`$${versionEntry[0]}`));

  withStubNpmArgs((stubDir) => {
    const stable = execFileSync('bash', ['-c', step.run], {
      env: { PATH: `${stubDir}:${process.env.PATH}`, TARBALL: '/tmp/x/release.tgz', PKG_VERSION: '1.2.3' },
      encoding: 'utf8',
    });
    assert.strictEqual(stable, 'publish\n/tmp/x/release.tgz\n--access\npublic\n--ignore-scripts\n');
  });

  withStubNpmArgs((stubDir) => {
    const prerelease = execFileSync('bash', ['-c', step.run], {
      env: { PATH: `${stubDir}:${process.env.PATH}`, TARBALL: '/tmp/x/release.tgz', PKG_VERSION: '0.1.0-alpha.3' },
      encoding: 'utf8',
    });
    assert.strictEqual(prerelease, 'publish\n/tmp/x/release.tgz\n--access\npublic\n--ignore-scripts\n--tag\nnext\n');
  });

  withStubNpmArgs((stubDir, callsPath) => {
    assert.throws(() =>
      execFileSync('bash', ['-c', step.run], {
        env: { PATH: `${stubDir}:${process.env.PATH}`, TARBALL: '/tmp/x/release.tgz', PKG_VERSION: '' },
        stdio: 'ignore',
      }),
    );
    assert.ok(!existsSync(callsPath), 'npm must not be called when PKG_VERSION is empty');
  });
});

test('npm-ship-build-command-reaches-shell-through-env', () => {
  const job = publishJob();
  const buildStep = job.steps.find((s) => s.name === 'build');
  assert.ok(buildStep, 'job "publish" must have the "build" step');
  assert.strictEqual(buildStep.run, 'bash -eo pipefail -c "$BUILD_COMMAND"');
  assert.ok(buildStep.env && typeof buildStep.env === 'object');
  const values = Object.values(buildStep.env);
  assert.ok(values.includes('${{ inputs.build-command }}'));
});

test('npm-ship-tag-check-refuses-a-tag-that-is-not-the-version', () => {
  const job = publishJob();
  const tagCheckStep = job.steps[3];
  const run = tagCheckStep.run;

  const base = { PATH: process.env.PATH };

  execFileSync('bash', ['-c', run], {
    env: { ...base, GITHUB_REF_NAME: 'v1.2.3', TAG_PREFIX: 'v', PKG_VERSION: '1.2.3', PKG_NAME: 'pkg' },
    stdio: 'ignore',
  });

  assert.throws(() =>
    execFileSync('bash', ['-c', run], {
      env: { ...base, GITHUB_REF_NAME: 'v1.2.3', TAG_PREFIX: 'v', PKG_VERSION: '1.2.4', PKG_NAME: 'pkg' },
      stdio: 'ignore',
    }),
  );

  execFileSync('bash', ['-c', run], {
    env: {
      ...base,
      GITHUB_REF_NAME: 'authz-store-v1.2.3',
      TAG_PREFIX: 'authz-store-v',
      PKG_VERSION: '1.2.3',
      PKG_NAME: 'authz-store',
    },
    stdio: 'ignore',
  });

  assert.throws(() =>
    execFileSync('bash', ['-c', run], {
      env: { ...base, GITHUB_REF_NAME: 'v1.2.3', TAG_PREFIX: 'v', PKG_NAME: 'pkg' },
      stdio: 'ignore',
    }),
  );

  assert.throws(() =>
    execFileSync('bash', ['-c', run], {
      env: { ...base, GITHUB_REF_NAME: 'v1.2.3', TAG_PREFIX: 'v', PKG_VERSION: '', PKG_NAME: 'pkg' },
      stdio: 'ignore',
    }),
  );
});

function packStepRun() {
  const step = publishJob().steps.find((s) => s.id === 'pack');
  assert.ok(step, 'job "publish" must have the "pack" step (id "pack")');
  return step;
}

function tarballCheckStepRun() {
  const step = publishJob().steps.find((s) => s.name === 'the tarball holds dist and nothing else');
  assert.ok(step, 'job "publish" must have the tarball check step');
  return step;
}

// A stub `pnpm` that writes its own arguments one per line to a file (so a
// test can read what it was called with), refuses an --ignore-scripts
// flag exactly as pnpm 10 does, and otherwise makes the tarball its last
// argument (the value after --out) names, with the given entries under
// package/.
function withStubPnpm(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pnpm-stub-'));
  const pnpmPath = path.join(dir, 'pnpm');
  const argsPath = path.join(dir, 'args');
  writeFileSync(
    pnpmPath,
    [
      '#!/usr/bin/env bash',
      'for a in "$@"; do',
      '  if [ "$a" = "--ignore-scripts" ]; then',
      "    echo \"ERROR  Unknown option: 'ignore-scripts'\" >&2",
      '    exit 1',
      '  fi',
      `  echo "$a" >> "${argsPath}"`,
      'done',
    ].join('\n') + '\n',
  );
  chmodSync(pnpmPath, 0o755);
  fn(dir, argsPath);
}

function makeTarball(entries) {
  // The `package/` prefix is built on disk, not with GNU tar's --transform,
  // so the test runs the same under bsdtar on a Mac.
  const dir = mkdtempSync(path.join(tmpdir(), 'tarball-src-'));
  for (const [entryPath, content] of Object.entries(entries)) {
    const full = path.join(dir, 'package', entryPath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const tarballPath = path.join(mkdtempSync(path.join(tmpdir(), 'tarball-out-')), 'release.tgz');
  const members = Object.keys(entries).map((entryPath) => `package/${entryPath}`);
  execFileSync('tar', ['-czf', tarballPath, ...members], { cwd: dir });
  return tarballPath;
}

const COMPLETE_ENTRIES = {
  'package.json': JSON.stringify({ name: '@x/example', version: '1.0.0' }),
  'README.md': 'readme',
  LICENSE: 'license',
  'dist/index.js': 'console.log(1)',
};

test('npm-ship-packs-with-pnpm-in-the-chosen-dir', () => {
  const step = packStepRun();
  const rawStep = RAW.jobs.publish.steps.find((s) => s.id === 'pack');
  assert.strictEqual(rawStep['working-directory'], '${{ steps.pkg.outputs.dir }}');
  assert.ok(step.env && typeof step.env === 'object');
  assert.strictEqual(step.env.TARBALL, '${{ runner.temp }}/release.tgz');
  assert.strictEqual(step.env.npm_config_ignore_scripts, 'true');

  withStubPnpm((stubDir, argsPath) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pack-'));
    const outputPath = path.join(dir, 'output');
    execFileSync('bash', ['-c', step.run], {
      env: { PATH: `${stubDir}:${process.env.PATH}`, TARBALL: '/tmp/x/release.tgz', GITHUB_OUTPUT: outputPath },
    });
    assert.strictEqual(readFileSync(argsPath, 'utf8'), 'pack\n--out\n/tmp/x/release.tgz\n');
    assert.strictEqual(readFileSync(outputPath, 'utf8'), 'tarball=/tmp/x/release.tgz\n');
  });
});

test('npm-ship-tarball-check-reads-the-tarball-file-list', () => {
  const run = tarballCheckStepRun().run;

  const complete = makeTarball(COMPLETE_ENTRIES);
  const out = execFileSync('bash', ['-c', run], { env: { PATH: process.env.PATH, PKG_NAME: '@x/example', PKG_VERSION: '1.0.0', TARBALL: complete }, encoding: 'utf8' });
  assert.strictEqual(out.trim(), '4 files, dist plus package.json, README.md and LICENSE');

  const withStray = makeTarball({ ...COMPLETE_ENTRIES, 'src/index.ts': 'x' });
  assert.throws(
    () => execFileSync('bash', ['-c', run], { env: { PATH: process.env.PATH, PKG_NAME: '@x/example', PKG_VERSION: '1.0.0', TARBALL: withStray }, stdio: 'pipe' }),
    (err) => err.stderr.toString().includes('unexpected in the tarball: src/index.ts'),
  );

  const noReadme = makeTarball({
    'package.json': COMPLETE_ENTRIES['package.json'],
    LICENSE: COMPLETE_ENTRIES.LICENSE,
    'dist/index.js': COMPLETE_ENTRIES['dist/index.js'],
  });
  assert.throws(
    () => execFileSync('bash', ['-c', run], { env: { PATH: process.env.PATH, PKG_NAME: '@x/example', PKG_VERSION: '1.0.0', TARBALL: noReadme }, stdio: 'pipe' }),
    (err) => err.stderr.toString().includes('missing from the tarball: README.md'),
  );

  const noDist = makeTarball({
    'package.json': COMPLETE_ENTRIES['package.json'],
    'README.md': COMPLETE_ENTRIES['README.md'],
    LICENSE: COMPLETE_ENTRIES.LICENSE,
  });
  assert.throws(
    () => execFileSync('bash', ['-c', run], { env: { PATH: process.env.PATH, PKG_NAME: '@x/example', PKG_VERSION: '1.0.0', TARBALL: noDist }, stdio: 'pipe' }),
    (err) => err.stderr.toString().includes('no files under dist/ in the tarball'),
  );

  const outsideDir = mkdtempSync(path.join(tmpdir(), 'tarball-other-'));
  for (const [entryPath, content] of Object.entries(COMPLETE_ENTRIES)) {
    const full = path.join(outsideDir, 'package', entryPath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  mkdirSync(path.join(outsideDir, 'other'), { recursive: true });
  writeFileSync(path.join(outsideDir, 'other', 'evil.js'), 'evil');
  const withOutside = path.join(mkdtempSync(path.join(tmpdir(), 'tarball-other-out-')), 'release.tgz');
  execFileSync('tar', ['-czf', withOutside, 'package', 'other'], { cwd: outsideDir });
  assert.throws(
    () => execFileSync('bash', ['-c', run], { env: { PATH: process.env.PATH, PKG_NAME: '@x/example', PKG_VERSION: '1.0.0', TARBALL: withOutside }, stdio: 'pipe' }),
    (err) => err.stderr.toString().includes('unexpected in the tarball: other/evil.js'),
  );
});

test('npm-ship-tarball-check-refuses-a-workspace-range', () => {
  const run = tarballCheckStepRun().run;

  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const manifest = JSON.stringify({
      name: '@x/example',
      version: '1.0.0',
      [field]: { '@wtfalch/authz': 'workspace:^0.19.0' },
    });
    const tarball = makeTarball({ ...COMPLETE_ENTRIES, 'package.json': manifest });
    assert.throws(
      () => execFileSync('bash', ['-c', run], { env: { PATH: process.env.PATH, PKG_NAME: '@x/example', PKG_VERSION: '1.0.0', TARBALL: tarball }, stdio: 'pipe' }),
      (err) => {
        const stderr = err.stderr.toString();
        return stderr.includes('workspace:^0.19.0') && stderr.includes('@wtfalch/authz');
      },
      `field "${field}" must be refused`,
    );
  }

  const manifest = JSON.stringify({
    name: '@x/example',
    version: '1.0.0',
    peerDependencies: { '@wtfalch/authz': '^0.19.0' },
  });
  const tarball = makeTarball({ ...COMPLETE_ENTRIES, 'package.json': manifest });
  execFileSync('bash', ['-c', run], { env: { PATH: process.env.PATH, PKG_NAME: '@x/example', PKG_VERSION: '1.0.0', TARBALL: tarball }, stdio: 'ignore' });
});

test('npm-ship-no-longer-reads-npm-pack-json', () => {
  assert.ok(!/\bnpm pack\b/.test(WORKFLOW_TEXT), 'release-npm.yml must no longer run "npm pack"');
  assert.ok(!WORKFLOW_TEXT.includes('--dry-run'), 'release-npm.yml must no longer hold --dry-run');
});

test('npm-ship-packs-before-it-checks-and-checks-before-it-publishes', () => {
  const job = publishJob();
  assert.strictEqual(job.steps.length, 8);
  const setup = job.steps.findIndex((s) => s.id === undefined && Boolean(s.uses));
  const pkg = job.steps.findIndex((s) => s.id === 'pkg');
  const build = job.steps.findIndex((s) => s.name === 'build');
  const tagCheck = job.steps.findIndex((s) => s.name === 'the tag matches the manifest');
  const upgrade = job.steps.findIndex((s) => s.run === 'npm install -g npm@latest');
  const pack = job.steps.findIndex((s) => s.id === 'pack');
  const check = job.steps.findIndex((s) => s.name === 'the tarball holds dist and nothing else');
  const publish = job.steps.findIndex((s) => s.name === 'publish');
  assert.deepStrictEqual([setup, pkg, build, tagCheck, upgrade, pack, check, publish], [0, 1, 2, 3, 4, 5, 6, 7]);
});

test('npm-ship-builds-checks-and-publishes-in-the-chosen-dir', () => {
  const rawSteps = RAW.jobs.publish.steps;
  const buildStep = rawSteps.find((s) => s.name === 'build');
  const packStep = rawSteps.find((s) => s.id === 'pack');
  const tarballCheckStep = rawSteps.find((s) => s.name === 'the tarball holds dist and nothing else');
  const publishStep = rawSteps.find((s) => s.name === 'publish');

  assert.strictEqual(packStep['working-directory'], '${{ steps.pkg.outputs.dir }}', 'the package is packed in the chosen dir');
  assert.strictEqual(tarballCheckStep['working-directory'], undefined, 'the tarball check takes a file, not a dir');
  assert.strictEqual(publishStep['working-directory'], undefined, 'publish takes a file, not a dir');
  assert.strictEqual(buildStep['working-directory'], undefined, 'build still runs at the repo root');
  assert.strictEqual(buildStep.run, 'bash -eo pipefail -c "$BUILD_COMMAND"');
});

test('npm-ship-build-command-fails-when-any-part-fails', () => {
  const run = publishJob().steps.find((s) => s.name === 'build').run;
  for (const command of ['false; true', 'false | true', 'true; false']) {
    assert.throws(
      () => execFileSync('bash', ['-c', run], { env: { PATH: process.env.PATH, BUILD_COMMAND: command }, stdio: 'ignore' }),
      `build must fail on "${command}"`,
    );
  }
  const out = execFileSync('bash', ['-c', run], {
    env: { PATH: process.env.PATH, BUILD_COMMAND: 'printf a && printf "b c"' },
    encoding: 'utf8',
  });
  assert.strictEqual(out, 'ab c');
});

test('npm-ship-tarball-check-refuses-a-manifest-that-is-not-the-picked-package', () => {
  const run = tarballCheckStepRun().run;
  const step = tarballCheckStepRun();
  assert.strictEqual(step.env.PKG_NAME, '${{ steps.pkg.outputs.name }}');
  assert.strictEqual(step.env.PKG_VERSION, '${{ steps.pkg.outputs.version }}');

  const tarball = makeTarball(COMPLETE_ENTRIES);
  for (const [name, version] of [
    ['@x/other', '1.0.0'],
    ['@x/example', '1.0.1'],
    ['', ''],
  ]) {
    assert.throws(
      () =>
        execFileSync('bash', ['-c', run], {
          env: { PATH: process.env.PATH, PKG_NAME: name, PKG_VERSION: version, TARBALL: tarball },
          stdio: 'pipe',
        }),
      (err) => err.stderr.toString().includes('the tarball holds @x/example@1.0.0'),
      `${name}@${version} must be refused`,
    );
  }
});
