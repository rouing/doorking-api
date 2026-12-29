/**
 * @module src/transports/tcp-stream
 *
 * Direct TCP links to a gate's network module (e.g. a DoorKing 1830-185, port 1040), hardened against SSRF: the target
 * is checked against the transports.network config, resolved once, every address vetted, and the socket pinned to the
 * vetted address so DNS rebinding cannot redirect it.
 */

import net from 'node:net';
import dns from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import { httpError } from '../errors.ts';
import type { TransportsConfig } from '../config.ts';
import { abortProtocolError, byteStreamOf, linkError } from './node-stream.ts';
import type { ByteStream } from '@rouing/doorking-protocol/series30';
import { checkNetHost, checkNetPort } from './link-target.ts';

export { DEFAULT_NET_PORT } from './link-target.ts';
export const TCP_CONNECT_TIMEOUT_MS = 5_000;
export const TCP_OPERATION_TIMEOUT_MS = 15_000;

/** A vetted connection target. */
export interface NetworkTarget {
  ip: string;
  family: 4 | 6;
  port: number;
}

export type LookupFn = (host: string) => Promise<{ address: string; family: number }[]>;

const defaultLookup: LookupFn = (host) => dns.lookup(host, { all: true, verbatim: true });

/** Ranges no configuration can open: loopback, link-local (incl. cloud metadata), unspecified, multicast, broadcast, reserved, tunnels. */
const HARD_BLOCKED = new Set([
  'unspecified',
  'broadcast',
  'multicast',
  'linkLocal',
  'loopback',
  'reserved',
  'rfc6145',
  'rfc6052',
  '6to4',
  'teredo',
  'deprecatedSiteLocal',
  'discard',
  'benchmarking',
  'amt',
  'as112',
  'as112v6',
  'orchid2',
  'droneRemoteIdProtocolEntityTags',
]);
/** Cloud metadata addresses outside the link-local ranges (AWS IPv6 IMDS). */
const METADATA = [ipaddr.parseCIDR('fd00:ec2::254/128')];
/** Private LAN ranges allowed by allowPrivateIps. */
const PRIVATE = new Set(['private', 'uniqueLocal']);

type Address = ipaddr.IPv4 | ipaddr.IPv6;

const matches = (addr: Address, cidr: [Address, number]): boolean =>
  addr.kind() === cidr[0].kind() && addr.match(cidr);

/**
 * Checks one resolved address against the network rules.
 *
 * @param addr - Normalized (IPv4-mapped IPv6 unwrapped) address.
 * @param cfg - transports.network.
 * @param cidrs - Parsed allowedCidrs.
 * @throws 403 when the address is not allowed.
 */
function checkAddress(
  addr: Address,
  cfg: TransportsConfig['network'],
  cidrs: [Address, number][],
): void {
  const range = addr.range();
  const shown = addr.toString();
  if (HARD_BLOCKED.has(range) || METADATA.some((cidr) => matches(addr, cidr))) {
    throw linkError(`The gate address is not allowed (${range} addresses are blocked)`, 403, shown);
  }
  const inCidr = cidrs.some((cidr) => matches(addr, cidr));
  if (cidrs.length && !inCidr)
    throw linkError('The gate address is outside the allowed networks', 403, shown);
  if (inCidr || range === 'unicast') return;
  if (PRIVATE.has(range) && cfg.allowPrivateIps) return;
  throw linkError(
    `The gate address is not allowed (${range} addresses need to be allowed in the server's transports settings)`,
    403,
    shown,
  );
}

/**
 * Validates a TCP gate target without connecting: config enabled, port allowed, host resolved once, and every
 * resolved address allowed.
 *
 * @param host - Hostname or IP literal.
 * @param port - TCP port.
 * @param cfg - transports.network.
 * @param [lookupFn] - DNS lookup (tests inject one).
 * @returns The address to connect to (the first resolved one).
 * @throws 403 when network links are off or the address is blocked; 400 for a bad host or port.
 */
