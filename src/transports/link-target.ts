/**
 * @module src/transports/link-target
 *
 * Direct-link target rules shared by the gate list, the transports and the lock keys: defaults, the host and device
 * formats and their canonical forms, and the SetRelays command letter. No Node imports, so the web page can use it too.
 */

import ipaddr from 'ipaddr.js';
import { httpError } from '../errors.ts';
import type { SystemFamily } from '../types.ts';

/** The default Series-30 network module port. */
export const DEFAULT_NET_PORT = 1040;
/** The default DoorKing 1812 Plus / Access Plus network module port. */
export const DEFAULT_1812_NET_PORT = 1500;
/** Default allowed TCP ports for direct gate connections (Series-30 + Series-1812 factory defaults). */
export const DEFAULT_ALLOWED_PORTS = [DEFAULT_NET_PORT, DEFAULT_1812_NET_PORT] as const;

// Series 4E has no TCP link; its entry only keeps the table complete.
const DEFAULT_NET_PORTS: Record<SystemFamily, number> = {
  series30: DEFAULT_NET_PORT,
  series4e: DEFAULT_NET_PORT,
  series1812: DEFAULT_1812_NET_PORT,
};

/** Returns the default TCP port for a gate family (`1500` for `series1812`, `1040` for `series30`). */
export function defaultNetPortFor(systemFamily: SystemFamily): number {
  return DEFAULT_NET_PORTS[systemFamily];
}
export const SERIAL_BAUDS = [9600, 19200] as const;
export const DEFAULT_SERIAL_BAUD = 19200;
/** Serial device names: POSIX tty devices or Windows COM ports. */
export const SERIAL_DEVICE_RE = /^(\/dev\/tty(USB|ACM|S)\d+|COM\d+)$/;
export const COM_PORT_RE = /^COM\d+$/;

/**
 * The canonical form of a gate host: trimmed, one outer [...] pair and a trailing dot removed, lower case, and IP
 * literals normalized (::ffff:192.168.1.50 -> 192.168.1.50, 2001:0db8::1 -> 2001:db8::1).
 *
 * @param host - Hostname or IP literal as entered.
 * @returns The canonical host ('' when blank).
 */
export function canonicalNetHost(host: unknown): string {
  let name = String(host ?? '').trim();
  if (name.startsWith('[') && name.endsWith(']')) name = name.slice(1, -1);
  name = name.replace(/\.$/, '').toLowerCase();
  return ipaddr.isValid(name) ? ipaddr.process(name).toString() : name;
}

/**
 * Checks a gate host's format and returns its canonical form.
 *
 * @param host - Hostname or IP literal.
 * @returns The canonical host.
 * @throws HTTP 400 when blank or malformed.
 */
export function checkNetHost(host: unknown): string {
  const name = canonicalNetHost(host);
  if (!name) throw httpError('The gate\'s network host is required for a network_tcp connection');
  if (name.length > 253 || !/^[a-z0-9.:_-]+$/.test(name)) throw httpError('The gate host must be a hostname or IP address');
  return name;
}

/**
 * Checks a TCP port.
 *
 * @param port - The port (blank = defaultPort).
 * @param [defaultPort] - Family default port when `port` is blank.
 * @returns The port.
 * @throws HTTP 400 when not 1-65535.
 */
export function checkNetPort(port: unknown, defaultPort = DEFAULT_NET_PORT): number {
  const value = port === undefined || port === null || port === '' ? defaultPort : Number(port);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw httpError('The gate port must be a whole number from 1 to 65535');
  return value;
}

/**
 * Checks a serial device name's format.
 *
 * @param device - e.g. /dev/ttyUSB0 or COM3.
 * @returns The trimmed name.
 * @throws HTTP 400 when blank or not a tty/COM name.
 */
export function checkSerialDevice(device: unknown): string {
  const name = String(device ?? '').trim();
  if (!name) throw httpError('The gate\'s serial device is required for an rs232 connection');
  if (!SERIAL_DEVICE_RE.test(name)) throw httpError('The serial device must be like /dev/ttyUSB0, /dev/ttyACM0, /dev/ttyS0 or COM3');
  return name;
}

/**
 * Checks a serial baud rate.
 *
 * @param baud - The rate (blank = fallback).
 * @param [fallback] - The rate of a blank value (default DEFAULT_SERIAL_BAUD).
 * @returns 9600 or 19200.
 * @throws HTTP 400 for any other rate.
 */
export function checkSerialBaud(baud: unknown, fallback: number = DEFAULT_SERIAL_BAUD): number {
  const rate = baud === undefined || baud === null || baud === '' ? fallback : Number(baud);
  if (!(SERIAL_BAUDS as readonly number[]).includes(rate)) throw httpError('The serial baud rate must be 9600 or 19200');
  return rate;
}

/**
 * The SetRelays command letter (DoorKing32 FUN_004f1c20): compares relays 11-18 and 3-10 of the current and desired
 * states. Both unchanged 'M', only 3-10 changed 'R', only 11-18 changed 'P', both changed 'T'. A relay left alone keeps
 * its code (also '2') on both sides, so it never counts as a change.
 *
 * @param current - 19 relay codes now.
 * @param desired - 19 relay codes wanted.
 * @returns The command letter.
 */
export function relayCommandLetter(current: string, desired: string): 'M' | 'P' | 'R' | 'T' {
  const upperSame = current.slice(11, 19) === desired.slice(11, 19);
  const lowerSame = current.slice(3, 11) === desired.slice(3, 11);
  if (upperSame) return lowerSame ? 'M' : 'R';
  return lowerSame ? 'P' : 'T';
}
