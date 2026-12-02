import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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
  const [setupStep, findPackageStep, buildStep, tagCheckStep, npmUpgradeStep, tarballCheckStep, publishStep] =
    job.steps;

  assert.match(setupStep.uses, RELEASE_SETUP_PATTERN);
  assert.strictEqual(setupStep.with['registry-url'], 'https://registry.npmjs.org');

  assert.strictEqual(findPackageStep.uses, undefined);
  assert.ok(typeof findPackageStep.run === 'string' && findPackageStep.run.length > 0);
  assert.strictEqual(findPackageStep.id, 'pkg');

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
  assert.ok(publishLines[0].includes('--ignore-scripts'));
  assert.ok(!WORKFLOW_TEXT.includes('--provenance'), 'no line may hold --provenance');
});

test('npm-ship-build-command-reaches-shell-through-env', () => {
  const job = publishJob();
  const buildStep = job.steps[2];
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

test('npm-ship-build-command-fails-when-any-part-fails', () => {
  const run = publishJob().steps[2].run;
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
