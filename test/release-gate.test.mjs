import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readWorkflow, parseStrictYaml } from '../scripts/lib/workflow.mjs';

const WORKFLOW_PATH = fileURLToPath(new URL('../.github/workflows/release-gate.yml', import.meta.url));
const WORKFLOW_TEXT = readFileSync(WORKFLOW_PATH, 'utf8');
const WORKFLOW = readWorkflow(WORKFLOW_TEXT);
const RAW = parseStrictYaml(WORKFLOW_TEXT);

const NPM_WORKFLOW_PATH = fileURLToPath(new URL('../.github/workflows/release-npm.yml', import.meta.url));
const NPM_WORKFLOW = readWorkflow(readFileSync(NPM_WORKFLOW_PATH, 'utf8'));

const ACTION_PATH = fileURLToPath(
  new URL('../.github/actions/verify-release-shape/action.yml', import.meta.url),
);
// Resolved the same way the pinned action resolves
// "${{ github.action_path }}/../../../scripts/verify-release-shape.mjs":
// relative to the action's own directory.
const VERIFY_SHAPE_SCRIPT_PATH = path.join(path.dirname(ACTION_PATH), '..', '..', '..', 'scripts', 'verify-release-shape.mjs');

const RELEASE_FIXTURE_PATH = fileURLToPath(new URL('./fixtures/release-valid.yml', import.meta.url));

const RELEASE_SETUP_PATTERN = /^wtfalch\/ci-templates\/\.github\/actions\/release-setup@[0-9a-f]{40}$/;
const VERIFY_SHAPE_PATTERN = /^wtfalch\/ci-templates\/\.github\/actions\/verify-release-shape@[0-9a-f]{40}$/;
const DB_URL = 'postgres://postgres:package-test-only@127.0.0.1:5432/postgres';
const PINNED_COMMIT = '012e3c93e42b6b05ce9744319bbbc7058313259d';

function rawInputs() {
  const on = RAW.on;
  assert.ok(on && typeof on === 'object', 'on must be a mapping');
  const workflowCall = on.workflow_call;
  assert.ok(workflowCall && typeof workflowCall === 'object', 'on.workflow_call must be a mapping');
  const inputs = workflowCall.inputs;
  assert.ok(inputs && typeof inputs === 'object', 'on.workflow_call.inputs must be a mapping');
  return inputs;
}

test('gate-is-callable-only', () => {
  assert.deepStrictEqual(WORKFLOW.triggers, ['workflow_call']);
});

test('gate-runs-on-the-runner-input-defaulting-to-puzl', () => {
  const inputs = rawInputs();
  assert.strictEqual(inputs.runner.default, 'puzl-ubuntu-latest');

  for (const [jobId, job] of Object.entries(WORKFLOW.jobs)) {
    assert.strictEqual(job.runsOn, '${{ inputs.runner }}', `job "${jobId}" must run on "\${{ inputs.runner }}"`);
  }
});

test('gate-sets-up-then-checks-the-shape-then-runs-check', () => {
  const inputs = rawInputs();
  assert.strictEqual(inputs['check-command'].default, 'pnpm check');

  const gate = WORKFLOW.jobs.gate;
  assert.ok(gate, 'job "gate" must exist');
  assert.strictEqual(gate.steps.length, 3);

  const [setupStep, verifyStep, checkStep] = gate.steps;
  assert.match(setupStep.uses, RELEASE_SETUP_PATTERN);
  assert.match(verifyStep.uses, VERIFY_SHAPE_PATTERN);

  assert.strictEqual(checkStep.uses, undefined);
  assert.ok(typeof checkStep.run === 'string' && checkStep.run.trim().length > 0, 'the check step must run something');
  assert.notStrictEqual(checkStep.run, '${{ inputs.check-command }}', 'the input must reach the shell through env, not inline in run');
  assert.ok(checkStep.env && typeof checkStep.env === 'object', 'the check step must set env');
  const checkEnvValues = Object.values(checkStep.env);
  assert.ok(checkEnvValues.includes('${{ inputs.check-command }}'), 'an env var must carry "${{ inputs.check-command }}"');
  const checkEnvKey = Object.entries(checkStep.env).find(([, value]) => value === '${{ inputs.check-command }}')[0];
  assert.ok(checkStep.run.includes(`$${checkEnvKey}`), 'the run text must read the check command through that env var');
});

