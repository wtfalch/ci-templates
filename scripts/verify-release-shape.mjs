// Checks a release.yml that calls this repo's release templates against one
// set of rules: triggers, top-level permissions, which template workflows a
// job may call, secrets passed to a called job, the ship job's `needs` and
// `if`, who may hold `id-token: write`, exactly one gate and one ship job,
// unknown keys, and the shape of a repo's own real jobs: where they may read
// secrets from, and what their steps may run.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseStrictYaml, readWorkflow } from './lib/workflow.mjs';

const RULES = {
  triggers: 'release-triggers-are-tags-and-dispatch-only',
  topPermissions: 'release-top-level-permissions-are-contents-read',
  jobPermissions: 'release-job-permissions-never-escalate',
  pinnedTemplates: 'release-calls-only-pinned-template-workflows',
  noSecretsInherit: 'release-never-passes-secrets-inherit',
  shipNeedsAll: 'release-ship-needs-the-gate-and-every-other-job',
  npmIdToken: 'release-npm-job-alone-holds-id-token',
  exactlyOne: 'release-has-exactly-one-gate-and-one-ship-job',
  unknownKeys: 'release-refuses-unknown-keys',
  jobShapeExclusive: 'job-refuses-uses-and-steps-together',
  realJobNoWithOrSecrets: 'real-job-refuses-with-and-secrets',
  realJobNeedsGate: 'real-job-needs-the-gate',
  realJobRunsOnLabel: 'real-job-runs-on-the-runner-label',
  realJobBounded: 'real-job-is-bounded',
  realJobContentsReadOnly: 'real-job-holds-contents-read-only',
  realJobNoSecretInEnv: 'real-job-holds-no-secret-in-job-or-top-level-env',
  secretsOnlyInTestStepEnv: 'secrets-sit-only-in-test-step-env',
  secretEnvKeyEqualsName: 'secret-env-key-equals-secret-name',
  realJobStepsAllowlist: 'real-job-steps-are-an-allowlist',
  realJobStepKnownKeys: 'real-job-steps-hold-only-known-keys',
  everyTagHasPackagesLine: 'release-every-tag-pattern-has-a-packages-line',
  shipNamesPackages: 'release-ship-names-its-packages',
};

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const TEMPLATE_WORKFLOW_NAMES = ['release-gate.yml', 'release-npm.yml', 'release-deploy.yml'];
const PINNED_USES = new RegExp(
  `^wtfalch/ci-templates/\\.github/workflows/(?:${TEMPLATE_WORKFLOW_NAMES.map(escapeRegExp).join('|')})@[0-9a-f]{40}$`,
);
const TAG_PATTERN = /^[a-z0-9-]*v\*$/;
const SHIP_IF = "startsWith(github.ref, 'refs/tags/') && github.event_name != 'workflow_dispatch'";
// True when any string inside the value holds an expression (`${{`) and,
// anywhere from that expression's start to the end of the string, names the
// secrets context in any form or letter case (GitHub reads context names
// case-insensitively). Scanning to the end of the string, not to the first
// `}}`, means a `}}` inside a string literal in the expression cannot hide a
// later `secrets` read. A string with no expression is plain text and passes,
// so `pnpm test:secrets` is not refused.
function readsSecrets(value) {
  if (typeof value === 'string') {
    const at = value.indexOf('${{');
    return at !== -1 && /\bsecrets\b/i.test(value.slice(at));
  }
  if (value !== null && typeof value === 'object') {
    return Object.values(value).some(readsSecrets);
  }
  return false;
}

const TOP_LEVEL_ALLOWED_KEYS = new Set(['name', 'on', 'permissions', 'concurrency', 'env', 'jobs']);
const JOB_ALLOWED_KEYS = new Set([
  'name',
  'permissions',
  'concurrency',
  'needs',
  'if',
  'runs-on',
  'timeout-minutes',
  'env',
  'steps',
  'uses',
  'with',
  'secrets',
]);

function violation(ruleId, detail) {
  return `${ruleId}: ${detail}`;
}

function usesTemplate(job, name) {
  return typeof job.uses === 'string' && job.uses.includes(`/${name}`);
}

function isGateJob(job) {
  return usesTemplate(job, 'release-gate.yml');
}

function isShipJob(job) {
  return usesTemplate(job, 'release-npm.yml') || usesTemplate(job, 'release-deploy.yml');
}

