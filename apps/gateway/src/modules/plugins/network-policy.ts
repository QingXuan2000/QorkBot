import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';

// Reject non-public ranges, including IPv4-mapped IPv6 addresses.
const blockedV4 = new BlockList();
const blockedV6 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blockedV4.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['100::', 64], ['2001:2::', 48], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7],
  ['fe80::', 10], ['ff00::', 8],
] as const) blockedV6.addSubnet(address, prefix, 'ipv6');

const syntheticDnsV4 = new BlockList();
syntheticDnsV4.addSubnet('198.18.0.0', 15, 'ipv4');
const syntheticDnsV6 = new BlockList();
syntheticDnsV6.addSubnet('2001:2::', 48, 'ipv6');

function isSyntheticDnsAddress(address: string, family: number): boolean {
  return family === 4 ? syntheticDnsV4.check(address, 'ipv4')
    : family === 6 && syntheticDnsV6.check(address, 'ipv6');
}

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? !blockedV4.check(address, 'ipv4')
    : family === 6 && !blockedV6.check(address, 'ipv6');
}

// Some TUN resolvers return benchmark addresses as synthetic DNS answers.
// Resolve through a fixed TLS endpoint only in that case; never connect to
// synthetic answers or accept private addresses from the alternate resolver.
async function resolveSyntheticHost(host: string): Promise<Array<{ address: string; family: number }>> {
  const endpoint = new URL('https://1.1.1.1/dns-query');
  endpoint.searchParams.set('name', host);
  endpoint.searchParams.set('type', 'A');
  const body = await new Promise<string>((resolve, reject) => {
    const request = httpsRequest(endpoint, {
      method: 'GET', agent: false, signal: AbortSignal.timeout(5_000),
      headers: { accept: 'application/dns-json', 'user-agent': 'QorkBot/0.1' },
    }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error('dns_resolver_unavailable'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 65_536) {
          response.destroy(new Error('dns_response_too_large'));
          return;
        }
        chunks.push(chunk);
      });
      response.once('error', reject);
      response.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    request.once('error', reject);
    request.end();
  });
  const response = JSON.parse(body) as { Status?: number; Answer?: Array<{ type: number; data: string }> };
  const addresses = (response.Answer ?? []).filter(entry => entry.type === 1).map(entry => entry.data);
  if (response.Status !== 0 || !addresses.length || addresses.some(address => isIP(address) !== 4 || !isPublicAddress(address))) {
    throw new Error('url_private_network_rejected');
  }
  return [...new Set(addresses)].map(address => ({ address, family: 4 }));
}

async function resolveTarget(raw: string, allowPrivateNetwork: boolean) {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error('url_invalid'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('url_protocol_rejected');
  if (url.username || url.password) throw new Error('url_credentials_rejected');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivateNetwork && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))) {
    throw new Error('url_private_network_rejected');
  }
  const family = isIP(host);
  let addresses = family ? [{ address: host, family }] : await lookup(host, { all: true });
  if (!allowPrivateNetwork && !family && addresses.length > 0
    && addresses.every(entry => isSyntheticDnsAddress(entry.address, entry.family))) {
    addresses = await resolveSyntheticHost(host);
  }
  if (!addresses.length || addresses.some(entry => !isIP(entry.address)
    || (!allowPrivateNetwork && (entry.family === 6
      ? blockedV6.check(entry.address, 'ipv6') : blockedV4.check(entry.address, 'ipv4'))))) {
    throw new Error('url_private_network_rejected');
  }
  return { url, address: addresses[0]!.address, family: addresses[0]!.family as 4 | 6 };
}

export async function assertPublicHttpUrl(raw: string, allowPrivateNetwork: boolean): Promise<URL> {
  return (await resolveTarget(raw, allowPrivateNetwork)).url;
}

export async function fetchBounded(
  url: URL,
  signal: AbortSignal,
  maxBytes: number,
  allowPrivateNetwork = false,
  userAgent = 'QorkBot/0.1',
): Promise<{ contentType: string; body: Buffer; finalUrl: string }> {
  let current = url.toString();
  for (let hop = 0; hop < 5; hop += 1) {
    const target = await resolveTarget(current, allowPrivateNetwork);
    signal.throwIfAborted();
    // Pin the checked address for this connection; keep the URL hostname for TLS and Host.
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const request = (target.url.protocol === 'https:' ? httpsRequest : httpRequest)(target.url, {
        method: 'GET', signal, agent: false, family: target.family,
        lookup: (_hostname, _options, callback) => callback(null, target.address, target.family),
        headers: { 'user-agent': userAgent, accept: 'text/html,application/json,text/plain,*/*' },
      }, resolve);
      request.once('error', reject);
      request.end();
    });
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      const location = response.headers.location;
      response.destroy();
      if (!location) throw new Error('url_redirect_rejected');
      current = new URL(location, target.url).toString();
      continue;
    }
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new Error('url_fetch_failed:' + status);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += bytes.byteLength;
      if (size > maxBytes) {
        response.destroy();
        throw new Error('url_body_too_large');
      }
      chunks.push(bytes);
    }
    return { contentType: response.headers['content-type'] ?? 'application/octet-stream',
      body: Buffer.concat(chunks), finalUrl: target.url.toString() };
  }
  throw new Error('url_redirect_rejected');
}
