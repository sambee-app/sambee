import { appendFileSync, statSync } from 'node:fs';

const [file] = process.argv.slice(2);
const log = process.env.TAURI_NSIS_SIGN_LOG;

if (process.argv.length !== 3 || !file || !log || !statSync(file).isFile()) {
  throw new Error('Expected one existing file and TAURI_NSIS_SIGN_LOG.');
}

appendFileSync(log, `${file}\n`);