// A "real job" is any job without `uses`: it runs the repo's own steps on a
// runner, instead of calling one of this repo's template workflows.
function isRealJob(job) {
  return job.uses === undefined;
}

// A "test step" is a step whose `id` starts `real-`: the one place a real
// job's env may read a secret from.
function isTestStep(step) {
  return typeof step.id === 'string' && step.id.startsWith('real-');
}

const RELEASE_SETUP_USES = /^wtfalch\/ci-templates\/\.github\/actions\/release-setup@[0-9a-f]{40}$/;
const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const STEP_ALLOWED_KEYS = new Set(['id', 'name', 'uses', 'run', 'if', 'env', 'with']);
// The only run lines a real job may hold, as one positive pattern: pnpm,
// an optional `--filter <package>`, then a frozen install, or `build`,
// `check`, `test[:name]` or `run <script>` followed by plain arguments
// (letters, digits and `_ . / -` only, never starting with `-`; the same holds for the filter value and the
// script name, so no flag
// such as `--require` or `--script-shell` reaches pnpm or the script). Anything else is refused: no shell
// operators, no redirection, no `$` or `${{ }}` (expression injection), no
// pnpm command that fetches or runs code from outside the lockfile
// (`exec`, `dlx`, `add`, `install <pkg>`, `create`, `update`, `node`).
// Steps that need more (a docker compose, a bash script) widen this by an
// issue of their own.
const REAL_JOB_RUN =
  /^pnpm(?: --filter [@a-z0-9][@a-z0-9/._-]*)? (?:install --frozen-lockfile(?: --ignore-scripts)?|(?:build|check|test(?::[a-z0-9][a-z0-9:_-]*)?|run [a-z0-9][a-z0-9:_-]*)(?: [A-Za-z0-9_./][A-Za-z0-9_./-]*)*)$/;

function isAllowedRealJobRun(run) {
  return typeof run === 'string' && REAL_JOB_RUN.test(run);
}

function checkTriggers(rawOn, violations) {
  let triggerKeys;
  let pushValue;
  if (typeof rawOn === 'string') {
    triggerKeys = [rawOn];
    pushValue = undefined;
  } else if (Array.isArray(rawOn)) {
    triggerKeys = rawOn;
    pushValue = undefined;
  } else if (rawOn && typeof rawOn === 'object') {
    triggerKeys = Object.keys(rawOn);
    pushValue = rawOn.push;
  } else {
    triggerKeys = [];
    pushValue = undefined;
  }

  const allowed = new Set(['push', 'workflow_dispatch']);
  for (const key of triggerKeys) {
    if (!allowed.has(key)) {
      violations.push(violation(RULES.triggers, `trigger "${key}" is not allowed`));
    }
  }

  if (!triggerKeys.includes('push')) {
    violations.push(violation(RULES.triggers, 'no tag pattern: trigger "push" is missing'));
    return;
  }

  if (!pushValue || typeof pushValue !== 'object' || Array.isArray(pushValue)) {
    violations.push(violation(RULES.triggers, 'no tag pattern: trigger "push" has no tags'));
    return;
  }

  for (const key of Object.keys(pushValue)) {
    if (key !== 'tags') {
      violations.push(violation(RULES.triggers, `trigger "push.${key}" is not allowed`));
    }
  }

  const tags = pushValue.tags;
  const tagList = tags === undefined ? [] : Array.isArray(tags) ? tags : [tags];
  const hasValidTags =
    tagList.length > 0 && tagList.every((tag) => typeof tag === 'string' && TAG_PATTERN.test(tag));
  if (!hasValidTags) {
    violations.push(violation(RULES.triggers, 'no tag pattern: trigger "push" names no release tag pattern'));
  }
}

function checkTopLevelPermissions(permissions, violations) {
  if (permissions === undefined) {
    violations.push(violation(RULES.topPermissions, 'permissions is missing'));
    return;
  }
  if (permissions === null || typeof permissions !== 'object' || Array.isArray(permissions)) {
    violations.push(violation(RULES.topPermissions, 'permissions must be a mapping'));
    return;
  }
  if (Object.hasOwn(permissions, 'id-token')) {
    violations.push(violation(RULES.topPermissions, 'top-level permissions holds "id-token"'));
  }
  for (const [key, value] of Object.entries(permissions)) {
    if (value === 'write') {
      violations.push(violation(RULES.topPermissions, `top-level permissions."${key}" is "write"`));
    }
  }
}

