import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

/**
 * Reads public company websites. The address comes from a photo, so it is untrusted: someone could print
 * "http://169.254.169.254" on a badge. Only public addresses on the normal web ports are ever contacted.
 */

const MAX_BYTES = 1_500_000;
const TIMEOUT = 8_000;

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, bits, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
// Inside 2000::/3, but tunnels to IPv4 addresses or reserved for documentation.
const blockedV6 = new BlockList();
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blockedV6.addSubnet(net, bits, 'ipv6');

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return !blocked.check(address, 'ipv4');
  if (isIP(address) === 6) return globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
  return false;
}

export function safeUrl(input: string, base?: string): URL | null {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.port || url.username || url.password) return null;
  const host = url.hostname;
  if (isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.') || /\.(local|localhost|internal|lan|home|arpa|test|invalid|onion)\.?$/i.test(host)) return null;
  url.hash = '';
  return url;
}

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;
const systemResolver: Resolver = (host) => lookup(host, { all: true, verbatim: true });

export type Page = { url: string; html: string };
export type Fetcher = (url: string) => Promise<Page | null>;

export async function fetchPage(input: string, resolver: Resolver = systemResolver): Promise<Page | null> {
  let url = safeUrl(input);
  const deadline = Date.now() + TIMEOUT * 2;
  for (let hop = 0; url && hop < 5 && Date.now() < deadline; hop++) {
    const addresses = await resolver(url.hostname).catch(() => []);
    // One private address among several is already suspicious, so all of them have to be public.
    if (!addresses.length || !addresses.every((entry) => isPublicAddress(entry.address))) return null;
    const answer = await request(url, addresses[0]!).catch(() => null);
    if (!answer) return null;
    if (answer.location) {
      url = safeUrl(answer.location, url.href);
      continue;
    }
    return answer.html ? { url: url.href, html: answer.html } : null;
  }
  return null;
}

function request(url: URL, target: { address: string; family: number }): Promise<{ location?: string; html?: string }> {
  // Connects to exactly the address that was checked. A second DNS answer cannot change it.
  const pinned: LookupFunction = (_host, options, callback) =>
    options.all ? callback(null, [target]) : callback(null, target.address, target.family);
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).get(
      url,
      {
        lookup: pinned, agent: false, signal: AbortSignal.timeout(TIMEOUT),
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; BadgeToLead)', accept: 'text/html', 'accept-language': 'de,en;q=0.7', 'accept-encoding': 'identity' },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.destroy();
          return resolve({ location: res.headers.location });
        }
        if (status !== 200 || !/^(text\/html|application\/xhtml\+xml)/i.test(res.headers['content-type'] ?? '')) {
          res.destroy();
          return resolve({});
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          chunks.push(chunk);
          if (size > MAX_BYTES) {
            res.destroy();
            reject(new Error('too large'));
          }
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            resolve({ html: decode(Buffer.concat(chunks), res.headers['content-encoding'], res.headers['content-type']!) });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
  });
}

