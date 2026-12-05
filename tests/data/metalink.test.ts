import { expect, test } from 'vitest';
import { parseMetalink } from '../../tools/bake/lib/metalink';

// The 654_5254.tif entry as quoted in the research notes (DGM1 metalink of county 09180), plus a second entry.
const SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<metalink xmlns="urn:ietf:params:xml:ns:metalink">
  <published>2026-12-02T04:27:33Z</published>
  <file name="654_5254.tif"><size>3118420</size>
    <hash type="sha-256">82f84fd6931dff74792795bab3691e1e96ada4fd25bfa5dd75bf091b22866268</hash>
    <url>https://download1.bayernwolke.de/a/dgm/dgm1/654_5254.tif</url>
    <url>https://download2.bayernwolke.de/a/dgm/dgm1/654_5254.tif</url>
  </file>
  <file name="655_5254.tif"><size>42</size>
    <hash type="md5">0123456789abcdef0123456789abcdef</hash>
    <hash type="sha-256">1E00000000000000000000000000000000000000000000000000000000000000</hash>
    <url>https://download1.bayernwolke.de/a/dgm/dgm1/655_5254.tif</url>
  </file>
</metalink>`;

test('parses name, size, hash, mirrors and published date', () => {
  const m = parseMetalink(SAMPLE);
  expect(m.published).toBe('2026-12-02T04:27:33Z');
  expect(m.files).toHaveLength(2);
  expect(m.files[0]).toEqual({
    name: '654_5254.tif',
    size: 3118420,
    sha256: '82f84fd6931dff74792795bab3691e1e96ada4fd25bfa5dd75bf091b22866268',
    urls: [
      'https://download1.bayernwolke.de/a/dgm/dgm1/654_5254.tif',
      'https://download2.bayernwolke.de/a/dgm/dgm1/654_5254.tif',
    ],
  });
});

test('picks the sha-256 among several hashes, as lower-case hex, and keeps a single url as a list', () => {
  const f = parseMetalink(SAMPLE).files[1];
  expect(f.size).toBe(42);
  expect(f.sha256).toBe('1e00000000000000000000000000000000000000000000000000000000000000');
  expect(f.urls).toEqual(['https://download1.bayernwolke.de/a/dgm/dgm1/655_5254.tif']);
});

test('refuses an entry without a sha-256', () => {
  const xml = SAMPLE.replace(/<hash type="sha-256">82f8[0-9a-f]+<\/hash>/, '');
  expect(() => parseMetalink(xml)).toThrow(/654_5254\.tif/);
});

test('refuses a metalink without a published date', () => {
  expect(() => parseMetalink(SAMPLE.replace(/<published>[^<]*<\/published>/, ''))).toThrow(/published/);
});