function checkPinnedTemplate(jobId, job, violations) {
  if (job.uses === undefined) return;
  if (typeof job.uses !== 'string' || !PINNED_USES.test(job.uses)) {
    violations.push(
      violation(RULES.pinnedTemplates, `job "${jobId}" calls "${job.uses}", not a pinned template workflow`),
    );
  }
}

function checkSecrets(jobId, job, violations) {
  if (job.uses === undefined) return;

  if (job.secrets === 'inherit') {
    violations.push(violation(RULES.noSecretsInherit, `job "${jobId}" uses "secrets: inherit"`));
  } else if (job.secrets !== undefined) {
    if (job.secrets === null || typeof job.secrets !== 'object' || Array.isArray(job.secrets)) {
      violations.push(violation(RULES.noSecretsInherit, `job "${jobId}" secrets must be a mapping`));
    } else {
      for (const [name, value] of Object.entries(job.secrets)) {
        if (name !== 'DEPLOY_TOKEN') {
          violations.push(violation(RULES.noSecretsInherit, `job "${jobId}" passes secret "${name}"`));
          continue;
        }
        if (!usesTemplate(job, 'release-deploy.yml')) {
          violations.push(
            violation(RULES.noSecretsInherit, `job "${jobId}" passes "DEPLOY_TOKEN" to a non-deploy template`),
          );
        }
        if (value !== '${{ secrets.DEPLOY_TOKEN }}') {
          violations.push(
            violation(
              RULES.noSecretsInherit,
              `job "${jobId}" secret "DEPLOY_TOKEN" must be "\${{ secrets.DEPLOY_TOKEN }}"`,
            ),
          );
        }
      }
    }
  }

  if (job.with !== undefined && readsSecrets(job.with)) {
    violations.push(violation(RULES.noSecretsInherit, `job "${jobId}" with references the secrets context`));
  }
}

// A job either calls one of this repo's template workflows (`uses`) or runs
// its own steps (`steps`); GitHub Actions refuses both on one job, but the
// refusal is at run time, so this catches it before anything is pushed.
function checkJobShapeExclusive(jobId, job, violations) {
  if (job.uses !== undefined && job.steps !== undefined) {
    violations.push(violation(RULES.jobShapeExclusive, `job "${jobId}" holds both "uses" and "steps"`));
  }
}

// `secrets` and `with` only mean something on a job that calls a template
// workflow; a real job carrying either is either a leftover from turning a
// called job into a real one, or an attempt to smuggle a secret in through
// a job-level key `checkSecrets` does not look at.
function checkRealJobNoWithOrSecrets(jobId, job, violations) {
  if (!isRealJob(job)) return;
  if (job.secrets !== undefined) {
    violations.push(violation(RULES.realJobNoWithOrSecrets, `job "${jobId}" (no "uses") holds "secrets"`));
  }
  if (job.with !== undefined) {
    violations.push(violation(RULES.realJobNoWithOrSecrets, `job "${jobId}" (no "uses") holds "with"`));
  }
}

function checkRealJobNeeds(jobId, job, violations) {
  if (!isRealJob(job)) return;
  if (!job.needs.includes('gate')) {
    violations.push(violation(RULES.realJobNeedsGate, `job "${jobId}" needs must include "gate"`));
  }
}

function checkRealJobRunsOn(jobId, job, violations) {
  if (!isRealJob(job)) return;
  if (job.runsOn !== 'puzl-ubuntu-latest') {
    violations.push(violation(RULES.realJobRunsOnLabel, `job "${jobId}" runs-on must be "puzl-ubuntu-latest"`));
  }
}

function checkRealJobTimeout(jobId, job, violations) {
  if (!isRealJob(job)) return;
  const timeout = job.timeoutMinutes;
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > 30) {
    violations.push(violation(RULES.realJobBounded, `job "${jobId}" timeout-minutes must be a whole number from 1 to 30`));
  }
}

// A job's own `permissions:` replaces the top-level value for that job, so a
// real job that sets one has to set exactly `{contents: read}` -- a real job
// with no `permissions:` of its own still inherits the checked top-level
// value and is left alone here.
function checkRealJobContentsReadOnly(jobId, job, violations) {
  if (!isRealJob(job)) return;
  const permissions = job.permissions;
  if (permissions === undefined) return;
  const isExactlyContentsRead =
    permissions !== null &&
    typeof permissions === 'object' &&
    !Array.isArray(permissions) &&
    Object.keys(permissions).length === 1 &&
    permissions.contents === 'read';
  if (!isExactlyContentsRead) {
    violations.push(violation(RULES.realJobContentsReadOnly, `job "${jobId}" permissions must equal "{contents: read}"`));
  }
}