function decode(body: Buffer, encoding: string | undefined, contentType: string): string {
  const limit = { maxOutputLength: MAX_BYTES * 3 };
  if (encoding === 'gzip') body = gunzipSync(body, limit);
  else if (encoding === 'br') body = brotliDecompressSync(body, limit);
  else if (encoding === 'deflate') body = inflateSync(body, limit);
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^>]{0,200}charset=["']?([\w-]+)/i.exec(body.subarray(0, 2048).toString('latin1'))?.[1];
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(body);
  } catch {
    return body.toString('utf8');
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', copy: '©', reg: '®', ndash: '–', mdash: '—', commat: '@' };

const unescape = (text: string) =>
  text.replace(/&(#x?[0-9a-f]{1,6}|[a-z]{2,8});/gi, (all, code: string) => {
    if (code[0] !== '#') return ENTITIES[code] ?? all;
    const point = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point > 31 && point <= 0x10ffff ? String.fromCodePoint(point) : ' ';
  });

/** One pass over the page, without regular expressions that a hostile page could slow down. */
export function readHtml(html: string, limit = 12_000): { text: string; links: { href: string; label: string }[] } {
  const lower = html.toLowerCase();
  const links: { href: string; label: string }[] = [];
  let text = '';
  let link: { href: string; start: number } | null = null;
  let at = 0;
  while (at < html.length && text.length < limit * 4) {
    const open = html.indexOf('<', at);
    text += html.slice(at, open < 0 ? html.length : open);
    if (open < 0) break;
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    const close = html.indexOf('>', open);
    if (close < 0) break;
    const tag = html.slice(open + 1, Math.min(close, open + 2000));
    const name = /^\/?[a-z0-9]+/i.exec(tag)?.[0].toLowerCase() ?? '';
    at = close + 1;
    if (['script', 'style', 'noscript', 'svg', 'template', 'iframe'].includes(name)) {
      const end = lower.indexOf(`</${name}`, at);
      const after = end < 0 ? -1 : html.indexOf('>', end);
      at = after < 0 ? html.length : after + 1;
    } else if (name === 'a') {
      const href = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      link = href ? { href: unescape(href[1] ?? href[2] ?? href[3] ?? ''), start: text.length } : null;
    } else if (name === '/a' && link) {
      if (links.length < 500) links.push({ href: link.href, label: unescape(text.slice(link.start)).trim().slice(0, 80) });
      link = null;
    }
    text += /^\/?(p|div|br|li|h[1-6]|tr|section|title)$/.test(name) ? '\n' : ' ';
  }
  return { text: unescape(text).replace(/[ \t\r\f\v\u00a0]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').trim().slice(0, limit), links };
}

export const domainOf = (input: string) => safeUrl(/^https?:\/\//i.test(input) ? input : `https://${input}`)?.hostname.replace(/^www\./, '') ?? '';

const FREEMAIL = /^(gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|mac|aol|gmx|web|t-online|freenet|posteo|mailbox|proton|protonmail|arcor|1und1|online|example)\.[a-z.]+$/i;

export const mailDomain = (email: string) => {
  const domain = email.split('@')[1] ?? '';
  return FREEMAIL.test(domain) ? '' : domainOf(domain);
};

const LEGAL = /\b(gmbh|mbh|ag|kg|kgaa|ohg|gbr|ug|se|e\.?\s?k|e\.?\s?v|inc|ltd|llc|corp|co|haftungsbeschränkt|group|gruppe|holding|deutschland|germany)\b\.?/gi;

/** Likely addresses when the badge only shows a company name. */
export function guessDomains(company: string): string[] {
  const words = company.toLowerCase().replace(LEGAL, ' ').replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return [];
  const names = [...new Set([words.join('-'), words.join(''), words[0]!])].filter((name) => name.length > 2 && name.length < 60);
  return names.flatMap((name) => [`${name}.de`, `${name}.com`]);
}

/** Home page, imprint and "about us" of the first candidate that answers. */
export async function readCompanySite(domains: string[], fetcher: Fetcher = fetchPage): Promise<{ url: string; text: string }[]> {
  for (const domain of [...new Set(domains)].slice(0, 8)) {
    const home = (await fetcher(`https://${domain}/`)) ?? (await fetcher(`https://www.${domain}/`));
    if (!home) continue;
    const parsed = readHtml(home.html);
    const host = domainOf(home.url);
    const pages = [{ url: home.url, text: parsed.text }];
    const pick = (pattern: RegExp) => {
      for (const { href, label } of parsed.links) {
        const url = safeUrl(href, home.url);
        if (url && domainOf(url.href) === host && (pattern.test(url.pathname) || pattern.test(label)) && !pages.some((page) => page.url === url.href)) return url.href;
      }
      return null;
    };
    for (const next of [pick(/impressum|imprint|legal/i), pick(/ueber-uns|über uns|about|unternehmen|company/i)]) {
      const page = next && !pages.some((known) => known.url === next) ? await fetcher(next) : null;
      if (page) pages.push({ url: page.url, text: readHtml(page.html).text });
    }
    return pages;
  }
  return [];
}
