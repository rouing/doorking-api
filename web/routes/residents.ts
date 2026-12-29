/**
 * @module web/routes/residents
 *
 * Residents and vendors in the working copy: single CRUD, bulk actions, and CSV import with dry-run preview.
 */
import { z } from 'zod';
import * as dk from '../../index.ts';
import type { Gate, Session } from '../context.ts';
import type { Modules } from '../modules.ts';
import { G, parseInput, type Route, route, webOnly } from '../routing.ts';

const MAX_BULK = 500;
const MAX_SUGGEST_CODES = 100;

function sanitizeResidentIntFields(body: Record<string, unknown>): void {
  if (body.slotIndex !== undefined && body.slotIndex !== null) {
    dk.bodyInt(body.slotIndex, 'slotIndex', { min: 0, max: 99 });
  }
  if (body.timeZones === null) {
    delete body.timeZones;
  } else if (body.timeZones !== undefined) {
    if (!Array.isArray(body.timeZones)) {
      throw dk.httpError('timeZones must be an array of integers 0..6', 400);
    }
    for (const tz of body.timeZones) {
      dk.bodyInt(tz, 'timeZones', {
        min: 0,
        max: 6,
        message: 'Time zone entries must be integers 0..6.',
      });
    }
  }
  if (body.securityLevel === null) {
    delete body.securityLevel;
  } else if (body.securityLevel !== undefined) {
    dk.bodyInt(body.securityLevel, 'securityLevel', {
      min: 0,
      max: 30,
      message: 'Security level must be 0-30',
    });
  }
  if (body.elevatorRef === null) {
    delete body.elevatorRef;
  } else if (body.elevatorRef !== undefined) {
    dk.bodyInt(body.elevatorRef, 'elevatorRef', {
      min: 0,
      max: 8,
      message: 'Elevator reference must be 1-8',
    });
  }
  if (body.floor !== undefined && body.floor !== null && body.floor !== '') {
    dk.bodyInt(body.floor, 'floor', {
      min: 1,
      max: 64,
      message: 'Floor must be 1-64 or blank',
    });
  }
}