export async function validateNetworkTarget(
  host: string,
  port: number,
  cfg: TransportsConfig['network'],
  lookupFn: LookupFn = defaultLookup,
  signal?: AbortSignal,
): Promise<NetworkTarget> {
  if (signal?.aborted) throw abortProtocolError(signal);
  if (!cfg.enabled) throw httpError('Network gate connections are turned off on this server', 403);
  const checkedPort = checkNetPort(port);
  if (!cfg.allowedPorts.includes(checkedPort))
    throw linkError(
      'The gate port is not allowed for gate connections',
      403,
      `port ${checkedPort} (allowed: ${cfg.allowedPorts.join(', ')})`,
    );
  const name = checkNetHost(host);
  let resolved: { address: string; family: number }[];
  if (ipaddr.isValid(name)) {
    resolved = [{ address: name, family: name.includes(':') ? 6 : 4 }];
  } else {
    try {
      if (signal) {
        const { promise: abortPromise, reject: rejectAbort } = Promise.withResolvers<never>();
        const onAbort = () => rejectAbort(abortProtocolError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          resolved = await Promise.race([lookupFn(name), abortPromise]);
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      } else {
        resolved = await lookupFn(name);
      }
    } catch (err) {
      if (signal?.aborted) throw abortProtocolError(signal);
      throw linkError('The gate host could not be resolved', 400, name, undefined, err);
    }
    if (!resolved.length) throw linkError('The gate host could not be resolved', 400, name);
  }
  const cidrs = cfg.allowedCidrs.map((cidr) => ipaddr.parseCIDR(cidr));
  const addresses = resolved.map((entry) => ipaddr.process(entry.address));
  for (const addr of addresses) checkAddress(addr, cfg, cidrs);
  const first = addresses[0];
  if (!first) throw linkError('The gate host could not be resolved', 400, name);
  return { ip: first.toString(), family: first.kind() === 'ipv6' ? 6 : 4, port: checkedPort };
}

/**
 * Opens a TCP connection to a vetted target (pinned IP, 5 s connect timeout, 15 s operation timeout).
 *
 * @param target - From validateNetworkTarget.
 * @returns The ByteStream.
 */
export function openTcpStream(target: NetworkTarget, signal?: AbortSignal): Promise<ByteStream> {
  if (signal?.aborted) return Promise.reject(abortProtocolError(signal));
  const shown = `${target.ip}:${target.port}`;
  const { promise, resolve, reject } = Promise.withResolvers<ByteStream>();
  const socket = net.createConnection({
    host: target.ip,
    port: target.port,
    family: target.family,
  });
  socket.setNoDelay(true);
  const cleanup = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  };
  const onAbort = () => {
    cleanup();
    socket.destroy();
    reject(abortProtocolError(signal as AbortSignal));
  };
  const timer = setTimeout(() => {
    cleanup();
    socket.destroy();
    reject(linkError('Could not connect to the gate (timed out)', 502, shown));
  }, TCP_CONNECT_TIMEOUT_MS);
  timer.unref();
  signal?.addEventListener('abort', onAbort, { once: true });
  socket.once('error', (err) => {
    cleanup();
    const code = 'code' in err && typeof err.code === 'string' ? err.code : undefined;
    reject(
      linkError(
        `Could not connect to the gate${code ? ` (${code})` : ''}`,
        502,
        `${shown}: ${err.message}`,
        undefined,
        err,
      ),
    );
  });
  socket.once('connect', () => {
    cleanup();
    socket.removeAllListeners('error');
    resolve(
      byteStreamOf(
        socket,
        () => {
          const { promise: closePromise, resolve: done } = Promise.withResolvers<void>();
          if (socket.destroyed) {
            done();
            return closePromise;
          }
          const fallback = setTimeout(() => {
            socket.destroy();
            done();
          }, 1000);
          fallback.unref();
          socket.end(() => {
            clearTimeout(fallback);
            socket.destroy();
            done();
          });
          return closePromise;
        },
        TCP_OPERATION_TIMEOUT_MS,
      ),
    );
  });
  return promise;
}
