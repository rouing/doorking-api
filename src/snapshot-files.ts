/**
 * @module src/snapshot-files
 *
 * Snapshot file names shared by the server (camera-log.ts, cameras.ts) and the page (web/ui/camera/snapshots.ts); no Node imports.
 */
import type { CameraChannel, CameraSettings } from './types.ts';
import { pad2 } from './shared.ts';

export interface FrameJob {
  channel: number;
  off: number;
  file: string;
  video?: boolean;
}

/**
 * Seconds into the minute of n frames, evenly spread: 3 -> [0, 20, 40].
 *
 * @param count - `number` value.
 * @returns `number[]` result.
 */
export const frameOffsets = (count: number): number[] =>
  Array.from({ length: count }, (_, i) => Math.floor((i * 60) / count));

/**
 * A video's first-frame picture: ch<N>.mp4 -> ch<N>.jpg.
 *
 * @param file - File path or filename.
 * @returns `string` result.
 */
export const posterFile = (file: string): string => String(file).replace(/\.mp4$/, '.jpg');

/** Transaction event types that never get camera footage (Series-30 and Series-1812). */
export const NO_FOOTAGE_EVENTS = [
  'RS232',
  'Modem-to-Modem',
  'Modem',
  'Hold Begin',
  'Hold End',
  'APB Re-Sync',
  'APB Counter',
  'Network',
  'Relay Schedule',
  'RS485',
  'Ethernet',
  'LAN Down',
  'LAN Up',
  'DNS Unresolved',
  'DNS Resolved',
  'Email Queue',
];

const NO_FOOTAGE = new Set(NO_FOOTAGE_EVENTS);

/**
 * Whether camera footage applies to a transaction event (excludes data transfers, hold-open, and non-Admit System events).
 */
export const footageApplies = (transaction: { eventType?: string; access?: string }): boolean =>
  !NO_FOOTAGE.has(transaction.eventType || '') &&
  !(transaction.eventType === 'System' && transaction.access !== 'Admit');

/**
 * Filters configured camera channels to those mapped to any of the given relay(s).
 * - Empty `relays` or when no channel has `relays` configured: returns all `channels`.
 * - Channels with omitted/empty `relays` match every relay.
 * - When `relays` includes `null` (e.g. denied entry code with no relay), channels mapped to the entry relay
 *   are also included (relay 0 if any channel maps it, otherwise the lowest mapped relay); if no channel matches,
 *   falls back to all `channels`.
 *
 * @param channels - Configured camera channels.
 * @param relays - Set of relay numbers (or `null` when a transaction had no relay) triggered in a minute.
 * @returns Matching camera channels.
 */
export function channelsForRelays(
  channels: CameraChannel[],
  relays: Set<number | null>,
): CameraChannel[] {
  if (relays.size === 0 || channels.every((ch) => !ch.relays?.length)) return channels;
  const hasNull = relays.has(null);
  let entryRelay: number | null = null;
  if (hasNull) {
    if (channels.some((ch) => ch.relays?.includes(0))) {
      entryRelay = 0;
    }
    if (entryRelay === null) {
      const mappedRelays = channels.flatMap((ch) => ch.relays ?? []);
      entryRelay = mappedRelays.length > 0 ? Math.min(...mappedRelays) : null;
    }
  }
  const matched = channels.filter((ch) => {
    if (!ch.relays?.length) return true;
    if (ch.relays.some((r) => relays.has(r))) return true;
    return entryRelay !== null && ch.relays.includes(entryRelay);
  });
  if (!matched.length && hasNull) return channels;
  return matched;
}

/**
 * Each channel's frames for a minute: [{ channel, off, file, video }], off in seconds from the minute's start.
 * Frames after the minute (framesAfter) are at 60 + their offset, named ch<N>-a<SS>.jpg. Video mode: one
 * ch<N>.mp4 per channel from the minute's start.
 *
 * @param cfg - Configuration or settings object.
 * @param [channelSubset] - Optional subset of channels to generate jobs for (defaults to `cfg.channels`).
 * @returns `FrameJob[]` result.
 */
export const frameJobs = (
  cfg: Pick<CameraSettings, 'mode' | 'channels' | 'frames' | 'framesAfter'>,
  channelSubset: CameraChannel[] = cfg.channels,
): FrameJob[] =>
  cfg.mode === 'video'
    ? channelSubset.map(({ channel }) => ({
        channel,
        off: 0,
        file: `ch${channel}.mp4`,
        video: true,
      }))
    : channelSubset.flatMap(({ channel }) => [
        ...frameOffsets(cfg.frames).map((second) => ({
          channel,
          off: second,
          file: `ch${channel}-${pad2(second)}.jpg`,
        })),
        ...frameOffsets(cfg.framesAfter || 0).map((second) => ({
          channel,
          off: 60 + second,
          file: `ch${channel}-a${pad2(second)}.jpg`,
        })),
      ]);
