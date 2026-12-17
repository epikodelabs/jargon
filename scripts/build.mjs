import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rollup } from 'rollup';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist', 'jargon');

const DECLARATION_ORDER = ['errors.d.ts', 'reader.d.ts', 'writer.d.ts', 'codec.d.ts', 'index.d.ts'];

function cleanDeclaration(text) {
  return text
    .replace(/^\/\/# sourceMappingURL=.*$/gm, '')
    .replace(/^import .* from '\.\/.*';?\s*$/gm, '')
    .replace(/^export \{.*\} from '\.\/.*';?\s*$/gm, '')
    .replace(/^export \{ BinaryCodecError, type DecodeLimits, defaultDecodeLimits \};\s*$/gm, '')
    .replace(/^export /gm, '')
    .trim();
}

await fs.rm(path.join(root, 'dist'), { recursive: true, force: true });

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jargon-build-'));
try {
  const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const result = spawnSync(
    process.execPath,
    [tsc, '-p', path.join(root, 'tsconfig.json'), '--outDir', tempDir],
    { cwd: root, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);

  await fs.mkdir(distDir, { recursive: true });

  const bundle = await rollup({ input: path.join(tempDir, 'index.js') });
  try {
    await bundle.write({
      file: path.join(distDir, 'index.js'),
      format: 'es',
      sourcemap: false,
    });
  } finally {
    await bundle.close();
  }

  const declarationParts = [];
  for (const file of DECLARATION_ORDER) {
    const text = await fs.readFile(path.join(tempDir, file), 'utf8');
    declarationParts.push(cleanDeclaration(text));
  }
  const declarations = [
    ...declarationParts,
    '',
    'export { BinaryCodecError, defaultDecodeLimits, encodeTo, encode, decode, encodeManyTo, encodeMany, decodeMany, Writer, Reader, encodeSimple, decodeSimple, encodeSimpleMany, decodeSimpleMany };',
    'export type { DecodeLimits, CollectionMode, EncodeOptions, EncodeManyOptions };',
    '',
  ].join('\n');
  await fs.writeFile(path.join(distDir, 'index.d.ts'), declarations);
} finally {
  await fs.rm(tempDir, { recursive: true, force: true });
}
