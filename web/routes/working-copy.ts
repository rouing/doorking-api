/**
 * @module web/routes/working-copy
 *
 * Gate settings, the working copy itself, preferences, History and deleting stored data.
 */
import fs from 'node:fs';
import * as dk from '../../index.ts';
import type { GatePrefs, GateTracker } from '../../src/types.ts';
import type { Modules } from '../modules.ts';
import { G, type Route, route, webOnly } from '../routing.ts';
import { logger } from '../../src/logging.ts';
import { RESET_SUMMARY, RESTORE_SUMMARY_PREFIX } from '../editing.ts';
import { REVERT_SEND_RUNNING_TEXT } from '../jobs.ts';
import { computePrefsRevision, parseExpectedRevision } from '../jobs/helpers.ts';

/**
 * The Tracker switches as the prefs replies give them: the remembered strike times belong to the server, which puts
 * them back itself.
 *
 * @param tracker - The stored Tracker prefs.
 * @returns The three switches.
 */
function trackerReply(tracker?: Partial<GateTracker>): Partial<GateTracker> | undefined {
  if (!tracker) return undefined;
  const { enabled, tracker1, tracker2 } = tracker;
  return { enabled, tracker1, tracker2 };
}

/**
 * Working copy routes.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function workingCopyRoutes(modules: Modules): Route[] {
  const { asGate, effectiveRelayLabels, GATE_CONFIG_KEYS, logged, prefsOf, serial, store } =
    modules.context;
  const { gateAlert } = modules.mail;
  const {
    gateSettings,
    logChange,
    pick,
    PREF_LABELS,
    revertEvent,
    same,
    savePrefs,
    saveSettings,
    sendFile,
    withHistory,
    workingFiles,
  } = modules.editing;
  const { forgetSnapRun, snapRunOf, snapshotWorkFor } = modules.snapshots;
  const { dropQueuedSchedules, forgetJob, holdUnlessSending, scheduleRunningFor, withGateDelete } =
    modules.jobs;
  /** The prefs as both prefs routes reply: Tracker as its switches, the effective relay labels, normalised alerts. */
  async function prefsReply(
    gate: { phoneNumber: string; systemFamily: dk.SystemFamily },
    prefs: GatePrefs,
  ): Promise<Record<string, unknown>> {
    const relayLabels = dk.getFamilyAdapter(gate.systemFamily).relays.labelsNeedWorkingFiles
      ? await effectiveRelayLabels(gate, { prefs })
      : prefs.relayLabels;
    const storedConfig = prefs.gateConfig;
    const gateConfig = storedConfig
      ? Object.fromEntries(
          GATE_CONFIG_KEYS.filter(
            (key) => Object.hasOwn(storedConfig, key) && storedConfig[key] !== undefined,
          ).map((key) => [key, storedConfig[key]]),
        )
      : undefined;
    const publicPrefs = { ...prefs };
    delete publicPrefs.trackerUnsent;
    return {
      ...publicPrefs,
      ...(gateConfig && { gateConfig }),
      ...(prefs.tracker && { tracker: trackerReply(prefs.tracker) }),
      ...(relayLabels !== undefined && { relayLabels }),
      alerts: dk.normalizeGateAlertSettings(prefs.alerts),
      revision: computePrefsRevision(store.key, prefs),
    };
  }
  return [
    // Gate settings in the working copy (names.bin for Series-30, data1812.bin for 1812). PUT body: { <field key>: value, ... }.
    route('GET', `${G}/settings`, 'gate', ({ gate }) => gateSettings(gate)),
    route('PUT', `${G}/settings`, 'gate-editor', async ({ session, gate, body }) => {
      const { expectedRevision: rawExpectedRevision, ...settingChanges } = body;
      const expectedRevision = parseExpectedRevision(rawExpectedRevision);
      const out = await withHistory(session, gate, { summary: 'Changed gate settings' }, (ctx) =>
        saveSettings(gate, settingChanges, undefined, ctx.tx, { expectedRevision }),
      );
      if (out[0] === 200) {
        const changedNames = out[1].changed.map((item) => item.name).join(', ');
        await gateAlert(
          gate.phoneNumber,
          'Gate board settings changed',
          `${session.user} updated gate board settings${changedNames ? ` (${changedNames})` : ''}.`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
      }
      return out;
    }),

    // The working copy: status (with the conflicts to decide), reset to the gate (drops unsent changes; refused while a
    // send of the gate is prepared or runs), deciding a conflict ({ kind: resident|card|setting, key, choice: mine|gate }),
    // and file downloads (.bin / .map).
    route('GET', `${G}/working-copy`, 'gate', async ({ gate }) => [
      200,
      await dk.cacheStatus(store, gate.phoneNumber),
    ]),
    route('DELETE', `${G}/working-copy`, 'gate-editor', ({ session, gate }) =>
      withHistory(
        session,
        gate,
        { summary: RESET_SUMMARY, what: 'reset' },
        async (ctx) => [200, await dk.resetCache(ctx.tx, gate.phoneNumber)],
        () => holdUnlessSending(gate),
      ),
    ),
    route('POST', `${G}/working-copy/conflicts`, 'gate-editor', ({ session, gate, body }) => {
      const kind = dk.bodyText(body.kind, 'kind');
      const historyEntry = { summary: '' };
      return withHistory(session, gate, historyEntry, async (ctx) => {
        const result = await dk.resolveConflict(ctx.tx, gate.phoneNumber, {
          kind,
          key: body.key,
          choice: body.choice,
        });
        const key = dk.bodyText(body.key, 'key');
        historyEntry.summary = `${body.choice === 'gate' ? "Took the gate's value" : 'Kept my change'} for a conflict (${kind} ${key})`;
        return [200, result];
      });
    }),
    route('GET', `${G}/files/:name`, 'gate-admin', ({ gate, params, reply }) =>
      sendFile(reply, gate.phoneNumber, params.name),
    ),

    // Gate-scoped local preferences (relay labels, Device Association, gate config, alert settings), keyed by phone number.
    route('GET', `${G}/prefs`, 'gate', async ({ gate }) => [
      200,
      await prefsReply(gate, await prefsOf(gate.phoneNumber)),
    ]),

    // Changing the area-code setting also converts the working copy; both are one history entry.
    route('PUT', `${G}/prefs`, 'gate-editor', ({ session, gate, body }) =>
      serial(gate.phoneNumber, async () => {
        const { expectedRevision: rawExpectedRevision, ...prefBody } = body;
        const expectedRevision = parseExpectedRevision(rawExpectedRevision);
        const afterCommit: (() => void)[] = [];
        const result = await dk.transaction(store, async (tx) => {
          const phoneKey = dk.phoneDigits(gate.phoneNumber);
          // Lock the gate row so concurrent first-time prefs saves (no prefs row yet) and Tracker writes serialize.
          await dk.one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE', [
            phoneKey,
          ]);
          const lockedRec = await dk.getGate(tx, gate.phoneNumber);
          if (!lockedRec) throw dk.httpError('Gate not found', 404);
          const liveGate = asGate(lockedRec, gate.role, gate.actor);
          const savedRow = await dk.one<{ data: GatePrefs }>(
            tx,
            'SELECT data FROM prefs WHERE phone = $1 FOR UPDATE',
            [phoneKey],
          );
          const saved: GatePrefs = savedRow ? savedRow.data : {};
          const before = await workingFiles(liveGate.phoneNumber, liveGate.systemFamily, tx);
          const was: Record<string, unknown> = { ...saved };
          const out = await savePrefs(liveGate, prefBody, saved, tx, { expectedRevision });
          const savedOut = out[1] as GatePrefs;
          const merged: Record<string, unknown> = { ...savedOut };
          const keys = Object.keys(PREF_LABELS).filter((k) => !same(was[k], merged[k]));
          const prefs = keys.length ? { before: pick(was, keys), after: pick(merged, keys) } : null;
          const summary = `Changed ${keys.map((k) => PREF_LABELS[k]).join(', ') || PREF_LABELS.gateConfig}`;
          await logChange(session, gate, { summary }, before, prefs, undefined, tx, {
            deferLog: (fn) => afterCommit.push(fn),
          });
          return { out, keys, savedOut };
        });
        for (const fn of afterCommit) fn();
        if (result.keys.includes('gateConfig')) {
          await gateAlert(
            gate.phoneNumber,
            'Gate configuration changed',
            `${session.user} updated gate configuration.`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
        }
        return [result.out[0], await prefsReply(gate, result.savedOut)];
      }),
    ),

    // History: this gate's events (newest first) and minimal user summaries (never exposing private emails/phones to read-only callers).
    route('GET', `${G}/history`, 'gate', async ({ gate }) => [
      200,
      {
        events: await dk.listHistory(store, gate.phoneNumber),
        users: (await dk.gateUsers(store, gate.phoneNumber)).map(
          ({ username, role, lastSignIn }) => ({ username, role, lastSignIn }),
        ),
      },
    ]),
    // A revert that replaces the working copy as a whole is refused while a send of the gate is prepared or runs.
    route('POST', `${G}/history/:id/revert`, 'gate-editor', ({ session, gate, params }) =>
      serial(gate.phoneNumber, () =>
        revertEvent(session, gate, params.id, () =>
          holdUnlessSending(gate, REVERT_SEND_RUNNING_TEXT),
        ),
      ),
    ),

    // Point-in-time pull archive: list archived residents pulls, preview diff against working copy, or restore one (refused
    // while a send of the gate is prepared or runs).
    route('GET', `${G}/pull-archive`, 'gate', async ({ gate }) => [
      200,
      { pulls: await dk.listPullArchive(store, gate.phoneNumber) },
    ]),
    route('GET', `${G}/pull-archive/:id/diff`, 'gate', async ({ gate, params }) => {
      const archived = await dk.readPullArchive(
        store,
        gate.phoneNumber,
        dk.paramInt(params.id, 'id', { min: 1 }),
      );
      if (!archived) return [404, { error: 'Archived pull not found' }];
      const adapter = dk.getFamilyAdapter(archived.systemFamily);
      const current = await workingFiles(gate.phoneNumber, archived.systemFamily);
      if (!current)
        return [409, { error: 'There is no working copy. Pull residents from the gate.' }];
      return [
        200,
        {
          pull: archived.entry,
          changes: adapter.directory.changeDetails(
            current.files,
            current.mode,
            archived.files,
            archived.mode,
          ),
        },
      ];
    }),
    route('POST', `${G}/pull-archive/:id/restore`, 'gate-editor', ({ session, gate, params }) =>
      withHistory(
        session,
        gate,
        { summary: `${RESTORE_SUMMARY_PREFIX}${params.id}`, what: 'restore' },
        async (ctx) => {
          const archived = await dk.readPullArchive(
            ctx.tx,
            gate.phoneNumber,
            dk.paramInt(params.id, 'id', { min: 1 }),
          );
          if (!archived) return [404, { error: 'Archived pull not found' }];
          const adapter = dk.getFamilyAdapter(archived.systemFamily);
          const work = await dk.readCacheFiles(ctx.tx, gate.phoneNumber);
          const base = dk.extractFiles(adapter, work, 'base');
          // An archived pull with no recorded mode is read as detected; the working copy gets the mode of the rebuilt state.
          const state = adapter.directory.decodeWorking(archived.files, archived.mode);
          const built = adapter.directory.buildFiles(
            base,
            dk.extractMode(adapter, work, 'base'),
            state,
            { masterCode: gate.masterCode },
          );
          const saved = await dk.writeCacheFiles(
            ctx.tx,
            gate.phoneNumber,
            built,
            state.areaCodeMode,
          );
          ctx.afterFiles = built;
          ctx.afterMode = state.areaCodeMode;
          return [
            200,
            {
              pull: archived.entry,
              status: await dk.cacheStatus(ctx.tx, gate.phoneNumber),
              ...saved,
            },
          ];
        },
        () => holdUnlessSending(gate),
      ),
    ),

    // Deletes everything stored about the gate: its database rows (every user's gate-list entry, prefs, history,
    // schedules, camera settings, snapshot log, notes, transaction history) and its folder (pulled files, working
    // copy, camera pictures). Nothing on the gate changes. Body: { confirm: true }. Runs after the gate's queued edits,
    // and is refused while anything else works on the gate (its connection or a relay call on its DKS login, snapshots).
    webOnly(
      route('POST', `${G}/delete-data`, 'gate-admin', ({ session, gate, body }) =>
        serial(gate.phoneNumber, async () => {
          if (body.confirm !== true)
            return [400, { error: "Deleting the gate's data must be confirmed" }];
          const ownedBridges = await dk.listGateBridgeDevices(store, gate.phoneNumber);
          return withGateDelete(
            gate,
            async () => {
              if (snapRunOf(gate.phoneNumber)?.state === 'running')
                return [409, { error: 'Stop the snapshot run first' }];
              if (snapshotWorkFor(gate.phoneNumber))
                return [409, { error: 'Wait for the camera pictures to finish updating' }];
              if (scheduleRunningFor(gate.phoneNumber))
                return [409, { error: 'Wait for the scheduled transfer to finish' }];
              dropQueuedSchedules(gate.phoneNumber);
              // Re-query inside the deleting guard so a bridge assigned between the outer read and lock acquisition is still disconnected.
              const bridgesToDrop = await dk.listGateBridgeDevices(store, gate.phoneNumber);
              const prevGateSsoIds = (await dk.listGateSsoProviders(store, gate.phoneNumber)).map(
                (p) => p.id,
              );
              const removed = await dk.deleteGateData(store, gate.phoneNumber);
              // The gate's rows (and the bridges it owns, `bridge_devices.gate_phone ... ON DELETE CASCADE`) are gone; drop the live sockets.
              for (const bridge of bridgesToDrop)
                modules.bridges.disconnectLive(
                  bridge.id,
                  dk.BRIDGE_CLOSE_CODES.NORMAL,
                  'forgotten',
                );
              await modules.auth.reloadSso();
              await modules.auth.reloadDomains();
              for (const id of prevGateSsoIds) modules.auth.ssoFlows.invalidate(id);
              forgetSnapRun(gate.phoneNumber);
              forgetJob(gate.phoneNumber);
              let files = '';
              try {
                fs.rmSync(gate.dir, { recursive: true, force: true });
              } catch (err) {
                files = (err as Error).message;
              }
              logger('gates')[
                files ? 'warn' : 'info'
              ]`${session.user} deleted all stored data of gate ${gate.phoneNumber}: ${JSON.stringify(removed)}${files ? `; files not all deleted: ${files}` : ''}`;
              return [200, { removed, ...(files && { filesError: files }) }];
            },
            ownedBridges.map((bridge) => bridge.id),
          );
        }),
      ),
    ),
  ];
}