// A secret a real job's env names is live for every step the job runs, so it
// has to come from somewhere narrower: a test step's own env, checked by
// `checkStepSecretsPlacement` and `checkSecretEnvKeyEqualsName` below.
function checkRealJobNoSecretInEnv(jobs, topLevelEnv, violations) {
  if (readsSecrets(topLevelEnv)) {
    violations.push(violation(RULES.realJobNoSecretInEnv, 'top-level env references secrets'));
  }
  for (const [jobId, job] of Object.entries(jobs)) {
    if (isRealJob(job) && readsSecrets(job.env)) {
      violations.push(violation(RULES.realJobNoSecretInEnv, `job "${jobId}" env references secrets`));
    }
    if (!isRealJob(job) && job.env !== undefined) {
      violations.push(violation(RULES.realJobNoSecretInEnv, `job "${jobId}" calls a workflow and may hold no env`));
    }
  }
}

// `run`, `with` and `if` never read a secret, on any step. `env` may, but
// only on a test step that has no `uses` of its own -- a called action's
// step, or a step whose `id` does not start `real-`, never gets one either.
function checkStepSecretsPlacement(jobId, step, index, violations) {
  if (readsSecrets(step.run) || readsSecrets(step.with) || readsSecrets(step.if)) {
    violations.push(
      violation(RULES.secretsOnlyInTestStepEnv, `job "${jobId}" step ${index} references secrets outside a test step's env`),
    );
  }
  const envMayHoldSecrets = step.uses === undefined && isTestStep(step);
  if (!envMayHoldSecrets && readsSecrets(step.env)) {
    violations.push(
      violation(RULES.secretsOnlyInTestStepEnv, `job "${jobId}" step ${index} env references secrets outside a test step`),
    );
  }
}

// A test step's env exists to carry secrets, and only secrets: each value
// must be the one secret its own key names, with nothing added around it.
function checkSecretEnvKeyEqualsName(jobId, step, violations) {
  if (step.uses !== undefined || !isTestStep(step)) return;
  const env = step.env;
  if (env === undefined) return;
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    violations.push(violation(RULES.secretEnvKeyEqualsName, `job "${jobId}" step "${step.id}" env must be a mapping`));
    return;
  }
  for (const [key, value] of Object.entries(env)) {
    const expected = `\${{ secrets.${key} }}`;
    if (!SECRET_NAME_PATTERN.test(key) || key.startsWith('GITHUB_') || value !== expected) {
      violations.push(
        violation(RULES.secretEnvKeyEqualsName, `job "${jobId}" step "${step.id}" env "${key}" must be "${expected}"`),
      );
    }
  }
}

// A real job's steps are, in order, one pinned call to this repo's own
// `release-setup` action, then nothing but `run` steps, each a single pnpm
// script with no way to chain into a second command.
function checkRealJobSteps(jobId, job, violations) {
  if (!isRealJob(job)) return;
  const steps = job.steps ?? [];
  const setupStep = steps[0];
  if (!setupStep || typeof setupStep.uses !== 'string' || !RELEASE_SETUP_USES.test(setupStep.uses)) {
    violations.push(
      violation(RULES.realJobStepsAllowlist, `job "${jobId}" must start with a pinned "release-setup" step`),
    );
  }
  for (let index = 1; index < steps.length; index += 1) {
    const step = steps[index];
    if (step.uses !== undefined) {
      violations.push(
        violation(RULES.realJobStepsAllowlist, `job "${jobId}" step ${index} uses "${step.uses}", only run steps may follow setup`),
      );
    } else if (!isAllowedRealJobRun(step.run)) {
      violations.push(
        violation(RULES.realJobStepsAllowlist, `job "${jobId}" step ${index} run "${step.run}" is not an allowed command`),
      );
    }
  }
}

// A step may only hold the keys GitHub actually gives it a reason to carry
// here, and its `name` -- shown in the UI and in logs -- may not reference a
// secret either.
function checkStepKnownKeys(jobId, step, index, violations) {
  for (const key of step.keys ?? []) {
    if (!STEP_ALLOWED_KEYS.has(key)) {
      violations.push(violation(RULES.realJobStepKnownKeys, `job "${jobId}" step ${index} key "${key}" is not allowed`));
    }
  }
  if (readsSecrets(step.name)) {
    violations.push(violation(RULES.realJobStepKnownKeys, `job "${jobId}" step ${index} name references secrets`));
  }
}

