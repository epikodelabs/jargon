#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageName = '@epikodelabs/jargon';
const semverPattern =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const errors = [];
const checkDist = process.argv.includes('--dist');

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

function fail(message) {
  errors.push(message);
}

const [rootManifest, lockfile] = await Promise.all([
  readJson(path.join(root, 'package.json')),
  readJson(path.join(root, 'package-lock.json')),
]);

const version = rootManifest.version;

if (rootManifest.name !== packageName) {
  fail(`package.json must be named "${packageName}", found "${rootManifest.name}".`);
}

if (!semverPattern.test(version)) {
  fail(`package.json has an invalid version "${version}". Use an exact semver release version.`);
}

if (rootManifest.private !== true) {
  fail('The root package.json must set "private": true so releases publish only dist/jargon.');
}

for (const lockVersion of [lockfile.version, lockfile.packages?.['']?.version].filter(Boolean)) {
  if (lockVersion !== version) {
    fail(
      `package-lock.json records version ${lockVersion}, but the release version is ${version}. Run npm install and commit the lockfile.`,
    );
  }
}

const expectedRepository = `https://github.com/${process.env.GITHUB_REPOSITORY ?? 'epikodelabs/jargon'}`;
const declaredRepository = rootManifest.repository?.url
  ?.replace(/\.git$/, '')
  .replace(/\/+$/, '');

if (rootManifest.repository?.type !== 'git') {
  fail('package.json must declare repository.type as "git" for npm provenance.');
}

if (declaredRepository !== expectedRepository) {
  fail(
    `The declared repository (${declaredRepository ?? 'missing'}) must match ${expectedRepository} for npm provenance.`,
  );
}

if (checkDist) {
  let distManifest;
  try {
    distManifest = await readJson(path.join(root, 'dist', 'jargon', 'package.json'));
  } catch (error) {
    fail(`Cannot read dist/jargon/package.json (${error.message}). Run npm run build first.`);
  }

  if (distManifest !== undefined) {
    if (distManifest.name !== packageName) {
      fail(`dist/jargon/package.json is named "${distManifest.name}", expected "${packageName}".`);
    }
    if (distManifest.version !== version) {
      fail(`dist/jargon/package.json has version "${distManifest.version}", expected "${version}".`);
    }
    if (distManifest.private === true) {
      fail('dist/jargon/package.json must not be private.');
    }
    for (const file of ['index.js', 'index.d.ts', 'README.md', 'LICENSE']) {
      if (!Array.isArray(distManifest.files) || !distManifest.files.includes(file)) {
        fail(`dist/jargon/package.json files must include "${file}".`);
      }
    }
  }
}

const refType = process.env.GITHUB_REF_TYPE;
const refName = process.env.GITHUB_REF_NAME;

if (refType === 'tag') {
  const tagVersion = refName?.replace(/^v/, '');

  if (!tagVersion || !semverPattern.test(tagVersion)) {
    fail(
      `The release tag "${refName ?? ''}" is not an exact semver version. Tag the release as "<version>" or "v<version>".`,
    );
  } else if (tagVersion !== version) {
    fail(`The release tag "${refName}" does not match the package version "${version}".`);
  }
}

if (errors.length > 0) {
  for (const message of errors) console.error(`error: ${message}`);
  process.exit(1);
}

const npmTag = version.includes('-') ? 'next' : 'latest';

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\nnpm_tag=${npmTag}\n`);
}

console.log(`Verified release metadata for ${packageName}@${version} (npm dist-tag: ${npmTag}).`);
if (refType === 'tag') console.log(`Tag ${refName} matches the package version.`);
