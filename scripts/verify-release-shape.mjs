// Checks a release.yml that calls this repo's release templates against one
// set of rules: triggers, top-level permissions, which template workflows a
// job may call, secrets passed to a called job, the ship job's `needs` and
// `if`, who may hold `id-token: write`, exactly one gate and one ship job,
// and unknown keys. The rules about a repo's own real jobs and their steps
// come in a later issue; this one stops at the shape above.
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
// Finds the end of the `${{ ... }}` expression that starts at `exprStart`
// (the index right after the opening `${{`), tracking GitHub Actions' own
// string-literal quoting (single-quoted, '' escapes a literal quote) so a
// literal "}}" inside a string -- `format('{0}}}', ...)` is one way to write
// one -- is not mistaken for the expression's real end. Returns the index of
// the closing "}}", or text.length when the expression is never closed.
function expressionEnd(text, exprStart) {
  let i = exprStart;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i += 2;
          continue;
        }
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      inString = true;
      i += 1;
      continue;
    }
    if (ch === '}' && text[i + 1] === '}') return i;
    i += 1;
  }
  return text.length;
}

// True when some `${{ ... }}` expression in the string names the secrets
// context, in any form or letter case (GitHub reads context names
// case-insensitively). A string with no expression is plain text and is
// never flagged ("pnpm test:secrets" is not refused); text outside an
// expression's own span -- including whatever follows its real closing
// "}}" -- is not scanned either, so an unrelated expression next to prose
// that happens to mention "secrets" is not a false positive.
function stringReadsSecrets(text) {
  let index = 0;
  while (true) {
    const start = text.indexOf('${{', index);
    if (start === -1) return false;
    const end = expressionEnd(text, start + 3);
    if (/\bsecrets\b/i.test(text.slice(start + 3, end))) return true;
    index = end + 2;
  }
}

// True when any string inside the value (recursing into objects and arrays)
// reads the secrets context. Recursing per value, instead of scanning one
// flattened `JSON.stringify` of the whole `with:` block, keeps an expression
// in one field from being paired with the word "secrets" sitting in an
// unrelated sibling field.
function readsSecrets(value) {
  if (typeof value === 'string') return stringReadsSecrets(value);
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
  }

  checkShipJob(workflow.jobs, violations);
  checkJobPermissions(workflow.jobs, violations);
  checkExactlyOneGateAndShip(workflow.jobs, violations);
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
