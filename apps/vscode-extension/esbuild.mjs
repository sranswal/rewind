import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');

const receiverOutDir = path.resolve('graftcode-receiver');
const receiverDistDir = path.join(receiverOutDir, 'dist');
const sourceGraftcodeDir = path.resolve('..', '..', 'packages', 'graftcode');

async function stageGraftcodeReceiverAssets() {
  await fs.mkdir(receiverDistDir, { recursive: true });
  const dtsPath = path.join(sourceGraftcodeDir, 'dist', 'index.d.ts');
  const dtsRaw = await fs.readFile(dtsPath, 'utf8');
  const cleanedDts = dtsRaw.replace(/\r?\n\/\/# sourceMappingURL=.*$/m, '') + '\n';
  await fs.writeFile(path.join(receiverDistDir, 'index.d.ts'), cleanedDts, 'utf8');

  const receiverPkg = {
    name: 'rewind-graftcode',
    version: '0.1.0',
    private: true,
    type: 'module',
    main: './dist/index.js',
    types: './dist/index.d.ts',
    exports: {
      '.': {
        types: './dist/index.d.ts',
        import: './dist/index.js',
      },
    },
  };
  await fs.writeFile(
    path.join(receiverOutDir, 'package.json'),
    JSON.stringify(receiverPkg, null, 2) + '\n',
    'utf8',
  );
}

const extensionCtx = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  external: ['vscode', 'node:sqlite'],
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  sourcemap: true,
  minify: false,
  logLevel: 'info',
});

const receiverCtx = await esbuild.context({
  entryPoints: ['../../packages/graftcode/src/index.ts'],
  bundle: true,
  outfile: 'graftcode-receiver/dist/index.js',
  external: ['node:sqlite'],
  format: 'esm',
  platform: 'node',
  target: 'node20',
  sourcemap: false,
  minify: false,
  logLevel: 'info',
});

if (watch) {
  await stageGraftcodeReceiverAssets();
  await Promise.all([extensionCtx.watch(), receiverCtx.watch()]);
} else {
  await Promise.all([extensionCtx.rebuild(), receiverCtx.rebuild()]);
  await stageGraftcodeReceiverAssets();
  await Promise.all([extensionCtx.dispose(), receiverCtx.dispose()]);
}
