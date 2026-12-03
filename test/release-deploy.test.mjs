import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readWorkflow, parseStrictYaml } from '../scripts/lib/workflow.mjs';

const WORKFLOW_PATH = fileURLToPath(new URL('../.github/workflows/release-deploy.yml', import.meta.url));
const WORKFLOW_TEXT = readFileSync(WORKFLOW_PATH, 'utf8');
const WORKFLOW = readWorkflow(WORKFLOW_TEXT);
const RAW = parseStrictYaml(WORKFLOW_TEXT);

const NPM_PATH = fileURLToPath(new URL('../.github/workflows/release-npm.yml', import.meta.url));
const NPM = readWorkflow(readFileSync(NPM_PATH, 'utf8'));

function rawWorkflowCall() {
  const on = RAW.on;
  assert.ok(on && typeof on === 'object', 'on must be a mapping');
  const workflowCall = on.workflow_call;
  assert.ok(workflowCall && typeof workflowCall === 'object', 'on.workflow_call must be a mapping');
  return workflowCall;
}

function deployJob() {
  const job = WORKFLOW.jobs.deploy;
  assert.ok(job, 'job "deploy" must exist');
  return job;
}

test('deploy-is-callable-only', () => {
  assert.deepStrictEqual(WORKFLOW.triggers, ['workflow_call']);

  const inputs = rawWorkflowCall().inputs;
  assert.ok(inputs && typeof inputs === 'object', 'on.workflow_call.inputs must be a mapping');
  assert.strictEqual(inputs.runner.default, 'puzl-ubuntu-latest');

  const job = deployJob();
  assert.strictEqual(job.runsOn, '${{ inputs.runner }}');
  assert.ok(job.timeoutMinutes !== undefined, 'job "deploy" must set timeout-minutes');
  assert.ok(job.timeoutMinutes <= 15, 'job "deploy" timeout-minutes must be at most 15');
});

test('deploy-skips-dispatch-and-branches', () => {
  const job = deployJob();
  const npmPublishJob = NPM.jobs.publish;
  assert.ok(npmPublishJob, 'release-npm.yml must still have a "publish" job to compare against');
  assert.strictEqual(job.if, npmPublishJob.if);
  assert.strictEqual(job.if, "startsWith(github.ref, 'refs/tags/') && github.event_name != 'workflow_dispatch'");
});

test('deploy-holds-contents-read-and-no-id-token', () => {
  assert.deepStrictEqual(RAW.permissions, { contents: 'read' });
  const job = deployJob();
  assert.deepStrictEqual(job.permissions, { contents: 'read' });
});

test('deploy-token-sits-only-in-the-deploy-step-env', () => {
  const secrets = rawWorkflowCall().secrets;
  assert.ok(secrets && typeof secrets === 'object', 'on.workflow_call.secrets must be a mapping');
  assert.deepStrictEqual(Object.keys(secrets), ['DEPLOY_TOKEN']);
  assert.notStrictEqual(secrets.DEPLOY_TOKEN.required, true, 'DEPLOY_TOKEN must not be required');

  const occurrences = WORKFLOW_TEXT.split('secrets.DEPLOY_TOKEN').length - 1;
  assert.strictEqual(occurrences, 1, '"secrets.DEPLOY_TOKEN" must appear exactly once in the file');

  const job = deployJob();
  assert.strictEqual(job.steps.length, 1);
  const step = job.steps[0];
  assert.strictEqual(step.env.DEPLOY_TOKEN, '${{ secrets.DEPLOY_TOKEN }}');

  assert.ok(!step.run.includes('secrets.'), 'the run script must not reference secrets.*');
  if (step.if) assert.ok(!String(step.if).includes('secrets.'), 'no step "if" may reference secrets.*');
  if (step.with) assert.ok(!JSON.stringify(step.with).includes('secrets.'), 'no step "with" may reference secrets.*');
  if (job.env) assert.ok(!JSON.stringify(job.env).includes('secrets.'), 'no job env may reference secrets.*');
});

test('deploy-runs-the-command-from-env-and-checks-out-nothing', () => {
  const job = deployJob();
  assert.strictEqual(job.steps.length, 1);
  const step = job.steps[0];

  assert.strictEqual(step.run, 'bash -eo pipefail -c "$DEPLOY_COMMAND"');
  assert.strictEqual(step.env.DEPLOY_COMMAND, '${{ inputs.deploy-command }}');
  assert.ok(!step.run.includes('inputs.'), 'the run script must not reference inputs.* directly');
  assert.ok(!WORKFLOW_TEXT.includes('actions/checkout'), 'the workflow must not check out any code');

  const out = execFileSync('bash', ['-c', step.run], {
    env: { PATH: process.env.PATH, DEPLOY_COMMAND: 'printf hi' },
    encoding: 'utf8',
  });
  assert.strictEqual(out, 'hi');

  assert.throws(() =>
    execFileSync('bash', ['-c', step.run], {
      env: { PATH: process.env.PATH, DEPLOY_COMMAND: 'false' },
      stdio: 'ignore',
    }),
  );
});

test('deploy-fails-when-any-part-of-the-command-fails', () => {
  const job = deployJob();
  const step = job.steps[0];
  for (const command of ['false; true', 'false | true', 'true; false']) {
    assert.throws(
      () =>
        execFileSync('bash', ['-c', step.run], {
          env: { PATH: process.env.PATH, DEPLOY_COMMAND: command },
          stdio: 'ignore',
        }),
      `deploy step must fail on "${command}"`,
    );
  }
  const out = execFileSync('bash', ['-c', step.run], {
    env: { PATH: process.env.PATH, DEPLOY_COMMAND: 'true && printf ok' },
    encoding: 'utf8',
  });
  assert.strictEqual(out, 'ok');
});