/**
 * Residents routes (`GET/POST/PUT/DELETE /residents`, `/residents/suggest-code`, `/directory-codes`, `/dir-digits`, `/residents/bulk`, `/residents/import`).
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function residentsRoutes(modules: Modules): Route[] {
  const { baseCapsOf, capsOf, config, logged, prefsOf, store } = modules.context;
  const {
    applyFilesToCache,
    applyToCache,
    dropNote,
    editOpts,
    editResidentInCache,
    editorResidents,
    profileEditRefusal,
    refuseProfileEdit,
    saveNote,
    sendInstructionsPdf,
    withHistory,
    workingFiles,
  } = modules.editing;
  const { notifyResidentCodeChanged, sendResidentInvite, sendShareInviteEmail } = modules.mail;
  const inviteActorOf = (session: Session): dk.InviteActor =>
    session.apiKey
      ? { kind: 'api_key', apiKeyId: session.apiKey.id, label: session.user }
      : { kind: 'user', username: session.user };
  const actorIsServerAdminOf = async (session: Session): Promise<boolean> =>
    !session.apiKey && Boolean((await dk.getUser(store, session.user))?.isServerAdmin);

  async function prelockPortalSlots(
    tx: dk.Store,
    phone: string,
    codes: readonly string[] | 'all',
  ): Promise<Array<{ code: string; username: string | null }>> {
    const phoneKey = dk.phoneDigits(phone);
    await dk.one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE', [phoneKey]);
    if (codes !== 'all') {
      const keys = [...new Set(codes.map((c) => dk.noteKey(c)).filter(Boolean))].sort();
      if (!keys.length) return [];
      const rows = await dk.all<{ code: string; username: string | null }>(
        tx,
        'SELECT code, username FROM resident_portal WHERE phone = $1 AND code = ANY($2::text[]) ORDER BY code FOR UPDATE',
        [phoneKey, keys],
      );
      const users = [
        ...new Set(rows.map((r) => r.username).filter((u): u is string => Boolean(u))),
      ].sort();
      for (const username of users) {
        await dk.one(tx, 'SELECT username FROM users WHERE username = $1 FOR UPDATE', [username]);
      }
      return rows;
    }
    const rows = await dk.all<{ code: string; username: string | null }>(
      tx,
      'SELECT code, username FROM resident_portal WHERE phone = $1 ORDER BY code FOR UPDATE',
      [phoneKey],
    );
    const users = [
      ...new Set(rows.map((r) => r.username).filter((u): u is string => Boolean(u))),
    ].sort();
    for (const username of users) {
      await dk.one(tx, 'SELECT username FROM users WHERE username = $1 FOR UPDATE', [username]);
    }
    return rows;
  }

  /** Reads the gate's directory-code digit count from SQL without rebuilding `.bin` files. */
  async function workingDirDigitsOf(phone: string): Promise<number> {
    let digits = await dk.workingDirDigits(store, phone);
    if (digits === null) {
      await dk.ensureCache(store, phone);
      digits = await dk.workingDirDigits(store, phone);
    }
    if (digits === null)
      throw dk.httpError(
        'names.bin is not in the working copy. Pull residents from the gate.',
        404,
      );
    return digits;
  }

  /** Syncs a resident's email / Resident Portal toggle inside an active edit transaction (`A4-02`). */
  async function syncPortalInTx(
    tx: dk.Store,
    phone: string,
    code: string,
    body: Record<string, unknown>,
    actor: dk.InviteActor,
    actorIsServerAdmin: boolean,
  ): Promise<dk.SyncResidentPortalResult | null> {
    if (body.email === undefined && body.portalEnabled === undefined) return null;
    return dk.syncResidentPortal(tx, {
      phone,
      code,
      ...(body.email !== undefined && { email: body.email }),
      ...(body.portalEnabled !== undefined && { enabled: body.portalEnabled === true }),
      actor,
      actorIsServerAdmin,
    });
  }

  /** Dispatches invite, bound-access, or share-invite email strictly after transaction commit (`A4-02`). */
  async function sendPortalEmail(
    phone: string,
    code: string,
    synced: dk.SyncResidentPortalResult,
    actorLabel: string,
  ) {
    let emailError = '';
    try {
      if (synced.inviteUsername) await sendResidentInvite(synced.inviteUsername, phone, code);
      else if (synced.shareInvite) {
        await sendShareInviteEmail(
          synced.shareInvite.targetUsername,
          actorLabel,
          phone,
          synced.shareInvite.role,
          synced.shareInvite.portalCode,
        );
      }
    } catch (err) {
      emailError = (err as Error).message;
    }
    return { ...synced, ...(emailError && { emailError }) };
  }

  // Canonicalizes a `:code` route parameter through the gate's family adapter (`strict: false` returns null on invalid syntax).
  function resolveCode(
    gate: { phoneNumber: string; systemFamily: dk.SystemFamily },
    rawCode: string,
    strict: true,
  ): Promise<string>;
  function resolveCode(
    gate: { phoneNumber: string; systemFamily: dk.SystemFamily },
    rawCode: string,
    strict: false,
  ): Promise<string | null>;
  async function resolveCode(
    gate: { phoneNumber: string; systemFamily: dk.SystemFamily },
    rawCode: string,
    strict: boolean,
  ): Promise<string | null> {
    const { directory } = dk.getFamilyAdapter(gate.systemFamily);
    const dirDigits = directory.needsWorkingDirDigits
      ? await workingDirDigitsOf(gate.phoneNumber)
      : null;
    return directory.canonicalCode(rawCode, { dirDigits, strict });
  }

  const checkImportProfileRefusal =
    (gate: Gate) =>
    (before: dk.BoardBuffers, after: dk.BoardBuffers, fields: Record<string, unknown>) =>
      profileEditRefusal(gate, before, after, fields);

  return [
    // Residents/vendors in the working copy, keyed by directory code.
    route('GET', `${G}/residents`, 'gate', ({ gate }) => editorResidents(gate)),

    // Suggests one or more non-weak, non-colliding entry codes for this gate's family (4 digits Series-30/4E, 5 digits 1812).
    route('GET', `${G}/residents/suggest-code`, 'gate', async ({ gate, req }) => {
      const query = req.query as Record<string, unknown>;
      const count = dk.queryInt(query.count, 'count', {
        fallback: 1,
        min: 1,
        max: MAX_SUGGEST_CODES,
        message: `count must be a whole number from 1 to ${MAX_SUGGEST_CODES}`,
      });
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const working = await workingFiles(gate.phoneNumber, gate.systemFamily);
      const rows = working
        ? adapter.directory.parseDirectory(working.files, working.mode).rows
        : [];
      const taken = new Set<string>();
      for (const row of rows) {
        if (row.entryCode) taken.add(row.entryCode);
        if (row.directoryCode) taken.add(row.directoryCode);
        if (row.devType === 'access_code' && row.deviceNumber) taken.add(row.deviceNumber);
      }
      const codes: string[] = [];
      for (let i = 0; i < count; i++) {
        const next = adapter.directory.generateEntryCode(taken, working?.files);
        taken.add(next);
        codes.push(next);
      }
      return [200, { code: codes[0], codes, digits: adapter.directory.entryCodeDigits }];
    }),

    // Generates a filled copy of docs/ResidentInstructions.pdf for a resident (download & print).
    route('POST', `${G}/residents/instructions.pdf`, 'gate', async ({ gate, body, reply }) => {
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const maxCodeLen = adapter.directory.maxEntryCodeLength;
      const prefs = await prefsOf(gate.phoneNumber);
      const adminPhone =
        body.adminPhone !== undefined
          ? dk.bodyText(body.adminPhone, 'adminPhone').trim().slice(0, 30)
          : prefs.adminPhone || '';
      if (
        body.saveAdminPhone === true &&
        gate.role !== 'readonly' &&
        adminPhone !== (prefs.adminPhone || '')
      ) {
        await dk.setPrefs(store, gate.phoneNumber, { adminPhone });
      }
      let grantAccessDigit = dk
        .bodyText(body.grantAccessDigit, 'grantAccessDigit')
        .trim()
        .slice(0, 4);
      if (!grantAccessDigit) {
        try {
          const cache = await dk.readCacheFiles(store, gate.phoneNumber);
          grantAccessDigit = adapter.directory.grantAccessDigit(
            dk.extractFiles(adapter, cache, 'data'),
          );
        } catch {
          grantAccessDigit = adapter.directory.grantAccessDigit();
        }
      }
      const rawCode = dk.bodyText(body.directoryCode, 'directoryCode').trim().slice(0, 8);
      let residentName = dk.bodyText(body.residentName, 'residentName').trim().slice(0, 30);
      let directoryCode = rawCode;
      let entryCode = dk
        .bodyText(body.entryCode, 'entryCode')
        .replace(/\D/g, '')
        .slice(0, maxCodeLen);
      if (rawCode && (!residentName || body.entryCode === undefined)) {
        try {
          const [, list] = await editorResidents(gate);
          const wanted = dk.noteKey(rawCode);
          const match = list.rows?.find((r) => dk.noteKey(r.directoryCode) === wanted);
          if (match) {
            directoryCode = match.directoryCode;
            if (!residentName)
              residentName = String(match.name ?? '')
                .trim()
                .slice(0, 30);
            if (body.entryCode === undefined)
              entryCode = String(match.entryCode ?? '')
                .replace(/\D/g, '')
                .slice(0, maxCodeLen);
          }
        } catch {
          /* fall through with provided fields */
        }
      }
      return sendInstructionsPdf(reply, {
        residentName,
        directoryCode,
        entryCode,
        adminPhone,
        grantAccessDigit,
      });
    }),

    route('POST', `${G}/residents`, 'gate-editor', async ({ session, gate, body }) => {
      sanitizeResidentIntFields(body);
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const { previewSummary, error } = adapter.directory.validateCreateBody(body);
      if (error) return [400, { error }];
      const opts = await editOpts(gate);
      const actor = inviteActorOf(session);
      const actorIsServerAdmin = await actorIsServerAdminOf(session);
      let createdCode = '';
      let portalEligible = false;
      let portalSynced: dk.SyncResidentPortalResult | null = null;
      const historyEntry = { summary: previewSummary };
      const out = await withHistory(session, gate, historyEntry, async (ctx) => {
        let profileFields: Record<string, unknown> = {};
        const [, saved] = await applyFilesToCache(
          gate.phoneNumber,
          gate.systemFamily,
          (files, mode) => {
            const created = adapter.directory.createResident(files, mode, body, opts);
            createdCode = created.createdCode;
            portalEligible = created.portalEligible;
            historyEntry.summary = created.summary;
            profileFields = created.profileFields;
            return { files: created.files, mode: created.mode };
          },
          ctx,
        );
        refuseProfileEdit(gate, ctx, profileFields);
        if (portalEligible && createdCode) {
          portalSynced = await syncPortalInTx(
            ctx.tx,
            gate.phoneNumber,
            createdCode,
            body,
            actor,
            actorIsServerAdmin,
          );
        }
        return [201, { ...saved, ...(createdCode && { directoryCode: createdCode }) }];
      });
      if (out[0] < 300 && portalSynced && createdCode) {
        const portal = await sendPortalEmail(
          gate.phoneNumber,
          createdCode,
          portalSynced,
          session.user,
        );
        return [out[0], { ...(out[1] as object), portal }];
      }
      return out;
    }),

    // Bulk action on selected directory codes in one History entry and one tidyBoard pass.
    // Body: { action: 'setSecurityLevel' | 'delete' | 'removeCode', codes: string[], securityLevel?: number }.
    route('POST', `${G}/residents/bulk`, 'gate-editor', async ({ session, gate, body }) => {
      const parsed = parseInput(
        z.object({
          action: z.enum(['setSecurityLevel', 'delete', 'removeCode'], {
            message: 'action must be setSecurityLevel, delete or removeCode',
          }),
          codes: z
            .array(z.unknown(), {
              message: `codes must be a list of 1-${MAX_BULK} directory codes`,
            })
            .min(1, `codes must be a list of 1-${MAX_BULK} directory codes`)
            .max(MAX_BULK, `codes must be a list of 1-${MAX_BULK} directory codes`),
          securityLevel: z.unknown().optional(),
        }),
        body,
      );
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const action: dk.DirectoryBulkAction = parsed.action;
      if (action === 'setSecurityLevel' && !baseCapsOf(gate).supportsSecurityLevels) {
        return [409, { error: dk.profileUnsupportedMessage(gate, 'supportsSecurityLevels') }];
      }
      const level =
        action === 'setSecurityLevel'
          ? dk.bodyInt(parsed.securityLevel, 'securityLevel', {
              min: 0,
              max: 30,
              message: 'securityLevel must be a whole number from 0 to 30',
            })
          : undefined;
      const opts = await editOpts(gate);
      const actor = inviteActorOf(session);
      const actorIsServerAdmin = await actorIsServerAdminOf(session);
      const historyEntry = { summary: `Bulk ${action}` };
      return withHistory(session, gate, historyEntry, async (ctx) => {
        if (action === 'delete' || action === 'removeCode') {
          const requestedCodes = parsed.codes
            .map((raw) => (typeof raw === 'string' || typeof raw === 'number' ? String(raw) : ''))
            .filter(Boolean);
          await prelockPortalSlots(ctx.tx, gate.phoneNumber, requestedCodes);
        }
        let codes: string[] = [];
        let profileFields: Record<string, unknown> | undefined;
        const [, saved] = await applyFilesToCache(
          gate.phoneNumber,
          gate.systemFamily,
          (files, mode) => {
            const result = adapter.directory.bulkResidents(files, mode, action, parsed.codes, {
              securityLevel: level,
              editOpts: opts,
            });
            codes = result.codes;
            historyEntry.summary = result.summary;
            profileFields = result.profileFields;
            return { files: result.files, mode: result.mode };
          },
          ctx,
        );
        if (profileFields) refuseProfileEdit(gate, ctx, profileFields);
        const out: [number, unknown] = [200, { action, count: codes.length, ...saved }];
        if (action === 'delete' || action === 'removeCode') {
          for (const code of codes) {
            await dropNote(session, gate, code, out, ctx.tx);
            await dk.syncResidentPortal(ctx.tx, {
              phone: gate.phoneNumber,
              code,
              actor,
              actorIsServerAdmin,
              remove: true,
            });
          }
        }
        return out;
      });
    }),

    // Bulk CSV / JSON import of residents/vendors: { rows: [...], dryRun?: boolean }.
    // dryRun previews added/updated/errors and From -> To changes without saving anything.
    route(
      'POST',
      `${G}/residents/import`,
      'gate-editor',
      async ({ session, gate, body }) => {
        const { rows, dryRun } = parseInput(
          z.object({
            rows: z
              .array(z.unknown(), { message: `rows must be a list of 1-${MAX_BULK} entries` })
              .min(1, `rows must be a list of 1-${MAX_BULK} entries`)
              .max(MAX_BULK, `rows must be a list of 1-${MAX_BULK} entries`),
            dryRun: z.boolean().optional(),
          }),
          body,
        );
        const adapter = dk.getFamilyAdapter(gate.systemFamily);
        const opts = await editOpts(gate);
        const importOpts = { editOpts: opts, checkProfileRefusal: checkImportProfileRefusal(gate) };
        if (dryRun === true) {
          const before = await workingFiles(gate.phoneNumber, gate.systemFamily);
          if (!before)
            return [404, { error: 'There is no working copy. Pull residents from the gate.' }];
          const {
            files: simulated,
            mode: simMode,
            added,
            updated,
            errors,
          } = adapter.directory.importResidents(before.files, before.mode, rows, importOpts);
          return [
            200,
            {
              dryRun: true,
              added,
              updated,
              errors,
              changes: adapter.directory.changeDetails(
                before.files,
                before.mode,
                simulated,
                simMode,
              ),
            },
          ];
        }
        return withHistory(
          session,
          gate,
          { summary: `Imported ${rows.length} entries` },
          async (ctx) => {
            if (!ctx.beforeFiles)
              return [404, { error: 'There is no working copy. Pull residents from the gate.' }];
            const result = adapter.directory.importResidents(
              ctx.beforeFiles,
              ctx.beforeMode,
              rows,
              importOpts,
            );
            if (result.errors.length) {
              return [
                400,
                {
                  error: `Import has ${result.errors.length} error(s); fix them before applying`,
                  errors: result.errors,
                },
              ];
            }
            const [, saved] = await applyFilesToCache(
              gate.phoneNumber,
              gate.systemFamily,
              () => ({ files: result.files, mode: result.mode }),
              ctx,
            );
            for (const [code, note] of result.notesToSave)
              await saveNote(session, gate, code, note, '', ctx.tx);
            return [200, { added: result.added, updated: result.updated, ...saved }];
          },
        );
      },
      { bodyLimit: 256 * 1024 },
    ),

    route('GET', `${G}/residents/:code`, 'gate', async ({ gate, params }) => {
      const [, list] = await editorResidents(gate);
      const want = dk
        .getFamilyAdapter(gate.systemFamily)
        .directory.canonicalCode(params.code, { dirDigits: list.dirDigits, strict: false });
      const row = want ? list.rows.find((resident) => resident.directoryCode === want) : undefined;
      return row ? [200, row] : [404, { error: 'Directory code not found' }];
    }),

    route('PUT', `${G}/residents/:code`, 'gate-editor', async ({ session, gate, params, body }) => {
      sanitizeResidentIntFields(body);
      if (body.email !== undefined) dk.checkEmail(body.email);
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const opts = await editOpts(gate);
      const actor = inviteActorOf(session);
      const actorIsServerAdmin = await actorIsServerAdminOf(session);
      let wantCode = params.code;
      let prevEntryCode = '';
      let afterEntryCode = '';
      let sawAfterRow = false;
      let portalSynced: dk.SyncResidentPortalResult | null = null;
      const out = await withHistory(
        session,
        gate,
        { summary: `Edited directory code ${params.code}` },
        async (ctx) => {
          adapter.directory.validateUpdateBody(body);
          if (ctx.beforeFiles) {
            const prev = adapter.directory.matchResidentRow(
              ctx.beforeFiles,
              ctx.beforeMode,
              params.code,
            );
            wantCode = prev.code;
            prevEntryCode = prev.row?.entryCode ?? '';
          }
          const {
            email: _email,
            portalEnabled: _portal,
            slotIndex: _slotIndex,
            directoryCode: _directoryCode,
            ...fields
          } = body;
          const reply = await editResidentInCache(gate.phoneNumber, wantCode, fields, opts, ctx);
          refuseProfileEdit(gate, ctx, fields);
          if (reply[0] < 300 && ctx.afterFiles) {
            const after = adapter.directory.matchResidentRow(
              ctx.afterFiles,
              ctx.afterMode ?? null,
              params.code,
            );
            wantCode = after.code;
            if (after.row) {
              sawAfterRow = true;
              afterEntryCode = after.row.entryCode;
            }
            portalSynced = await syncPortalInTx(
              ctx.tx,
              gate.phoneNumber,
              wantCode,
              body,
              actor,
              actorIsServerAdmin,
            );
          }
          return reply;
        },
      );
      if (out[0] < 300) {
        const portal = portalSynced
          ? await sendPortalEmail(gate.phoneNumber, wantCode, portalSynced, session.user)
          : null;
        if (sawAfterRow && afterEntryCode !== prevEntryCode) {
          const nextSend = await dk.nextScheduledSend(store, gate.phoneNumber, {
            enable1812Writes: config.dks.enable1812Writes,
          });
          await notifyResidentCodeChanged(gate.phoneNumber, wantCode, {
            synced: false,
            nextScheduledSend: nextSend,
          }).catch(logged('gates', `Gate ${gate.phoneNumber}: resident code-change notice failed`));
        }
        if (portal) return [out[0], { ...(out[1] as object), portal }];
      }
      return out;
    }),

    // Resends a Resident Portal invitation email for an invited resident unit.
    webOnly(
      route(
        'POST',
        `${G}/residents/:code/resend-invite`,
        'gate-editor',
        async ({ gate, params }) => {
          const code = await resolveCode(gate, params.code, true);
          const portal = await dk.getResidentPortal(store, gate.phoneNumber, code);
          if (!portal || !portal.enabled || !portal.username || !portal.invited) {
            return [404, { error: 'No pending Resident Portal invitation for this unit.' }];
          }
          await sendResidentInvite(portal.username, gate.phoneNumber, code);
          return [200, { ok: true }];
        },
      ),
    ),

    // What History recorded for a directory code, newest first: { changes: [EntryChange] }.
    route('GET', `${G}/residents/:code/history`, 'gate', async ({ gate, params }) => {
      const want = await resolveCode(gate, params.code, false);
      return [200, { changes: want ? await dk.entryHistory(store, gate.phoneNumber, want) : [] }];
    }),

    // The local note of a directory code (never sent to the gate). Body: { note } (blank clears it).
    route(
      'PUT',
      `${G}/residents/:code/note`,
      'gate-editor',
      async ({ session, gate, params, body }) => {
        const want = await resolveCode(gate, params.code, true);
        if (!(await dk.getResidentCredentials(store, gate.phoneNumber, want)))
          return [404, { error: 'Directory code not found' }];
        return [200, { note: await saveNote(session, gate, want, body.note) }];
      },
    ),

    // Blanks the slot (the code stays on the gate as an empty unit). The code may be sent without its leading zeros.
    route('DELETE', `${G}/residents/:code`, 'gate-editor', async ({ session, gate, params }) => {
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const code = await resolveCode(gate, params.code, true);
      const actor = inviteActorOf(session);
      const actorIsServerAdmin = await actorIsServerAdminOf(session);
      return withHistory(
        session,
        gate,
        { summary: `Deleted the entry at directory code ${code}` },
        async (ctx) => {
          await prelockPortalSlots(ctx.tx, gate.phoneNumber, [code]);
          const out = await applyFilesToCache(
            gate.phoneNumber,
            gate.systemFamily,
            (files, mode) => adapter.directory.deleteResident(files, mode, code),
            ctx,
          );
          await dropNote(session, gate, code, out, ctx.tx);
          await dk.syncResidentPortal(ctx.tx, {
            phone: gate.phoneNumber,
            code,
            actor,
            actorIsServerAdmin,
            remove: true,
          });
          return out;
        },
      );
    }),

    // Takes the directory code off the gate entirely.
    route(
      'DELETE',
      `${G}/directory-codes/:code`,
      'gate-editor',
      async ({ session, gate, params }) => {
        const adapter = dk.getFamilyAdapter(gate.systemFamily);
        const code = await resolveCode(gate, params.code, true);
        const actor = inviteActorOf(session);
        const actorIsServerAdmin = await actorIsServerAdminOf(session);
        return withHistory(
          session,
          gate,
          { summary: `Removed directory code ${code}` },
          async (ctx) => {
            await prelockPortalSlots(ctx.tx, gate.phoneNumber, [code]);
            const out = await applyFilesToCache(
              gate.phoneNumber,
              gate.systemFamily,
              (files, mode) => adapter.directory.removeDirectoryCode(files, mode, code),
              ctx,
            );
            await dropNote(session, gate, code, out, ctx.tx);
            await dk.syncResidentPortal(ctx.tx, {
              phone: gate.phoneNumber,
              code,
              actor,
              actorIsServerAdmin,
              remove: true,
            });
            return out;
          },
        );
      },
    ),

    // "Num of Digits in Dir Code". Decreasing wipes all resident data, so it needs confirm: true.
    route('PUT', `${G}/dir-digits`, 'gate-editor', async ({ session, gate, body }) => {
      if (!capsOf(gate).supportsDirDigits) {
        return [409, { error: dk.profileUnsupportedMessage(gate, 'supportsDirDigits') }];
      }
      const digits = dk.bodyInt(body.digits, 'digits', {
        allowed: [1, 2, 3, 4],
        message: 'Directory code count must be 1, 2, 3 or 4',
      });
      const from = dk.namesDirDigits(
        (await dk.readCacheFile(store, gate.phoneNumber, 'names.bin')).data,
      );
      if (digits < from && body.confirm !== true) {
        return [
          400,
          {
            error:
              'Decreasing the directory code digits destroys all resident data; confirm is required',
          },
        ];
      }
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const actor = inviteActorOf(session);
      const actorIsServerAdmin = await actorIsServerAdminOf(session);
      return withHistory(
        session,
        gate,
        { summary: `Changed directory code digits from ${from} to ${digits}` },
        async (ctx) => {
          const lockedSlots =
            digits < from ? await prelockPortalSlots(ctx.tx, gate.phoneNumber, 'all') : [];
          const out = await applyToCache(
            gate.phoneNumber,
            (bufs) => dk.convertDirDigits(bufs, digits),
            ctx,
          );
          if (digits < from && lockedSlots.length && ctx.afterFiles) {
            const surviving = new Set(
              adapter.directory
                .parseDirectory(ctx.afterFiles, ctx.afterMode ?? null)
                .rows.map((r) => dk.noteKey(r.directoryCode)),
            );
            for (const slot of lockedSlots) {
              if (!surviving.has(dk.noteKey(slot.code))) {
                await dk.syncResidentPortal(ctx.tx, {
                  phone: gate.phoneNumber,
                  code: slot.code,
                  actor,
                  actorIsServerAdmin,
                  remove: true,
                });
              }
            }
          }
          return out;
        },
      );
    }),
  ];
}
