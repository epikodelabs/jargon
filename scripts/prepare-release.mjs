#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist', 'jargon');
const releaseDir = path.join(root, 'dist', 'release');
const packPath = path.join(releaseDir, 'pack.json');
const packageName = '@epikodelabs/jargon';
const errors = [];

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

function fail(message) {
  errors.push(message);
}

let packOutput;
try {
  packOutput = await readJson(packPath);
} catch (error) {
  console.error(
    `error: cannot read ${path.relative(root, packPath)} (${error.message}). Run "npm pack ./dist/jargon --pack-destination dist/release --json > dist/release/pack.json" first.`,
  );
  process.exit(1);
}

const entry = Array.isArray(packOutput) ? packOutput[0] : Object.values(packOutput)[0];
if (!entry || typeof entry !== 'object') {
  console.error(`error: ${path.relative(root, packPath)} does not contain an npm pack result.`);
  process.exit(1);
}

const distManifest = await readJson(path.join(distDir, 'package.json'));
const expectedVersion = process.env.RELEASE_VERSION || distManifest.version;

if (distManifest.name !== packageName) {
  fail(`dist/jargon/package.json is named "${distManifest.name}", expected "${packageName}".`);
}
if (distManifest.private === true) {
  fail('dist/jargon/package.json is private; a private package cannot be published to npm.');
}
if (distManifest.version !== expectedVersion) {
  fail(
    `dist/jargon/package.json has version "${distManifest.version}", expected "${expectedVersion}". Rebuild after updating the version.`,
  );
}
if (entry.name !== distManifest.name) {
  fail(`npm pack produced "${entry.name}", expected "${distManifest.name}".`);
}
if (entry.version !== expectedVersion) {
  fail(`npm pack produced version "${entry.version}", expected "${expectedVersion}".`);
}

const expectedFilename = `${distManifest.name.replace(/^@/, '').replace(/\//g, '-')}-${expectedVersion}.tgz`;
if (entry.filename !== expectedFilename) {
  fail(`npm pack produced "${entry.filename}", expected "${expectedFilename}".`);
}

const tarballPath = path.join(releaseDir, entry.filename);
let tarball;
try {
  tarball = await readFile(tarballPath);
} catch (error) {
  console.error(`error: cannot read the packed tarball (${error.message}).`);
  process.exit(1);
}

const files = new Set(
  (Array.isArray(entry.files) ? entry.files : [])
    .map((file) => file?.path)
    .filter((file) => typeof file === 'string'),
);

if (files.size === 0) fail('npm pack reported no files; refusing to release an empty package.');

for (const file of ['package.json', 'README.md', 'LICENSE', 'index.js', 'index.d.ts']) {
  if (!files.has(file)) fail(`missing required file in the tarball: ${file}`);
}

if (errors.length > 0) {
  for (const message of errors) console.error(`error: ${message}`);
  process.exit(1);
}

const digest = createHash('sha256').update(tarball).digest('hex');
await writeFile(path.join(releaseDir, 'SHA256SUMS'), `${digest}  ${entry.filename}\n`);

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `tarball=dist/release/${entry.filename}\n`);
}

console.log(`Prepared ${packageName}@${expectedVersion}: dist/release/${entry.filename} (${tarball.byteLength} bytes).`);
