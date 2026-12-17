import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist', 'jargon');

const source = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));

const INDEX_FILES = ['index.js', 'index.d.ts', 'index.js.map', 'index.d.ts.map'];
const compiled = (await fs.readdir(outDir))
  .filter((name) => /\.(?:js|d\.ts|map)$/.test(name))
  .sort((a, b) => {
    const ai = INDEX_FILES.indexOf(a);
    const bi = INDEX_FILES.indexOf(b);
    if (ai !== -1 || bi !== -1) {
      if (ai === -1) return 1;
      if (bi === -1) return -1;
      return ai - bi;
    }
    return a.localeCompare(b);
  });

const manifest = {
  name: source.name,
  version: source.version,
  description: source.description,
  license: source.license,
  keywords: source.keywords,
  main: './index.js',
  module: './index.js',
  typings: './index.d.ts',
  types: './index.d.ts',
  files: [...compiled, 'README.md', 'LICENSE'],
  type: 'module',
  sideEffects: source.sideEffects ?? false,
  exports: {
    './package.json': './package.json',
    '.': {
      types: './index.d.ts',
      default: './index.js',
    },
  },
  homepage: source.homepage,
  repository: source.repository,
  author: source.author,
};

await fs.writeFile(
  path.join(outDir, 'package.json'),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
await fs.copyFile(path.join(root, 'README.md'), path.join(outDir, 'README.md'));
await fs.copyFile(path.join(root, 'LICENSE'), path.join(outDir, 'LICENSE'));

console.log('Finalized dist/jargon.');
