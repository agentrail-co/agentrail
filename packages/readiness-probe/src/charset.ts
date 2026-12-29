import { MIMEType } from 'node:util';

/** Maximum leading bytes inspected for an HTML `<meta>` charset declaration. */
const META_PRESCAN_BYTES = 1024;

function bomEncoding(
  bytes: Uint8Array,
): 'utf-8' | 'utf-16be' | 'utf-16le' | null {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return 'utf-8';
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return 'utf-16be';
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return 'utf-16le';
  }
  return null;
}

function tryDecode(bytes: Uint8Array, label: string): string | null {
  const normalized = label.trim().toLowerCase();
  if (!normalized || normalized === 'replacement') return null;
  try {
    return new TextDecoder(normalized).decode(bytes);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

function parseFallbackCharset(contentType: string): string | null {
  const match = /;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/iu.exec(
    contentType,
  );
  const raw = (match?.[1] ?? match?.[2] ?? match?.[3])?.trim();
  return raw ? raw : null;
}

function parseHeaderCharset(contentType: string | null): {
  essence: string;
  charset: string | null;
} {
  if (!contentType) return { essence: '', charset: null };
  try {
    const parsed = new MIMEType(contentType);
    const raw = parsed.params.get('charset')?.trim();
    return { essence: parsed.essence, charset: raw ? raw : null };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  const semi = contentType.indexOf(';');
  const essence = (semi >= 0 ? contentType.slice(0, semi) : contentType)
    .trim()
    .toLowerCase();
  return { essence, charset: parseFallbackCharset(contentType) };
}

function normalizeMetaCharset(label: string): string {
  const trimmed = label.trim().toLowerCase();
  // WHATWG HTML 13.2.3.2: a UTF-16 <meta> declaration in an ASCII stream reads as UTF-8.
  if (
    trimmed === 'utf-16' ||
    trimmed === 'utf-16le' ||
    trimmed === 'utf-16be'
  ) {
    return 'utf-8';
  }
  return trimmed;
}

function parseAttributes(rawAttrs: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const attrPattern =
    /([a-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu;
  for (const match of rawAttrs.matchAll(attrPattern)) {
    const name = match[1]?.toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    if (name && !attrs.has(name)) attrs.set(name, value);
  }
  return attrs;
}

function sniffHtmlMetaCharset(bytes: Uint8Array): string | null {
  const head = new TextDecoder('latin1')
    .decode(bytes.subarray(0, META_PRESCAN_BYTES))
    .replace(/<!--[\s\S]*?(?:-->|$)/gu, '');
  for (const tag of head.matchAll(/<meta\b([^>]*)>/giu)) {
    const rawAttrs = tag[1];
    if (!rawAttrs) continue;
    const attrs = parseAttributes(rawAttrs);
    const direct = attrs.get('charset');
    if (direct && direct.trim().length > 0) {
      return normalizeMetaCharset(direct);
    }
    const equiv = attrs.get('http-equiv')?.trim().toLowerCase();
    const content = attrs.get('content');
    if (equiv === 'content-type' && content) {
      const match =
        /(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/iu.exec(
          content,
        );
      const declared = match?.[1] ?? match?.[2] ?? match?.[3];
      if (declared && declared.trim().length > 0) {
        return normalizeMetaCharset(declared);
      }
    }
  }
  return null;
}

/**
 * Decodes a fetched HTTP response body using BOM sniffing, the `Content-Type`
 * charset, and HTML `<meta charset>` prescan in the first 1,024 bytes per
 * WHATWG HTML §13.2.3.2, falling back to UTF-8. `robots.txt` (RFC 9309 §2.3)
 * and JSON (RFC 8259 §8.1) always decode as UTF-8.
 */
export function decodeResponseText(
  bytes: Uint8Array,
  response: Pick<Response, 'headers'>,
  url: URL,
): string {
  const { essence, charset } = parseHeaderCharset(
    response.headers.get('content-type'),
  );
  const isRobots = url.pathname === '/robots.txt';
  const isJson = essence === 'application/json' || essence.endsWith('+json');
  if (isRobots || isJson) {
    return new TextDecoder().decode(bytes);
  }

  const bom = bomEncoding(bytes);
  if (bom) {
    return new TextDecoder(bom).decode(bytes);
  }

  if (charset) {
    const decoded = tryDecode(bytes, charset);
    if (decoded !== null) return decoded;
  }

  const canSniffHtml =
    essence === '' ||
    essence === 'text/html' ||
    essence === 'application/xhtml+xml';
  if (canSniffHtml) {
    const meta = sniffHtmlMetaCharset(bytes);
    if (meta) {
      const decoded = tryDecode(bytes, meta);
      if (decoded !== null) return decoded;
    }
  }

  return new TextDecoder().decode(bytes);
}
