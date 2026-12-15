/**
 * Minimal zip extraction helper for the CLI packaging tests (yauzl replaces
 * the unmaintained extract-zip). Refuses entries that would escape destDir.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import yauzl from 'yauzl';

export async function extractZip(zipPath: string, destDir: string): Promise<void> {
  const root = path.resolve(destDir);
  await fsp.mkdir(root, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (openErr, zip) => {
      if (openErr || !zip) {
        reject(openErr ?? new Error('open failed'));
        return;
      }
      zip.on('error', reject);
      zip.on('end', () => resolve());
      zip.on('entry', (entry: yauzl.Entry) => {
        void (async () => {
          try {
            const target = path.resolve(root, entry.fileName);
            if (target !== root && !target.startsWith(root + path.sep)) {
              throw new Error(`zip entry escapes destination: ${entry.fileName}`);
            }
            if (entry.fileName.endsWith('/')) {
              await fsp.mkdir(target, { recursive: true });
            } else {
              await fsp.mkdir(path.dirname(target), { recursive: true });
              await new Promise<void>((res, rej) => {
                zip.openReadStream(entry, (streamErr, stream) => {
                  if (streamErr || !stream) {
                    rej(streamErr ?? new Error(`cannot read ${entry.fileName}`));
                    return;
                  }
                  pipeline(stream, createWriteStream(target)).then(() => res(), rej);
                });
              });
            }
            zip.readEntry();
          } catch (err) {
            reject(err);
          }
        })();
      });
      zip.readEntry();
    });
  });
}