test('gate-holds-contents-read-and-no-secret', () => {
  assert.deepStrictEqual(WORKFLOW.permissions, { contents: 'read' });

  for (const [jobId, job] of Object.entries(WORKFLOW.jobs)) {
    assert.deepStrictEqual(job.permissions, { contents: 'read' }, `job "${jobId}" permissions must be {contents: read}`);
    assert.strictEqual(job.timeoutMinutes, '${{ inputs.timeout-minutes }}', `job "${jobId}" timeout-minutes must be "\${{ inputs.timeout-minutes }}"`);
  }

  const inputs = rawInputs();
  assert.ok(inputs['timeout-minutes'].default <= 30, 'timeout-minutes default must be at most 30');

  assert.ok(!WORKFLOW_TEXT.includes('id-token'), 'workflow file must not reference id-token');
  assert.ok(!WORKFLOW_TEXT.includes('secrets.'), 'workflow file must not reference secrets.*');
});

test('gate-timeout-is-an-input-defaulting-to-twenty', () => {
  const inputs = rawInputs();
  assert.strictEqual(inputs['timeout-minutes'].type, 'number');
  assert.strictEqual(inputs['timeout-minutes'].default, 20);
});

test('gate-timeout-input-reaches-both-jobs', () => {
  for (const jobId of ['gate', 'gate-postgres']) {
    assert.strictEqual(
      WORKFLOW.jobs[jobId].timeoutMinutes,
      '${{ inputs.timeout-minutes }}',
      `job "${jobId}" timeout-minutes must be "\${{ inputs.timeout-minutes }}"`,
    );
  }
});

test('gate-with-postgres-runs-a-service-and-the-extra-command', () => {
  const inputs = rawInputs();
  assert.strictEqual(inputs.postgres.default, false);
  assert.strictEqual(inputs['postgres-image'].default, 'postgres:17-alpine');
  assert.strictEqual(inputs['database-url-var'].default, 'TEST_DATABASE_URL');
  assert.strictEqual(inputs['extra-command'].default, '');

  const gate = WORKFLOW.jobs.gate;
  const gatePostgres = WORKFLOW.jobs['gate-postgres'];
  assert.ok(gatePostgres, 'job "gate-postgres" must exist');

  assert.strictEqual(gatePostgres.if, '${{ inputs.postgres }}');
  assert.strictEqual(gate.if, '${{ !inputs.postgres }}');

  const rawGatePostgres = RAW.jobs['gate-postgres'];
  const postgresService = rawGatePostgres.services && rawGatePostgres.services.postgres;
  assert.ok(postgresService, 'job "gate-postgres" must declare services.postgres');
  assert.strictEqual(postgresService.image, '${{ inputs.postgres-image }}');

  assert.strictEqual(gatePostgres.steps.length, 4);
  const [setupStep, verifyStep, checkStep, extraStep] = gatePostgres.steps;
  assert.match(setupStep.uses, RELEASE_SETUP_PATTERN);
  assert.match(verifyStep.uses, VERIFY_SHAPE_PATTERN);
  assert.notDeepStrictEqual(checkStep, gate.steps[2], 'the two check steps now differ: only gate-postgres sets the database URL');

  assert.strictEqual(extraStep.uses, undefined);
  assert.strictEqual(extraStep.run, 'env "$URL_VAR=$DB_URL" bash -eo pipefail -c "$EXTRA_COMMAND"');
  assert.notStrictEqual(extraStep.if, undefined, 'the extra-command step must be skippable');
  assert.deepStrictEqual(extraStep.env, {
    URL_VAR: '${{ inputs.database-url-var }}',
    DB_URL,
    EXTRA_COMMAND: '${{ inputs.extra-command }}',
  });

  for (const [jobId, job] of Object.entries(WORKFLOW.jobs)) {
    for (const step of job.steps ?? []) {
      if (step === extraStep || step === checkStep) continue;
      assert.ok(
        !(step.env && 'DB_URL' in step.env),
        `job "${jobId}" step "${step.id ?? step.name ?? step.uses ?? step.run}" must not hold DB_URL in its env`,
      );
    }
  }
});

