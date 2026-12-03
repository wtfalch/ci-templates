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
  assert.strictEqual(job.steps.length, 7);
  const [setupStep, selectStep, buildStep, tagCheckStep, npmUpgradeStep, tarballCheckStep, publishStep] =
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

  assert.strictEqual(tarballCheckStep.uses, undefined);
  assert.ok(typeof tarballCheckStep.run === 'string' && tarballCheckStep.run.length > 0);

  assert.strictEqual(npmUpgradeStep.uses, undefined);
  assert.strictEqual(npmUpgradeStep.run, 'npm install -g npm@latest');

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
  assert.ok(publishLines[0].includes('--access public --ignore-scripts'));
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

test('npm-ship-publishes-a-prerelease-under-next', () => {
  const run = publishStepRun().run;
  withStubNpmArgs((stubDir) => {
    const out = execFileSync('bash', ['-c', run], {
      env: { PATH: `${stubDir}:${process.env.PATH}`, PKG_VERSION: '0.1.0-alpha.3' },
      encoding: 'utf8',
    });
    assert.strictEqual(out, 'publish\n--access\npublic\n--ignore-scripts\n--tag\nnext\n');
  });
});

test('npm-ship-publishes-a-stable-version-under-the-default-tag', () => {
  const run = publishStepRun().run;
  withStubNpmArgs((stubDir) => {
    const out = execFileSync('bash', ['-c', run], {
      env: { PATH: `${stubDir}:${process.env.PATH}`, PKG_VERSION: '1.2.3' },
      encoding: 'utf8',
    });
    assert.strictEqual(out, 'publish\n--access\npublic\n--ignore-scripts\n');
  });
});

test('npm-ship-publish-step-reads-the-version-through-env', () => {
  const step = publishStepRun();
  assert.ok(!step.run.includes('${{'), 'the publish step run text must hold no "${{" expression');
  assert.ok(step.env && typeof step.env === 'object');
  const entry = Object.entries(step.env).find(([, v]) => v === '${{ steps.pkg.outputs.version }}');
  assert.ok(entry, 'the publish step env must carry "${{ steps.pkg.outputs.version }}"');
  assert.ok(step.run.includes(`$${entry[0]}`), 'the run text must read the version through that env var');
});

test('npm-ship-refuses-to-publish-a-version-with-no-value', () => {
  const run = publishStepRun().run;
  withStubNpmArgs((stubDir, callsPath) => {
    assert.throws(() =>
      execFileSync('bash', ['-c', run], {
        env: { PATH: `${stubDir}:${process.env.PATH}`, PKG_VERSION: '' },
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

function withStubNpm(packJson, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'npm-stub-'));
  const npmPath = path.join(dir, 'npm');
  writeFileSync(
    npmPath,
    `#!/usr/bin/env bash\ncat <<'JSON'\n${JSON.stringify(packJson)}\nJSON\n`,
  );
  chmodSync(npmPath, 0o755);
  fn(dir);
}

test('npm-ship-tarball-check-refuses-stray-and-missing-files', () => {
  const job = publishJob();
  const tarballCheckStep = job.steps.find((s) => s.name === 'the tarball holds dist and nothing else');
  const run = tarballCheckStep.run;

  const complete = [{ files: [{ path: 'dist/index.js' }, { path: 'package.json' }, { path: 'README.md' }, { path: 'LICENSE' }] }];
  withStubNpm(complete, (stubDir) => {
    execFileSync('bash', ['-c', run], {
      env: { PATH: `${stubDir}:${process.env.PATH}` },
      stdio: 'ignore',
    });
  });

  const missingReadme = [{ files: [{ path: 'dist/index.js' }, { path: 'package.json' }, { path: 'LICENSE' }] }];
  withStubNpm(missingReadme, (stubDir) => {
    assert.throws(() =>
      execFileSync('bash', ['-c', run], {
        env: { PATH: `${stubDir}:${process.env.PATH}` },
        stdio: 'ignore',
      }),
    );
  });

  const strayFile = [
    {
      files: [
        { path: 'dist/index.js' },
        { path: 'package.json' },
        { path: 'README.md' },
        { path: 'LICENSE' },
        { path: 'src/index.ts' },
      ],
    },
  ];
  withStubNpm(strayFile, (stubDir) => {
    assert.throws(() =>
      execFileSync('bash', ['-c', run], {
        env: { PATH: `${stubDir}:${process.env.PATH}` },
        stdio: 'ignore',
      }),
    );
  });

  const noDist = [{ files: [{ path: 'package.json' }, { path: 'README.md' }, { path: 'LICENSE' }] }];
  withStubNpm(noDist, (stubDir) => {
    assert.throws(
      () =>
        execFileSync('bash', ['-c', run], {
          env: { PATH: `${stubDir}:${process.env.PATH}` },
          stdio: 'ignore',
        }),
      'a tarball with no file under dist/ must be refused even when nothing is missing or stray',
    );
  });
});

test('npm-ship-tarball-check-handles-both-npm-pack-json-shapes', () => {
  const job = publishJob();
  const tarballCheckStep = job.steps.find((s) => s.name === 'the tarball holds dist and nothing else');
  const run = tarballCheckStep.run;
  const files = [{ path: 'dist/index.js' }, { path: 'package.json' }, { path: 'README.md' }, { path: 'LICENSE' }];

  // npm 11 and earlier: a top-level array.
  withStubNpm([{ files }], (stubDir) => {
    execFileSync('bash', ['-c', run], { env: { PATH: `${stubDir}:${process.env.PATH}` }, stdio: 'ignore' });
  });

  // npm 12+: an object keyed by package name.
  withStubNpm({ '@wtfalch/example': { files } }, (stubDir) => {
    execFileSync('bash', ['-c', run], { env: { PATH: `${stubDir}:${process.env.PATH}` }, stdio: 'ignore' });
  });

  // Neither shape: a clear failure, not a bare property-access crash.
  withStubNpm({}, (stubDir) => {
    assert.throws(() =>
      execFileSync('bash', ['-c', run], { env: { PATH: `${stubDir}:${process.env.PATH}` }, stdio: 'ignore' }),
    );
  });
});

test('npm-ship-checks-the-tarball-under-the-npm-that-publishes', () => {
  const steps = publishJob().steps;
  const upgrade = steps.findIndex((s) => s.run === 'npm install -g npm@latest');
  const check = steps.findIndex((s) => s.name === 'the tarball holds dist and nothing else');
  const publish = steps.findIndex((s) => typeof s.run === 'string' && s.run.includes('npm publish'));
  assert.ok(upgrade !== -1 && check !== -1 && publish !== -1);
  assert.ok(upgrade < check && check < publish, 'npm is upgraded before the tarball check, which runs before publish');
});

test('npm-ship-builds-checks-and-publishes-in-the-chosen-dir', () => {
  const rawSteps = RAW.jobs.publish.steps;
  const buildStep = rawSteps.find((s) => s.name === 'build');
  const tarballCheckStep = rawSteps.find((s) => s.name === 'the tarball holds dist and nothing else');
  const publishStep = rawSteps.find((s) => s.name === 'publish');

  assert.strictEqual(tarballCheckStep['working-directory'], '${{ steps.pkg.outputs.dir }}');
  assert.strictEqual(publishStep['working-directory'], '${{ steps.pkg.outputs.dir }}');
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
