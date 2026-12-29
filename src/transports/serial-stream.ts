/**
 * @module src/transports/serial-stream
 *
 * Direct RS-232 links to a gate on a serial port of the server. The optional 'serialport' package is loaded only
 * when a serial gate is used, so the API itself carries no native add-on.
 */

import fs from 'node:fs';
import { httpError } from '../errors.ts';
import { bodyText } from '../text.ts';
import type { TransportsConfig } from '../config.ts';
import { abortProtocolError, byteStreamOf, linkError, type DuplexLike } from './node-stream.ts';
import type { ByteStream } from '@rouing/doorking-protocol/series30';
import {
  COM_PORT_RE,
  SERIAL_DEVICE_RE,
  checkSerialBaud,
  checkSerialDevice,
} from './link-target.ts';

export { DEFAULT_SERIAL_BAUD, SERIAL_BAUDS } from './link-target.ts';
const SERIAL_OPERATION_TIMEOUT_MS = 15_000;
export const SERIAL_OPEN_TIMEOUT_MS = 5_000;

/** A vetted serial target. */
export interface SerialTarget {
  device: string;
  baud: number;
}

export type RealpathFn = (path: string) => Promise<string>;

/** The subset of a serialport SerialPort instance the transport uses. */
interface SerialPortLike extends DuplexLike {
  close(callback: (err?: Error | null) => void): unknown;
  once(event: 'error', listener: (err: Error) => void): unknown;
  removeListener(event: 'error', listener: (err: Error) => void): unknown;
}
interface SerialPortCtor {
  new (options: {
    path: string;
    baudRate: number;
    dataBits: 8;
    stopBits: 1;
    parity: 'none';
    rtscts: boolean;
    autoOpen: false;
  }): SerialPortLike & {
    open(callback: (err?: Error | null) => void): unknown;
  };
}
export type SerialPortLoader = () => Promise<SerialPortCtor>;

const MISSING_SERIALPORT =
  "RS-232 serial support requires the optional 'serialport' package to be installed on the server.";

const defaultLoader: SerialPortLoader = async () => {
  const name = 'serialport';
  let mod: { SerialPort?: SerialPortCtor };
  try {
    mod = (await import(name)) as { SerialPort?: SerialPortCtor };
  } catch {
    throw httpError(MISSING_SERIALPORT, 503);
  }
  if (!mod.SerialPort) throw httpError(MISSING_SERIALPORT, 503);
  return mod.SerialPort;
};

/** Canonical form of a serial device for lock keys: symlinks resolved (POSIX), COM ports upper case. */
export function canonicalSerialDevice(
  device: unknown,
  platform: NodeJS.Platform = process.platform,
): string {
  const name = bodyText(device, 'serialDevice').trim();
  if (!name) return '';
  if (platform === 'win32') return COM_PORT_RE.test(name.toUpperCase()) ? name.toUpperCase() : name;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- canonicalizes caller-supplied serial device path for lock keying only
    return fs.realpathSync(name);
  } catch {
    return name;
  }
}

// eslint-disable-next-line security/detect-non-literal-fs-filename -- path is validated against SERIAL_DEVICE_RE and allowedDevices allowlist
const defaultRealpath: RealpathFn = (target) => fs.promises.realpath(target);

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
export async function validateSerialTarget(
  device: string,
  baud: number | undefined,
  cfg: TransportsConfig['serial'],
  realpathFn: RealpathFn = defaultRealpath,
  platform: NodeJS.Platform = process.platform,
): Promise<SerialTarget> {
  if (!cfg.enabled) throw httpError('Serial gate connections are turned off on this server', 403);
  const rate = checkSerialBaud(baud);
  const name = checkSerialDevice(device);
  const isCom = COM_PORT_RE.test(name);
  if (isCom !== (platform === 'win32')) {
    throw httpError(
      platform === 'win32'
        ? 'This server runs on Windows: use a COM port (e.g. COM3)'
        : 'COM ports exist only on Windows servers: use a /dev/tty device',
    );
  }
  if (isCom) {
    if (
      cfg.allowedDevices.length &&
      !cfg.allowedDevices.map((entry) => entry.toUpperCase()).includes(name)
    ) {
      throw linkError('The serial device is not allowed on this server', 403, name);
    }
    return { device: name, baud: rate };
  }
  let canonical: string;
  try {
    canonical = await realpathFn(name);
  } catch {
    throw linkError('The serial device does not exist', 400, name);
  }
  if (!SERIAL_DEVICE_RE.test(canonical))
    throw linkError('The serial device is not a serial port', 403, `${name} -> ${canonical}`);
  if (cfg.allowedDevices.length) {
    const allowed = await Promise.all(
      cfg.allowedDevices.map((entry) =>
        entry.startsWith('/') ? realpathFn(entry).catch(() => entry) : Promise.resolve(entry),
      ),
    );
    if (!allowed.includes(canonical))
      throw linkError('The serial device is not allowed on this server', 403, canonical);
  }
  return { device: canonical, baud: rate };
}

// Opens a vetted serial port (8N1, per-family RTS/CTS flow control: true Series-30, false 1812), giving up after openTimeoutMs.
export async function openSerialStream(
  target: SerialTarget,
  loader: SerialPortLoader = defaultLoader,
  openTimeoutMs = SERIAL_OPEN_TIMEOUT_MS,
  { rtscts = true, signal }: { rtscts?: boolean; signal?: AbortSignal } = {},
): Promise<ByteStream> {
  if (signal?.aborted) throw abortProtocolError(signal);
  const SerialPort = await loader();
  if (signal?.aborted) throw abortProtocolError(signal);
  const port = new SerialPort({
    path: target.device,
    baudRate: target.baud,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    rtscts,
    autoOpen: false,
  });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let settled = false;
  const finish = (err: Error | null, why?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    port.removeListener('error', onError);
    signal?.removeEventListener('abort', onAbort);
    if (!err) {
      resolve();
      return;
    }
    if (why === 'timeout' || why === 'abort') {
      try {
        port.destroy?.();
        port.close(() => {});
      } catch {
        /* not open */
      }
    }
    reject(
      why === 'abort'
        ? err
        : linkError(
            why === 'timeout'
              ? 'Could not open the serial port (timed out)'
              : 'Could not open the serial port',
            502,
            `${target.device}: ${err.message}`,
            undefined,
            err,
          ),
    );
  };
  const onError = (err: Error) => finish(err);
  const onAbort = () => finish(abortProtocolError(signal as AbortSignal), 'abort');
  port.once('error', onError);
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => finish(new Error('open timed out'), 'timeout'), openTimeoutMs);
  timer.unref?.();
  try {
    port.open((err) => finish(err ?? null));
  } catch (err) {
    finish(err as Error);
  }
  await promise;
  return byteStreamOf(
    port,
    () => {
      const { promise: closePromise, resolve: done } = Promise.withResolvers<void>();
      port.close(() => done());
      return closePromise;
    },
    SERIAL_OPERATION_TIMEOUT_MS,
  );
}