test('gate-postgres-check-step-holds-the-database-url', () => {
  const checkStep = RAW.jobs['gate-postgres'].steps.find((s) => s.name === 'Run the check command');
  assert.strictEqual(checkStep.run, 'env "$URL_VAR=$DB_URL" bash -eo pipefail -c "$CHECK_COMMAND"');
  assert.deepStrictEqual(checkStep.env, {
    CHECK_COMMAND: '${{ inputs.check-command }}',
    URL_VAR: '${{ inputs.database-url-var }}',
    DB_URL,
  });
});

test('gate-without-postgres-holds-no-database-url', () => {
  const checkStep = RAW.jobs.gate.steps.find((s) => s.name === 'Run the check command');
  assert.strictEqual(checkStep.run, 'bash -eo pipefail -c "$CHECK_COMMAND"');
  assert.deepStrictEqual(checkStep.env, { CHECK_COMMAND: '${{ inputs.check-command }}' });

  for (const step of RAW.jobs.gate.steps) {
    assert.ok(!(step.env && ('DB_URL' in step.env || 'URL_VAR' in step.env)), 'job "gate" must hold no database URL');
  }
});

test('gate-postgres-check-command-sees-the-url-and-fails-on-any-part', () => {
  const run = RAW.jobs['gate-postgres'].steps.find((s) => s.name === 'Run the check command').run;

  const out = execFileSync('bash', ['-c', run], {
    env: { PATH: process.env.PATH, CHECK_COMMAND: 'printenv MY_DB_URL', URL_VAR: 'MY_DB_URL', DB_URL: 'postgres://x' },
    encoding: 'utf8',
  });
  assert.strictEqual(out, 'postgres://x\n');

  assert.throws(() =>
    execFileSync('bash', ['-c', run], {
      env: { PATH: process.env.PATH, CHECK_COMMAND: 'false; true', URL_VAR: 'MY_DB_URL', DB_URL: 'postgres://x' },
      stdio: 'ignore',
    }),
  );
});

test('gate-extra-command-step-is-unchanged', () => {
  const extraStep = RAW.jobs['gate-postgres'].steps.find((s) => s.name === 'Run the extra command');
  assert.strictEqual(extraStep.run, 'env "$URL_VAR=$DB_URL" bash -eo pipefail -c "$EXTRA_COMMAND"');
  assert.deepStrictEqual(extraStep.env, {
    URL_VAR: '${{ inputs.database-url-var }}',
    DB_URL,
    EXTRA_COMMAND: '${{ inputs.extra-command }}',
  });
  assert.strictEqual(extraStep.if, "${{ inputs.extra-command != '' }}");
});

test('check-command-runs-as-one-shell-command', () => {
  for (const jobId of ['gate', 'gate-postgres']) {
    const step = RAW.jobs[jobId].steps.find((s) => s.name === 'Run the check command');
    assert.ok(step, `job "${jobId}" must have the check step`);
    const out = execFileSync('bash', ['-c', step.run], {
      env: { PATH: process.env.PATH, CHECK_COMMAND: 'printf a && printf "b c"', URL_VAR: 'TEST_DATABASE_URL', DB_URL },
      encoding: 'utf8',
    });
    assert.strictEqual(out, 'ab c', `job "${jobId}" must run a compound check command with its quoting intact`);
  }
});

