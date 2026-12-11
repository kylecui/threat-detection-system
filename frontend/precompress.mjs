import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

async function compress(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!entry.name.startsWith('.')) await compress(path);
    } else if (/\.(js|css|json|svg|html)$/.test(entry.name)) {
      const body = await readFile(path);
      const compressed = gzipSync(body, { level: 9 });
      if (compressed.length < body.length) await writeFile(path + '.gz', compressed);
    }
  }
}

await compress('dist');