function checkShipJob(jobs, violations) {
  const jobIds = Object.keys(jobs);
  for (const jobId of jobIds) {
    const job = jobs[jobId];
    if (!isShipJob(job)) continue;

    const expectedNeeds = jobIds.filter((id) => id !== jobId);
    const expectedSet = new Set(expectedNeeds);
    const actualNeeds = job.needs ?? [];
    const actualSet = new Set(actualNeeds);
    const missing = expectedNeeds.filter((id) => !actualSet.has(id));
    const extra = actualNeeds.filter((id) => !expectedSet.has(id));
    if (missing.length > 0 || extra.length > 0) {
      violations.push(
        violation(
          RULES.shipNeedsAll,
          `job "${jobId}" needs must equal every other job: missing ${JSON.stringify(missing)}, extra ${JSON.stringify(extra)}`,
        ),
      );
    }

    if (job.if !== SHIP_IF) {
      violations.push(violation(RULES.shipNeedsAll, `job "${jobId}" if must be "${SHIP_IF}"`));
    }
  }
}

// The first field of each non-blank line of a release-npm.yml job's
// `with.packages`: the tag prefixes it declares, in file order. A value
// that is not a string, or a line that does not hold exactly two fields,
// contributes no prefix here -- shape errors in `packages` are the called
// workflow's own job to refuse at run time; this check only relates the
// prefixes to the tag patterns above them.
function packagesPrefixes(value) {
  if (typeof value !== 'string') return [];
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.split(/\s+/))
    .filter((fields) => fields.length === 2)
    .map((fields) => fields[0]);
}

function tagPatternsOf(rawOn) {
  if (!rawOn || typeof rawOn !== 'object' || Array.isArray(rawOn)) return [];
  const pushValue = rawOn.push;
  if (!pushValue || typeof pushValue !== 'object' || Array.isArray(pushValue)) return [];
  const tags = pushValue.tags;
  if (tags === undefined) return [];
  return Array.isArray(tags) ? tags : [tags];
}

// Every tag pattern a release.yml declares has to reach a package: the
// release-npm.yml job's `with.packages` must hold a line whose prefix is
// exactly what the pattern is before its trailing `*`. A release-deploy
// ship job deploys, not publishes, so it is never asked for `packages`.
function checkPackagesCoverage(jobs, rawOn, violations) {
  const tagList = tagPatternsOf(rawOn).filter((tag) => typeof tag === 'string' && TAG_PATTERN.test(tag));

  for (const [jobId, job] of Object.entries(jobs)) {
    if (!usesTemplate(job, 'release-npm.yml')) continue;

    const withValue = job.with;
    const packagesValue = withValue && typeof withValue === 'object' ? withValue.packages : undefined;
    const prefixes = packagesPrefixes(packagesValue);

    if (prefixes.length === 0) {
      violations.push(violation(RULES.shipNamesPackages, `job "${jobId}" calling release-npm.yml must set "with.packages"`));
      continue;
    }

    for (const tag of tagList) {
      const covered = prefixes.some((prefix) => tag.startsWith(prefix) && tag.slice(prefix.length) === '*');
      if (!covered) {
        violations.push(
          violation(RULES.everyTagHasPackagesLine, `tag pattern "${tag}" has no line in job "${jobId}"'s "with.packages" covering it`),
        );
      }
    }
  }
}

// A job's own `permissions:` block replaces the workflow's top-level value
// for that job (GitHub Actions does not merge the two), so a job that sets
// one has to be checked on its own against the same "no write, no id-token
// outside the npm job" rule the top level is checked against. A job with no
// `permissions:` of its own is left out here: it inherits the already-checked
// top-level value.
function checkJobPermissions(jobs, violations) {
  for (const [jobId, job] of Object.entries(jobs)) {
    const permissions = job.permissions;
    if (permissions === undefined) continue;

    if (permissions === null || typeof permissions !== 'object' || Array.isArray(permissions)) {
      violations.push(violation(RULES.jobPermissions, `job "${jobId}" permissions must be a mapping`));
      continue;
    }

    const isNpmJob = usesTemplate(job, 'release-npm.yml');
    const hasIdToken = Object.hasOwn(permissions, 'id-token');

    if (hasIdToken && !isNpmJob) {
      violations.push(
        violation(RULES.npmIdToken, `job "${jobId}" holds "id-token" permission but does not call release-npm.yml`),
      );
    } else if (hasIdToken && isNpmJob && (permissions['id-token'] !== 'write' || permissions.contents !== 'read')) {
      violations.push(
        violation(
          RULES.npmIdToken,
          `job "${jobId}" calling release-npm.yml must hold "id-token: write" and "contents: read"`,
        ),
      );
    }

    for (const [key, value] of Object.entries(permissions)) {
      if (key === 'id-token') continue;
      if (value === 'write') {
        violations.push(violation(RULES.jobPermissions, `job "${jobId}" permissions."${key}" is "write"`));
      }
    }
  }
}