test('caller-commands-fail-when-any-part-fails', () => {
  const steps = [
    ['gate', 'Run the check command', 'CHECK_COMMAND'],
    ['gate-postgres', 'Run the check command', 'CHECK_COMMAND'],
    ['gate-postgres', 'Run the extra command', 'EXTRA_COMMAND'],
  ];
  for (const [jobId, name, key] of steps) {
    const step = RAW.jobs[jobId].steps.find((s) => s.name === name);
    assert.ok(step, `job "${jobId}" must have step "${name}"`);
    for (const command of ['false; true', 'false | true', 'false && true', 'true; false']) {
      const env = { PATH: process.env.PATH, URL_VAR: 'TEST_DATABASE_URL', DB_URL: DB_URL, [key]: command };
      assert.throws(
        () => execFileSync('bash', ['-c', step.run], { env, stdio: 'ignore' }),
        `job "${jobId}" step "${name}" must fail on "${command}"`,
      );
    }
    const ok = { PATH: process.env.PATH, URL_VAR: 'TEST_DATABASE_URL', DB_URL: DB_URL, [key]: 'true; true | true' };
    execFileSync('bash', ['-c', step.run], { env: ok, stdio: 'ignore' });
  }
});

test('gate-verify-pin-names-one-commit-in-both-jobs', () => {
  const gate = WORKFLOW.jobs.gate;
  const gatePostgres = WORKFLOW.jobs['gate-postgres'];

  const gateVerifyStep = gate.steps.find((s) => VERIFY_SHAPE_PATTERN.test(s.uses ?? ''));
  const gatePostgresVerifyStep = gatePostgres.steps.find((s) => VERIFY_SHAPE_PATTERN.test(s.uses ?? ''));
  assert.ok(gateVerifyStep, 'job "gate" must have a verify-release-shape step');
  assert.ok(gatePostgresVerifyStep, 'job "gate-postgres" must have a verify-release-shape step');

  const [, gateSha] = gateVerifyStep.uses.split('@');
  const [, gatePostgresSha] = gatePostgresVerifyStep.uses.split('@');
  assert.strictEqual(gateSha, PINNED_COMMIT);
  assert.strictEqual(gatePostgresSha, PINNED_COMMIT);
});

test('gate-verify-pin-matches-release-setup-pin', () => {
  const gate = WORKFLOW.jobs.gate;
  const gatePostgres = WORKFLOW.jobs['gate-postgres'];
  const npmPublish = NPM_WORKFLOW.jobs.publish;

  const shasIn = (job) =>
    job.steps
      .filter((s) => RELEASE_SETUP_PATTERN.test(s.uses ?? '') || VERIFY_SHAPE_PATTERN.test(s.uses ?? ''))
      .map((s) => s.uses.split('@')[1]);

  const allShas = [...shasIn(gate), ...shasIn(gatePostgres), ...shasIn(npmPublish)];
  assert.ok(allShas.length >= 5, 'expected the two gate jobs and the npm publish job to name five pinned actions');
  for (const sha of allShas) {
    assert.strictEqual(sha, allShas[0], 'release-gate.yml and release-npm.yml must pin every action to the same commit');
  }
});

test('gate-verifies-the-new-rules-through-its-own-pin', () => {
  const baseText = readFileSync(RELEASE_FIXTURE_PATH, 'utf8');
  const withHouseTag = baseText.replace("      - 'v*'\n", "      - 'v*'\n      - 'house-v*'\n");
  assert.notStrictEqual(withHouseTag, baseText, 'the fixture must declare "- \'v*\'" under on.push.tags exactly once');
  const withPackageA = withHouseTag.replace('packages/example', 'packages/a');
  assert.notStrictEqual(withPackageA, withHouseTag, 'the fixture must name "packages/example" exactly once');

  const dir = mkdtempSync(path.join(tmpdir(), 'release-gate-pin-'));
  const fixturePath = path.join(dir, 'release.yml');
  writeFileSync(fixturePath, withPackageA);

  const result = spawnSync(process.execPath, [VERIFY_SHAPE_SCRIPT_PATH, fixturePath], { encoding: 'utf8' });
  assert.strictEqual(result.status, 1, result.stderr);
  const lines = result.stdout.trim().split('\n');
  assert.ok(
    lines.some((line) => line.startsWith('release-every-tag-pattern-has-a-packages-line:')),
    `expected a "release-every-tag-pattern-has-a-packages-line" violation, got ${JSON.stringify(lines)}`,
  );
});
