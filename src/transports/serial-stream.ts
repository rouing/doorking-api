/**
 * @module src/transports/serial-stream
 *
 * Direct RS-232 links to a gate on a serial port of the server. The optional 'serialport' package is loaded only
 * when a serial gate is used, so the API itself carries no native add-on.
 */

import fs from 'node:fs';
import { httpError } from '../errors.ts';
import type { TransportsConfig } from '../config.ts';
import { byteStreamOf, linkError, type DuplexLike } from './node-stream.ts';
import type { ByteStream } from './series30-stream.ts';
import { COM_PORT_RE, SERIAL_DEVICE_RE, checkSerialBaud, checkSerialDevice } from './link-target.ts';

export { DEFAULT_SERIAL_BAUD, SERIAL_BAUDS } from './link-target.ts';
const SERIAL_OPERATION_TIMEOUT_MS = 15_000;
export const SERIAL_OPEN_TIMEOUT_MS = 5_000;

/** A vetted serial target. */
export interface SerialTarget { device: string; baud: number }

export type RealpathFn = (path: string) => Promise<string>;

/** The subset of a serialport SerialPort instance the transport uses. */
interface SerialPortLike extends DuplexLike {
  close(callback: (err?: Error | null) => void): unknown;
  once(event: 'error', listener: (err: Error) => void): unknown;
  removeListener(event: 'error', listener: (err: Error) => void): unknown;
}
interface SerialPortCtor {
  new (options: { path: string; baudRate: number; dataBits: 8; stopBits: 1; parity: 'none'; rtscts: boolean; autoOpen: false }): SerialPortLike & {
    open(callback: (err?: Error | null) => void): unknown;
  };
}
export type SerialPortLoader = () => Promise<SerialPortCtor>;

const MISSING_SERIALPORT = "RS-232 serial support requires the optional 'serialport' package to be installed on the server.";

const defaultLoader: SerialPortLoader = async () => {
  const name = 'serialport';
  let mod: { SerialPort?: SerialPortCtor };
  try { mod = await import(name) as { SerialPort?: SerialPortCtor }; } catch { throw httpError(MISSING_SERIALPORT, 503); }
  if (!mod.SerialPort) throw httpError(MISSING_SERIALPORT, 503);
  return mod.SerialPort;
};

/**
 * The canonical form of a serial device, as the lock key uses it: symlinks resolved (POSIX), COM ports upper case.
 *
 * @param device - e.g. /dev/serial/by-id/... or com3.
 * @param [platform] - process.platform (tests pass another).
 * @returns The canonical device ('' when blank).
 */
export function canonicalSerialDevice(device: unknown, platform: NodeJS.Platform = process.platform): string {
  const name = String(device ?? '').trim();
  if (!name) return '';
  if (platform === 'win32') return COM_PORT_RE.test(name.toUpperCase()) ? name.toUpperCase() : name;
  try { return fs.realpathSync(name); } catch { return name; }
}

/**
 * Validates a serial gate target: serial links enabled, baud 9600 or 19200, a tty device (POSIX) or COM port
 * (Windows) name, and (POSIX) the canonical path after resolving symlinks still a tty device and, when the server
 * lists allowed devices, one of them.
 *
 * @param device - e.g. /dev/ttyUSB0 or COM3.
 * @param baud - 9600 or 19200 (undefined = 19200).
 * @param cfg - transports.serial.
 * @param [realpathFn] - Path resolver (tests inject one).
 * @param [platform] - process.platform (tests pass another).
 * @returns The canonical device and baud.
 * @throws 403 when serial links are off or the device is not allowed; 400 for a bad device or baud.
 */
export async function validateSerialTarget(device: string, baud: number | undefined, cfg: TransportsConfig['serial'],
  realpathFn: RealpathFn = (path) => fs.promises.realpath(path), platform: NodeJS.Platform = process.platform): Promise<SerialTarget> {
  if (!cfg.enabled) throw httpError('Serial gate connections are turned off on this server', 403);
  const rate = checkSerialBaud(baud);
  const name = checkSerialDevice(device);
  const isCom = COM_PORT_RE.test(name);
  if (isCom !== (platform === 'win32')) {
    throw httpError(platform === 'win32' ? 'This server runs on Windows: use a COM port (e.g. COM3)' : 'COM ports exist only on Windows servers: use a /dev/tty device');
  }
  if (isCom) {
    if (cfg.allowedDevices.length && !cfg.allowedDevices.map((entry) => entry.toUpperCase()).includes(name)) {
      throw linkError('The serial device is not allowed on this server', 403, name);
    }
    return { device: name, baud: rate };
  }
  let canonical: string;
  try { canonical = await realpathFn(name); } catch { throw linkError('The serial device does not exist', 400, name); }
  if (!SERIAL_DEVICE_RE.test(canonical)) throw linkError('The serial device is not a serial port', 403, `${name} -> ${canonical}`);
  if (cfg.allowedDevices.length) {
    const allowed = await Promise.all(cfg.allowedDevices.map((entry) => (entry.startsWith('/') ? realpathFn(entry).catch(() => entry) : entry)));
    if (!allowed.includes(canonical)) throw linkError('The serial device is not allowed on this server', 403, canonical);
  }
  return { device: canonical, baud: rate };
}

/**
 * Opens a vetted serial port (8N1, RTS/CTS flow control, as DoorKing32's RS-232 Direct link), giving up after
 * SERIAL_OPEN_TIMEOUT_MS.
 *
 * @param target - From validateSerialTarget.
 * @param [loader] - Loads the SerialPort class (tests inject one).
 * @param [openTimeoutMs] - Open timeout (tests shrink it).
 * @returns The ByteStream.
 * @throws 503 when 'serialport' is not installed; 502 when the port cannot be opened.
 */
export async function openSerialStream(target: SerialTarget, loader: SerialPortLoader = defaultLoader,
  openTimeoutMs = SERIAL_OPEN_TIMEOUT_MS): Promise<ByteStream> {
  const SerialPort = await loader();
  const port = new SerialPort({ path: target.device, baudRate: target.baud, dataBits: 8, stopBits: 1, parity: 'none', rtscts: true, autoOpen: false });
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, why?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      port.removeListener('error', onError);
      if (!err) { resolve(); return; }
      if (why === 'timeout') { try { port.destroy?.(); port.close(() => {}); } catch { /* not open */ } }
      reject(linkError(why === 'timeout' ? 'Could not open the serial port (timed out)' : 'Could not open the serial port', 502,
        `${target.device}: ${err.message}`));
    };
    const onError = (err: Error) => finish(err);
    port.once('error', onError);
    const timer = setTimeout(() => finish(new Error('open timed out'), 'timeout'), openTimeoutMs);
    timer.unref?.();
    try { port.open((err) => finish(err ?? null)); } catch (err) { finish(err as Error); }
  });
  return byteStreamOf(port, () => new Promise<void>((done) => { port.close(() => done()); }), SERIAL_OPERATION_TIMEOUT_MS);
}