function checkExactlyOneGateAndShip(jobs, violations) {
  const jobIds = Object.keys(jobs);
  const gateIds = jobIds.filter((id) => isGateJob(jobs[id]));
  const shipIds = jobIds.filter((id) => isShipJob(jobs[id]));

  if (gateIds.length === 0) {
    violations.push(violation(RULES.exactlyOne, 'no job named "gate" calls release-gate.yml'));
  } else if (gateIds.length > 1) {
    violations.push(violation(RULES.exactlyOne, `more than one job calls release-gate.yml: ${gateIds.join(', ')}`));
  } else if (gateIds[0] !== 'gate') {
    violations.push(
      violation(RULES.exactlyOne, `the job calling release-gate.yml must be named "gate", found "${gateIds[0]}"`),
    );
  }

  if (shipIds.length === 0) {
    violations.push(violation(RULES.exactlyOne, 'no job calls release-npm.yml or release-deploy.yml'));
  } else if (shipIds.length > 1) {
    violations.push(violation(RULES.exactlyOne, `more than one ship job: ${shipIds.join(', ')}`));
  }
}

function checkUnknownKeys(rawTopLevelKeys, jobs, violations) {
  for (const key of rawTopLevelKeys) {
    if (!TOP_LEVEL_ALLOWED_KEYS.has(key)) {
      violations.push(violation(RULES.unknownKeys, `top-level key "${key}" is not allowed`));
    }
  }
  for (const [jobId, job] of Object.entries(jobs)) {
    for (const key of job.keys ?? []) {
      if (!JOB_ALLOWED_KEYS.has(key)) {
        violations.push(violation(RULES.unknownKeys, `job "${jobId}" key "${key}" is not allowed`));
      }
    }
  }
}

// Returns the list of rules a release.yml breaks; empty when it keeps all of
// them. A text the reader refuses returns one violation carrying the
// reader's own message.
export function verifyReleaseShape(text) {
  let workflow;
  let raw;
  try {
    workflow = readWorkflow(text);
    raw = parseStrictYaml(text);
  } catch (err) {
    return [err.message];
  }

  const violations = [];

  checkTriggers(raw.on, violations);
  checkTopLevelPermissions(workflow.permissions, violations);

  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    checkPinnedTemplate(jobId, job, violations);
    checkSecrets(jobId, job, violations);
    checkJobShapeExclusive(jobId, job, violations);
    checkRealJobNoWithOrSecrets(jobId, job, violations);
    checkRealJobNeeds(jobId, job, violations);
    checkRealJobRunsOn(jobId, job, violations);
    checkRealJobTimeout(jobId, job, violations);
    checkRealJobContentsReadOnly(jobId, job, violations);
    checkRealJobSteps(jobId, job, violations);

    (job.steps ?? []).forEach((step, index) => {
      checkStepSecretsPlacement(jobId, step, index, violations);
      checkSecretEnvKeyEqualsName(jobId, step, violations);
      checkStepKnownKeys(jobId, step, index, violations);
    });
  }

  checkRealJobNoSecretInEnv(workflow.jobs, workflow.env, violations);
  checkShipJob(workflow.jobs, violations);
  checkJobPermissions(workflow.jobs, violations);
  checkExactlyOneGateAndShip(workflow.jobs, violations);
  checkPackagesCoverage(workflow.jobs, raw.on, violations);
  checkUnknownKeys(Object.keys(raw), workflow.jobs, violations);

  return violations;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  const path = process.argv[2];
  if (!path) {
    console.error('usage: verify-release-shape.mjs <path>');
    process.exit(1);
  }
  const text = readFileSync(path, 'utf8');
  const violations = verifyReleaseShape(text);
  for (const line of violations) {
    console.log(line);
  }
  process.exit(violations.length === 0 ? 0 : 1);
}
