import test from 'node:test';
import assert from 'node:assert/strict';
import { readWorkflow } from '../scripts/lib/workflow.mjs';

const SYNTHETIC_WORKFLOW = `on:
  push:
    tags: ['v*']
  workflow_dispatch: null
permissions:
  contents: read
env:
  FOO: bar
concurrency:
  group: ci-\${{ github.ref }}
jobs:
  call-reusable:
    uses: ./.github/workflows/reusable.yml
    with:
      input1: value1
    secrets: inherit
  build:
    needs: call-reusable
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
    if: github.event_name == 'push'
    env:
      NODE_ENV: test
    concurrency:
      group: build-\${{ github.ref }}
    steps:
      - id: checkout
        uses: actions/checkout@v4
        with:
          token: \${{ secrets.GITHUB_TOKEN }}
      - run: echo hi
        if: success()
        env:
          FOO: bar
`;

function assertThrowsWorkflowError(text) {
  assert.throws(
    () => readWorkflow(text),
    (err) => err instanceof Error && err.message.startsWith('workflow:'),
  );
}

test('reader-returns-triggers-jobs-steps-and-env', () => {
  const result = readWorkflow(SYNTHETIC_WORKFLOW);

  assert.deepStrictEqual(result.triggers, ['push', 'workflow_dispatch']);
  assert.deepStrictEqual(result.pushTags, ['v*']);
  assert.deepStrictEqual(result.permissions, { contents: 'read' });
  assert.deepStrictEqual(result.env, { FOO: 'bar' });
  assert.deepStrictEqual(result.concurrency, { group: 'ci-${{ github.ref }}' });

  const calledJob = result.jobs['call-reusable'];
  assert.strictEqual(calledJob.uses, './.github/workflows/reusable.yml');
  assert.deepStrictEqual(calledJob.with, { input1: 'value1' });
  assert.strictEqual(calledJob.secrets, 'inherit');
  assert.deepStrictEqual(calledJob.needs, []);
  assert.strictEqual(calledJob.steps, undefined);
  assert.deepStrictEqual(calledJob.keys, ['uses', 'with', 'secrets']);

  const buildJob = result.jobs.build;
  assert.deepStrictEqual(buildJob.needs, ['call-reusable']);
  assert.strictEqual(buildJob.runsOn, 'ubuntu-latest');
  assert.strictEqual(buildJob.timeoutMinutes, 15);
  assert.deepStrictEqual(buildJob.permissions, { contents: 'read' });
  assert.strictEqual(buildJob.if, "github.event_name == 'push'");
  assert.deepStrictEqual(buildJob.env, { NODE_ENV: 'test' });
  assert.deepStrictEqual(buildJob.concurrency, { group: 'build-${{ github.ref }}' });
  assert.strictEqual(buildJob.uses, undefined);
  assert.deepStrictEqual(buildJob.keys, [
    'needs',
    'runs-on',
    'timeout-minutes',
    'permissions',
    'if',
    'env',
    'concurrency',
    'steps',
  ]);

  assert.strictEqual(buildJob.steps.length, 2);
  const [checkoutStep, runStep] = buildJob.steps;
  assert.strictEqual(checkoutStep.id, 'checkout');
  assert.strictEqual(checkoutStep.uses, 'actions/checkout@v4');
  assert.deepStrictEqual(checkoutStep.with, { token: '${{ secrets.GITHUB_TOKEN }}' });
  assert.strictEqual(checkoutStep.run, undefined);
  assert.deepStrictEqual(checkoutStep.keys, ['id', 'uses', 'with']);

  assert.strictEqual(runStep.run, 'echo hi');
  assert.strictEqual(runStep.if, 'success()');
  assert.deepStrictEqual(runStep.env, { FOO: 'bar' });
  assert.strictEqual(runStep.uses, undefined);
  assert.deepStrictEqual(runStep.keys, ['run', 'if', 'env']);
});

test('reader-refuses-anchors-aliases-merge-keys-and-tags', () => {
  const texts = [
    'jobs:\n  a: &anchor\n    runs-on: ubuntu-latest\n  b: *anchor\n',
    'jobs:\n  a:\n    runs-on: &rhs ubuntu-latest\n  b:\n    runs-on: *rhs\n',
    'jobs:\n  a: &base\n    runs-on: ubuntu-latest\n  b:\n    <<: *base\n',
    "jobs:\n  a:\n    runs-on: !!str ubuntu-latest\n",
  ];

  for (const text of texts) {
    assertThrowsWorkflowError(text);
  }
});

test('reader-refuses-duplicate-keys-a-second-document-and-non-ascii', () => {
  const texts = [
    'jobs:\n  a:\n    runs-on: ubuntu-latest\n    runs-on: ubuntu-22.04\n',
    'jobs:\n  a:\n    runs-on: ubuntu-latest\n---\njobs:\n  b:\n    runs-on: ubuntu-latest\n',
    'jobs:\n  a:\n    runs-on: café\n',
    'jobs:\n\ta:\n    runs-on: ubuntu-latest\n',
    'jobs:\r\n  a:\r\n    runs-on: ubuntu-latest\r\n',
  ];

  for (const text of texts) {
    assertThrowsWorkflowError(text);
  }
});

test('reader-refuses-a-non-list-steps-value', () => {
  assertThrowsWorkflowError('jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: {}\n');
  assertThrowsWorkflowError('jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: oops\n');
});

test('reader-refuses-a-blank-step', () => {
  assertThrowsWorkflowError('jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      -\n');
});

test('reader-refuses-a-non-mapping-jobs-value', () => {
  assertThrowsWorkflowError('jobs:\n  - a\n  - b\n');
  assertThrowsWorkflowError('jobs: hello\n');
});

test('reader-keeps-timeout-expressions-as-text', () => {
  const withNumber = readWorkflow('jobs:\n  a:\n    runs-on: ubuntu-latest\n    timeout-minutes: 30\n');
  assert.strictEqual(withNumber.jobs.a.timeoutMinutes, 30);

  const withExpression = readWorkflow(
    "jobs:\n  a:\n    runs-on: ubuntu-latest\n    timeout-minutes: \${{ fromJSON(inputs.timeout) }}\n",
  );
  assert.strictEqual(withExpression.jobs.a.timeoutMinutes, '${{ fromJSON(inputs.timeout) }}');
});
