import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

// node-gyp 12.4.0 expects tar.extract(options) to return a writable stream.
// tar 8 accepts the pipeline's async iterable as input and awaits extraction.
// Keep node-gyp's checksum transform, header filter, warning handling and
// file-based extraction unchanged. Review the patch when either package changes.
const require = createRequire(import.meta.url);
const OMIT_DEV = (process.env.npm_config_omit ?? '').split(/\s+/).includes('dev')
  || process.env.NODE_ENV === 'production';
let rebuild;
try {
  rebuild = require.resolve('@electron/rebuild');
} catch (error) {
  if (!OMIT_DEV || error.code !== 'MODULE_NOT_FOUND') throw error;
}

if (rebuild) {
  const fromRebuild = createRequire(rebuild);
  const fromGyp = createRequire(fromRebuild.resolve('node-gyp/package.json'));
  if (fromGyp('./package.json').version !== '12.4.0' || fromGyp('tar/package.json').version !== '8.1.2') {
    throw new Error('Review the node-gyp / tar compatibility patch for the installed versions.');
  }
  const file = fromGyp.resolve('./lib/install.js');
  const original = await readFile(file, 'utf8');
  const source = original.replaceAll('\r\n', '\n');
  const sha256 = (text) => createHash('sha256').update(text).digest('hex');
  const upstreamHash = 'f0a0017fec48692a8eb8922b6eaff8d12f4a4eb1af4e42f23efa3e8797dff2c3';
  const patchedHash = '383d344874a3266f0f0af438f2b0c81436c13091138140c973a9bea5614bc675';
  if (sha256(source) !== patchedHash) {
    if (sha256(source) !== upstreamHash) throw new Error('Unexpected node-gyp header installer source.');
    const output = source.replace('\n              tar.extract({\n                strip: 1,',
      '\n              (input) => tar.extract({\n                input,\n                strip: 1,');
    if (sha256(output) !== patchedHash) throw new Error('Unexpected patched node-gyp header installer source.');
    await writeFile(file, original.includes('\r\n') ? output.replaceAll('\n', '\r\n') : output);
  }
}
