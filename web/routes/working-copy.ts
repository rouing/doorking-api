/**
 * @module web/routes/working-copy
 *
 * Gate settings, the working copy itself, preferences, History and deleting stored data.
 */
import fs from 'node:fs';
import * as dk from '../../index.ts';
import type { GatePrefs } from '../../src/types.ts';
import type { Modules } from '../modules.ts';
import { G, type Route, route, webOnly } from '../routing.ts';
import { logger } from '../../src/logging.ts';

/**
 * Working copy routes.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function workingCopyRoutes(modules: Modules): Route[] {
  const { effectiveRelayLabels, logged, prefsOf, serial, store } = modules.context;
  const { gateAlert } = modules.mail;
  const {
    commandRelays, gateSettings, logChange, pick, PREF_LABELS, revertEvent, same, savePrefs, saveSettings,
    sendFile, withHistory, workingFiles,
  } = modules.editing;
  const { forgetSnapRun, snapRunOf, snapshotWorkFor } = modules.snapshots;
  const { busy, dropQueuedSchedules, forgetJob, scheduleRunningFor } = modules.jobs;
  return [
    // Gate settings in the working copy (names.bin for Series-30, data1812.bin for 1812). PUT body: { <field key>: value, ... }.
    route('GET', `${G}/settings`, 'gate', ({ gate }) => gateSettings(gate)),
    route('PUT', `${G}/settings`, 'gate-editor', async ({ session, gate, body }) => {
      const cmd = await commandRelays(gate.phoneNumber, gate.systemFamily);
      const out = await withHistory(session, gate, { summary: 'Changed gate settings' },
        (ctx) => saveSettings(gate, body, cmd, ctx.tx));
      if (out[0] < 300) {
        const changed = ((out[1] as { changed?: string[] })?.changed || []).join(', ');
        await gateAlert(
          gate.phoneNumber,
          'Gate board settings changed',
          `${session.user} updated gate board settings${changed ? ` (${changed})` : ''}.`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
      }
      return out;
    }),

    // The working copy: status (with the conflicts to decide), reset to the gate (drops unsent changes), deciding a
    // conflict ({ kind: resident|card|setting, key, choice: mine|gate }), and file downloads (.bin / .map).
    route('GET', `${G}/working-copy`, 'gate', async ({ gate }) => [200, await dk.cacheStatus(store, gate.phoneNumber)]),
    route('DELETE', `${G}/working-copy`, 'gate-editor', ({ session, gate }) => withHistory(session, gate,
      { summary: 'Reset the working copy to the gate (unsent changes dropped)' }, async (ctx) => [200, await dk.resetCache(ctx.tx, gate.phoneNumber)])),
    route('POST', `${G}/working-copy/conflicts`, 'gate-editor', ({ session, gate, body }) => withHistory(session, gate,
      { summary: `${body.choice === 'gate' ? 'Took the gate\'s value' : 'Kept my change'} for a conflict (${String(body.kind)} ${String(body.key)})` },
      async (ctx) => [200, await dk.resolveConflict(ctx.tx, gate.phoneNumber, { kind: body.kind, key: body.key, choice: body.choice })])),
    route('GET', `${G}/files/:name`, 'gate-admin', ({ gate, params, reply }) => sendFile(reply, gate.phoneNumber, params.name)),

    // Gate-scoped local preferences (relay labels, Device Association, gate config, alert settings), keyed by phone number.
    route('GET', `${G}/prefs`, 'gate', async ({ gate }) => {
      const saved = await prefsOf(gate.phoneNumber);
      const relayLabels = gate.systemFamily === 'series1812'
        ? await effectiveRelayLabels(gate, { prefs: saved })
        : saved.relayLabels;
      return [200, { ...saved, ...(relayLabels !== undefined && { relayLabels }), alerts: dk.normalizeGateAlertSettings(saved.alerts) }];
    }),

    // Changing the area-code setting also converts the working copy; both are one history entry.
    route('PUT', `${G}/prefs`, 'gate-editor', ({ session, gate, body }) => serial(gate.phoneNumber, async () => {
      const saved = await prefsOf(gate.phoneNumber);
      const before = await workingFiles(gate.phoneNumber, gate.systemFamily);
      const was: Record<string, unknown> = { ...saved };
      const out = await savePrefs(gate, body, saved);
      if (out[0] < 300) {
        const savedOut = out[1] as GatePrefs;
        const merged: Record<string, unknown> = { ...savedOut };
        const keys = Object.keys(PREF_LABELS).filter((k) => !same(was[k], merged[k]));
        const prefs = keys.length ? { before: pick(was, keys), after: pick(merged, keys) } : null;
        const summary = `Changed ${keys.map((k) => PREF_LABELS[k]).join(', ') || PREF_LABELS.gateConfig}`;
        await logChange(session, gate, { summary }, before, prefs);
        if (keys.includes('gateConfig')) {
          await gateAlert(
            gate.phoneNumber,
            'Gate configuration changed',
            `${session.user} updated gate configuration.`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
        }
        const relayLabels = gate.systemFamily === 'series1812'
          ? await effectiveRelayLabels(gate, { prefs: savedOut })
          : savedOut.relayLabels;
        return [out[0], { ...savedOut, ...(relayLabels !== undefined && { relayLabels }), alerts: dk.normalizeGateAlertSettings(savedOut.alerts) }];
      }
      return out;
    })),

    // History: this gate's events (newest first) and minimal user summaries (never exposing private emails/phones to read-only callers).
    route('GET', `${G}/history`, 'gate', async ({ gate }) => [200, {
      events: await dk.listHistory(store, gate.phoneNumber),
      users: (await dk.gateUsers(store, gate.phoneNumber)).map(({ username, role, lastSignIn }) => ({ username, role, lastSignIn })),
    }]),
    route('POST', `${G}/history/:id/revert`, 'gate-editor', ({ session, gate, params }) => serial(gate.phoneNumber, () => revertEvent(session, gate, params.id))),

    // Point-in-time pull archive: list archived residents pulls, preview diff against working copy, or restore one.
    route('GET', `${G}/pull-archive`, 'gate', async ({ gate }) => [200, { pulls: await dk.listPullArchive(store, gate.phoneNumber) }]),
    route('GET', `${G}/pull-archive/:id/diff`, 'gate', async ({ gate, params }) => {
      const archived = await dk.readPullArchive(store, gate.phoneNumber, Number(params.id));
      if (!archived) return [404, { error: 'Archived pull not found' }];
      const adapter = dk.getFamilyAdapter(archived.systemFamily);
      const current = await workingFiles(gate.phoneNumber, archived.systemFamily);
      if (!current) return [409, { error: 'There is no working copy. Pull residents from the gate.' }];
      return [200, { pull: archived.entry, changes: adapter.directory.changeDetails(current, archived.files) }];
    }),
    route('POST', `${G}/pull-archive/:id/restore`, 'gate-editor', ({ session, gate, params }) => withHistory(session, gate,
      { summary: `Restored working copy from pull #${params.id}` }, async (ctx) => {
        const archived = await dk.readPullArchive(ctx.tx, gate.phoneNumber, Number(params.id));
        if (!archived) return [404, { error: 'Archived pull not found' }];
        const adapter = dk.getFamilyAdapter(archived.systemFamily);
        const work = await dk.readCacheFiles(ctx.tx, gate.phoneNumber);
        const base = dk.extractFiles(adapter, work, 'base');
        const built = adapter.directory.buildFiles(base, adapter.directory.decodeWorking(archived.files), { masterCode: gate.masterCode });
        const saved = await dk.writeCacheFiles(ctx.tx, gate.phoneNumber, built);
        ctx.afterFiles = built;
        if (archived.systemFamily === 'series30') ctx.after = dk.toBoardBuffers(built);
        return [200, { pull: archived.entry, status: await dk.cacheStatus(ctx.tx, gate.phoneNumber), ...saved }];
      })),

    // Deletes everything stored about the gate: its database rows (every user's gate-list entry, prefs, history,
    // schedules, camera settings, snapshot log, notes, transaction history) and its folder (pulled files, working
    // copy, camera pictures). Nothing on the gate changes. Body: { confirm: true }. Runs after the gate's queued edits,
    // and is refused while anything else works on the gate (its connection or a relay call on its DKS login, snapshots).
    webOnly(route('POST', `${G}/delete-data`, 'gate-admin', ({ session, gate, body }) => serial(gate.phoneNumber, async () => {
      if (body.confirm !== true) return [400, { error: 'Deleting the gate\'s data must be confirmed' }];
      const refused = busy(gate);
      if (refused) return refused;
      if (snapRunOf(gate.phoneNumber)?.state === 'running') return [409, { error: 'Stop the snapshot run first' }];
      if (snapshotWorkFor(gate.phoneNumber)) return [409, { error: 'Wait for the camera pictures to finish updating' }];
      if (scheduleRunningFor(gate.phoneNumber)) return [409, { error: 'Wait for the scheduled transfer to finish' }];
      dropQueuedSchedules(gate.phoneNumber);
      const prevGateSsoIds = (await dk.listGateSsoProviders(store, gate.phoneNumber)).map((p) => p.id);
      const removed = await dk.deleteGateData(store, gate.phoneNumber);
      await modules.auth.reloadSso();
      await modules.auth.reloadDomains();
      for (const id of prevGateSsoIds) modules.auth.ssoFlows.invalidate(id);
      forgetSnapRun(gate.phoneNumber);
      forgetJob(gate.phoneNumber);
      let files = '';
      try { fs.rmSync(gate.dir, { recursive: true, force: true }); } catch (err) { files = (err as Error).message; }
      logger('gates')[files ? 'warn' : 'info']`${session.user} deleted all stored data of gate ${gate.phoneNumber}: ${JSON.stringify(removed)}${files ? `; files not all deleted: ${files}` : ''}`;
      return [200, { removed, ...(files && { filesError: files }) }];
    }))),
  ];
}
