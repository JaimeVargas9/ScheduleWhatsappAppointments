// Encrypts / decrypts backup archives with AES-256-GCM. No external software needed.
//   node scripts/backup-crypt.mjs encrypt <entrada> <salida> --key-file <archivo>
//   node scripts/backup-crypt.mjs decrypt <entrada> <salida> --key-file <archivo>
// The passphrase comes from --key-file or the AGENDO_BACKUP_PASSPHRASE environment variable,
// never from the command line. Key: scrypt(passphrase, random 16-byte salt, N=2^15, r=8, p=1).
// File layout: "AGBK1" | salt (16) | iv (12) | ciphertext | GCM tag (16).
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync, rmSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';

const MAGIC = Buffer.from('AGBK1');
const HEADER = MAGIC.length + 16 + 12;
const TAG = 16;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { 'key-file': { type: 'string' } },
});
const [mode, input, output] = positionals;
const passphrase = (
  values['key-file'] ? readFileSync(values['key-file'], 'utf8') : (process.env.AGENDO_BACKUP_PASSPHRASE ?? '')
).trim();

if (!['encrypt', 'decrypt'].includes(mode) || !input || !output) {
  console.error('Uso: node scripts/backup-crypt.mjs encrypt|decrypt <entrada> <salida> [--key-file archivo]');
  process.exit(2);
}
if (passphrase.length < 16) {
  console.error('Falta la clave de cifrado (mínimo 16 caracteres): --key-file o AGENDO_BACKUP_PASSPHRASE.');
  process.exit(2);
}

const keyFor = (salt) =>
  scryptSync(passphrase, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

try {
  if (mode === 'encrypt') {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', keyFor(salt), iv);
    const out = createWriteStream(output);
    out.write(Buffer.concat([MAGIC, salt, iv]));
    await pipeline(createReadStream(input), cipher, out, { end: false });
    out.end(cipher.getAuthTag());
    await new Promise((resolve, reject) => out.on('finish', resolve).on('error', reject));
  } else {
    const size = statSync(input).size;
    const fh = await open(input, 'r');
    const head = Buffer.alloc(HEADER);
    const tag = Buffer.alloc(TAG);
    await fh.read(head, 0, HEADER, 0);
    await fh.read(tag, 0, TAG, size - TAG);
    await fh.close();
    if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('No es una copia cifrada de Agendo.');
    const salt = head.subarray(MAGIC.length, MAGIC.length + 16);
    const iv = head.subarray(MAGIC.length + 16);
    const decipher = createDecipheriv('aes-256-gcm', keyFor(salt), iv);
    decipher.setAuthTag(tag);
    try {
      await pipeline(
        createReadStream(input, { start: HEADER, end: size - TAG - 1 }),
        decipher,
        createWriteStream(output),
      );
    } catch (e) {
      rmSync(output, { force: true });
      throw new Error(`No se puede descifrar (clave incorrecta o archivo dañado): ${e.message}`, {
        cause: e,
      });
    }
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
