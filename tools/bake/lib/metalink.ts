/**
 * Reader for Metalink 4 files (RFC 5854, ".meta4"), as served by geodaten.bayern.de for the DGM1 and DGM5 tiles.
 * Every file entry must carry a size and a sha-256 hash: the download checks both.
 */
import { XMLParser } from 'fast-xml-parser';

export interface MetalinkFile { name: string; size: number; sha256: string; urls: string[] }

interface RawText { '#text'?: string }
interface RawHash extends RawText { '@_type'?: string }
interface RawFile { '@_name'?: string; size?: string; hash?: (RawHash | string)[]; url?: (RawText | string)[] }

const textOf = (v: RawText | string | undefined): string => (typeof v === 'string' ? v : v?.['#text'] ?? '').trim();

export function parseMetalink(xml: string): { published: string; files: MetalinkFile[] } {
  const parser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    parseTagValue: false,          // keep sizes and hex hashes as text; numbers are converted below
    parseAttributeValue: false,
    isArray: (name) => name === 'file' || name === 'hash' || name === 'url',
  });
  const doc = parser.parse(xml) as { metalink?: { published?: string; file?: RawFile[] } };
  const root = doc.metalink;
  if (!root) throw new Error('metalink: no <metalink> root element');
  const files = (root.file ?? []).map((f): MetalinkFile => {
    const name = (f['@_name'] ?? '').trim();
    if (!name) throw new Error('metalink: <file> without a name');
    const sizeText = textOf(f.size);
    const size = Number(sizeText);
    if (!/^\d+$/.test(sizeText) || !Number.isSafeInteger(size)) throw new Error(`metalink: ${name} has no valid <size>`);
    const hash = (f.hash ?? []).find((h) => typeof h !== 'string' && h['@_type']?.toLowerCase() === 'sha-256');
    const sha256 = textOf(hash).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`metalink: ${name} has no valid sha-256 hash`);
    const urls = (f.url ?? []).map(textOf).filter((u) => u.length > 0);
    if (urls.length === 0) throw new Error(`metalink: ${name} has no <url>`);
    return { name, size, sha256, urls };
  });
  const published = textOf(root.published);
  if (!published) throw new Error('metalink: no <published> date');
  return { published, files };
}
