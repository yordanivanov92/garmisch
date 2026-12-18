/**
 * Copies the tree models the app uses out of the downloaded "Stylized Nature MegaKit" (Quaternius, CC0) into
 * tools/models/sources/trees/: the chosen models' glTF and bin files and the needle texture as they are, and the two
 * 2048² bark textures shrunk to 512² (a box filter; the import reads bark only as brightness at 256²), so the
 * repository does not carry 8 MB of bark. Run once by hand when the chosen models change:
 *
 *   npx tsx tools/models/copyTreeSources.ts <megakit directory>
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { TREE_SOURCES } from './treeSources';

const from = process.argv[2];
if (!from) throw new Error('usage: copyTreeSources.ts <megakit directory>');
const to = join(import.meta.dirname, 'sources/trees');
mkdirSync(to, { recursive: true });

for (const s of TREE_SOURCES) {
  copyFileSync(join(from, `${s.file}.gltf`), join(to, `${s.file}.gltf`));
  copyFileSync(join(from, `${s.file}.bin`), join(to, `${s.file}.bin`));
}
copyFileSync(join(from, 'Leaf_Pine_C.png'), join(to, 'Leaf_Pine_C.png'));
copyFileSync(join(from, 'License_Standard.txt'), join(to, 'License_Standard.txt'));

/** Shrinks a square RGBA PNG by an integer factor, averaging each block. */
function shrink(src: string, dst: string, size: number): void {
  const png = PNG.sync.read(readFileSync(src));
  const k = png.width / size;
  if (!Number.isInteger(k) || png.height !== png.width) throw new Error(`${src}: ${png.width} x ${png.height} does not shrink to ${size}`);
  const out = new PNG({ width: size, height: size, colorType: 2 });
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0];
      for (let j = 0; j < k; j++) {
        for (let i = 0; i < k; i++) {
          const o = ((y * k + j) * png.width + x * k + i) * 4;
          for (let c = 0; c < 3; c++) sum[c] += png.data[o + c];
        }
      }
      for (let c = 0; c < 3; c++) out.data[(y * size + x) * 4 + c] = Math.round(sum[c] / (k * k));
      out.data[(y * size + x) * 4 + 3] = 255;
    }
  }
  writeFileSync(dst, PNG.sync.write(out, { colorType: 2 }));
}
shrink(join(from, 'Bark_NormalTree.png'), join(to, 'Bark_NormalTree_512.png'), 512);
shrink(join(from, 'Bark_DeadTree.png'), join(to, 'Bark_DeadTree_512.png'), 512);
console.log(`copied ${TREE_SOURCES.length} models and their textures to ${to}`);
