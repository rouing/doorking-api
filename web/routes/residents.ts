/**
 * @module web/routes/residents
 *
 * Residents and vendors in the working copy: single CRUD, bulk actions, and CSV import with dry-run preview.
 */
import { z } from 'zod';
import * as dk from '../../index.ts';
import type { BoardBuffers, ResidentEdit } from '../../src/residents-edit.ts';
import type { Gate } from '../context.ts';
import type { Modules } from '../modules.ts';
import { G, parseInput, type Route, route, webOnly } from '../routing.ts';

const MAX_BULK = 500;

/**
 * Residents routes (`GET/POST/PUT/DELETE /residents`, `/directory-codes`, `/dir-digits`, `/residents/bulk`, `/residents/import`).
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function residentsRoutes(modules: Modules): Route[] {
  const { capsOf, config, logged, prefsOf, store } = modules.context;
  const {
    applyToCache, changeDetails, dropNote, editOpts, editResidentInCache, editorResidents, profileEditRefusal, refuseProfileEdit, saveNote,
    sendInstructionsPdf, withHistory, workingFiles,
  } = modules.editing;
  const { notifyResidentCodeChanged, sendPortalBoundEmail, sendResidentInvite } = modules.mail;

  type BulkAction = 'setSecurityLevel' | 'delete' | 'removeCode';

  function simulateResidentImport(
    gate: Gate,
    before: BoardBuffers,
    rawRows: unknown[],
    opts: Awaited<ReturnType<typeof editOpts>>,
  ) {
    const digits = dk.namesDirDigits(before.names);
    const existing = new Set(dk.residentRows(before).rows.filter((r) => r.name || r.phone || r.entryCode || r.cards.length).map((r) => r.directoryCode));
    let simulated: BoardBuffers = {
      names: Buffer.from(before.names), phone: Buffer.from(before.phone), cards: Buffer.from(before.cards), areaCodeMode: before.areaCodeMode,
    };
    let added = 0;
    let updated = 0;
    const errors: { row: number; directoryCode: string; error: string }[] = [];
    const notesToSave: [string, string][] = [];

    for (const [index, raw] of rawRows.entries()) {
      const item = (raw && typeof raw === 'object' ? raw : {}) as ResidentEdit & { note?: unknown };
      const rawCode = String(item.directoryCode ?? '').trim();
      const code = rawCode ? rawCode.padStart(digits, '0') : '';
      try {
        if (!code) throw dk.httpError('Directory code is required');
        if ('name' in item) dk.checkName(item.name);
        const { hidden: _hidden, note, ...fields } = item;
        const isNew = !existing.has(code);
        if (isNew) dk.checkName(item.name);
        const next = isNew
          ? dk.applyShownRule(dk.addEntry(simulated, { ...fields, directoryCode: code }, opts), code)
          : dk.applyShownRule(dk.applyResidentEdit(simulated, { ...fields, directoryCode: code }, opts), code);
        const refusal = profileEditRefusal(gate, simulated, next, fields);
        if (refusal) throw dk.httpError(refusal, 409);
        simulated = next;
        if (isNew) {
          existing.add(code);
          added++;
        } else {
          updated++;
        }
        if (typeof note === 'string' && note.trim()) notesToSave.push([code, note]);
      } catch (err) {
        errors.push({ row: index + 1, directoryCode: code, error: (err as Error).message });
      }
    }
    return { simulated: dk.tidyBoard(simulated), added, updated, errors, notesToSave };
  }

  /** Reads the gate's directory-code digit count from SQL without rebuilding `.bin` files. */
  async function workingDirDigitsOf(phone: string): Promise<number> {
    let digits = await dk.workingDirDigits(store, phone);
    if (digits === null) {
      await dk.ensureCache(store, phone);
      digits = await dk.workingDirDigits(store, phone);
    }
    if (digits === null) throw dk.httpError('names.bin is not in the working copy. Pull residents from the gate.', 404);
    return digits;
  }

  /** Syncs a resident's email / Resident Portal toggle and dispatches invite or bound-access email. */
  async function applyPortalUpdate(phone: string, code: string, body: Record<string, unknown>, actor: string) {
    if (body.email === undefined && body.portalEnabled === undefined) return null;
    const synced = await dk.syncResidentPortal(store, {
      phone, code,
      ...(body.email !== undefined && { email: body.email }),
      ...(body.portalEnabled !== undefined && { enabled: body.portalEnabled === true }),
      actor,
    });
    let emailError = '';
    try {
      if (synced.inviteUsername) await sendResidentInvite(synced.inviteUsername, phone, code);
      else if (synced.boundUsername) await sendPortalBoundEmail(synced.boundUsername, phone, code);
    } catch (err) {
      emailError = (err as Error).message;
    }
    return { ...synced, ...(emailError && { emailError }) };
  }
  /**
   * Pads a directory code to the gate's configured digit count (throws 404 when there is no working copy).
   *
   * @param gate - Gate phone identifier.
   * @param code - Directory code string.
   * @returns Padded directory code.
   */
  const fullCode = async (gate: { phoneNumber: string }, code: string) =>
    code.padStart(await workingDirDigitsOf(gate.phoneNumber), '0');

  return [
    // Residents/vendors in the working copy, keyed by directory code.
    route('GET', `${G}/residents`, 'gate', ({ gate }) => editorResidents(gate)),

    // Generates a filled copy of docs/ResidentInstructions.pdf for a resident (download & print).
    route('POST', `${G}/residents/instructions.pdf`, 'gate', async ({ gate, body, reply }) => {
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const maxCodeLen = adapter.directory.maxEntryCodeLength;
      const prefs = await prefsOf(gate.phoneNumber);
      const adminPhone = body.adminPhone !== undefined ? String(body.adminPhone ?? '').trim().slice(0, 30) : (prefs.adminPhone || '');
      if (body.saveAdminPhone === true && gate.role !== 'readonly' && adminPhone !== (prefs.adminPhone || '')) {
        await dk.setPrefs(store, gate.phoneNumber, { adminPhone });
      }
      let grantAccessDigit = String(body.grantAccessDigit ?? '').trim().slice(0, 4);
      if (!grantAccessDigit) {
        try {
          const cache = await dk.readCacheFiles(store, gate.phoneNumber);
          grantAccessDigit = adapter.directory.grantAccessDigit(dk.extractFiles(adapter, cache, 'data'));
        } catch {
          grantAccessDigit = adapter.directory.grantAccessDigit();
        }
      }
      const rawCode = String(body.directoryCode ?? body.code ?? '').trim().slice(0, 8);
      let residentName = String(body.residentName ?? body.name ?? '').trim().slice(0, 30);
      let directoryCode = rawCode;
      let entryCode = String(body.entryCode ?? '').replace(/\D/g, '').slice(0, maxCodeLen);
      if (rawCode && (!residentName || body.entryCode === undefined)) {
        try {
          const [, list] = await editorResidents(gate);
          const wanted = dk.noteKey(rawCode);
          const match = list.rows?.find((r) => dk.noteKey(r.directoryCode) === wanted);
          if (match) {
            directoryCode = match.directoryCode;
            if (!residentName) residentName = String(match.name ?? '').trim().slice(0, 30);
            if (body.entryCode === undefined) entryCode = String(match.entryCode ?? '').replace(/\D/g, '').slice(0, maxCodeLen);
          }
        } catch { /* fall through with provided fields */ }
      }
      return sendInstructionsPdf(reply, { residentName, directoryCode, entryCode, adminPhone, grantAccessDigit });
    }),

    route('POST', `${G}/residents`, 'gate-editor', async ({ session, gate, body }) => {
      if (dk.getFamilyAdapter(gate.systemFamily).layout !== 'series30-triad') {
        return [409, { error: "Adding residents isn't available for this gate type yet." }];
      }
      const isVendor = body.vendor === true || String(body.type ?? '').toLowerCase() === 'vendor';
      if (!isVendor && body.email !== undefined) dk.checkEmail(body.email);
      const opts = await editOpts(gate);
      let createdCode = String(body.directoryCode ?? '').trim();
      const out = await withHistory(session, gate,
        { summary: `Added ${isVendor ? 'vendor' : 'resident'} ${createdCode}` }, async (ctx) => {
          dk.checkName(body.name);
          const { email: _email, portalEnabled: _portal, type: _type, ...fields } = body;
          const preserveHidden = typeof body.hidden === 'boolean';
          const [, saved] = await applyToCache(gate.phoneNumber, (bufs) => dk.tidyBoard(
            dk.applyShownRule(dk.addEntry(bufs, { ...fields, vendor: isVendor }, opts), String(body.directoryCode ?? ''), { preserveHidden }),
          ), ctx);
          refuseProfileEdit(gate, ctx, fields);
          if (!createdCode && ctx.afterFiles) {
            const populated = (bufs: BoardBuffers) =>
              dk.residentRows(bufs).rows.filter((r) => r.name || r.phone || r.entryCode || r.cards.length);
            const beforeBufs = ctx.beforeFiles ? dk.toBoardBuffers(ctx.beforeFiles, ctx.beforeMode) : null;
            const afterBufs = dk.toBoardBuffers(ctx.afterFiles, ctx.afterMode ?? null);
            const beforeCodes = new Set(beforeBufs ? populated(beforeBufs).map((r) => r.directoryCode) : []);
            const added = populated(afterBufs).find((r) => !beforeCodes.has(r.directoryCode));
            if (added) createdCode = added.directoryCode;
          }
          return [201, saved];
        });
      if (out[0] < 300 && !isVendor && createdCode) {
        const portal = await applyPortalUpdate(gate.phoneNumber, createdCode, body, session.user);
        if (portal) return [out[0], { ...(out[1] as object), portal }];
      }
      return out;
    }),

    // Bulk action on selected directory codes in one History entry and one tidyBoard pass.
    // Body: { action: 'setSecurityLevel' | 'delete' | 'removeCode', codes: string[], securityLevel?: number }.
    route('POST', `${G}/residents/bulk`, 'gate-editor', async ({ session, gate, body }) => {
      const parsed = parseInput(
        z.object({
          action: z.enum(['setSecurityLevel', 'delete', 'removeCode'], { message: 'action must be setSecurityLevel, delete or removeCode' }),
          codes: z.array(z.unknown(), { message: `codes must be a list of 1-${MAX_BULK} directory codes` })
            .min(1, `codes must be a list of 1-${MAX_BULK} directory codes`)
            .max(MAX_BULK, `codes must be a list of 1-${MAX_BULK} directory codes`),
          securityLevel: z.unknown().optional(),
        }),
        body,
      );
      const action: BulkAction = parsed.action;
      if (dk.getFamilyAdapter(gate.systemFamily).layout !== 'series30-triad') {
        return [409, { error: action === 'setSecurityLevel'
          ? 'Bulk security levels are not supported on Series 1812 gates.'
          : "Bulk resident actions aren't available for this gate type yet." }];
      }
      const digits = await workingDirDigitsOf(gate.phoneNumber);
      const codes = [...new Set(parsed.codes.map((c) => String(c ?? '').trim().padStart(digits, '0')))];
      const level = action === 'setSecurityLevel'
        ? parseInput(
            z.preprocess(
              (v) => Number(v),
              z.number({ message: 'securityLevel must be a whole number from 0 to 30' })
                .int('securityLevel must be a whole number from 0 to 30')
                .min(0, 'securityLevel must be a whole number from 0 to 30')
                .max(30, 'securityLevel must be a whole number from 0 to 30'),
            ),
            parsed.securityLevel,
          )
        : undefined;
      const summary = action === 'setSecurityLevel'
        ? `Bulk set security level ${level} on ${codes.length} entries`
        : action === 'delete' ? `Bulk deleted ${codes.length} entries` : `Bulk removed ${codes.length} directory codes`;
      const opts = await editOpts(gate);
      return withHistory(session, gate, { summary }, async (ctx) => {
        const handlers: Record<BulkAction, (bufs: BoardBuffers, code: string) => BoardBuffers> = {
          setSecurityLevel: (bufs, code) => dk.applyResidentEdit(bufs, { directoryCode: code, securityLevel: level }, opts),
          delete: (bufs, code) => dk.deleteResident(bufs, code),
          removeCode: (bufs, code) => dk.removeDirectoryCode(bufs, code),
        };
        const applyAction = handlers[action];
        const [, saved] = await applyToCache(gate.phoneNumber, (bufs) => {
          const updated = codes.reduce((cur, code) => applyAction(cur, code), bufs);
          return dk.tidyBoard(updated);
        }, ctx);
        if (action === 'setSecurityLevel') refuseProfileEdit(gate, ctx, { securityLevel: level });
        const out: [number, unknown] = [200, { action, count: codes.length, ...(saved as object) }];
        if (action === 'delete' || action === 'removeCode') {
          for (const code of codes) {
            await dropNote(session, gate, code, out, ctx.tx);
            await dk.syncResidentPortal(ctx.tx, { phone: gate.phoneNumber, code, actor: session.user, remove: true });
          }
        }
        return out;
      });
    }),

    // Bulk CSV / JSON import of residents/vendors: { rows: [...], dryRun?: boolean }.
    // dryRun previews added/updated/errors and From -> To changes without saving anything.
    route('POST', `${G}/residents/import`, 'gate-editor', async ({ session, gate, body }) => {
      if (dk.getFamilyAdapter(gate.systemFamily).layout !== 'series30-triad') {
        return [409, { error: "Importing a spreadsheet isn't available for this gate type yet." }];
      }
      const { rows, dryRun } = parseInput(
        z.object({
          rows: z.array(z.unknown(), { message: `rows must be a list of 1-${MAX_BULK} entries` })
            .min(1, `rows must be a list of 1-${MAX_BULK} entries`)
            .max(MAX_BULK, `rows must be a list of 1-${MAX_BULK} entries`),
          dryRun: z.boolean().optional(),
        }),
        body,
      );
      const opts = await editOpts(gate);
      if (dryRun === true) {
        const before = await workingFiles(gate.phoneNumber, gate.systemFamily);
        if (!before) return [404, { error: 'There is no working copy. Pull residents from the gate.' }];
        const beforeBufs = dk.toBoardBuffers(before.files, before.mode);
        const { simulated, added, updated, errors } = simulateResidentImport(gate, beforeBufs, rows, opts);
        return [200, { dryRun: true, added, updated, errors, changes: changeDetails(beforeBufs, simulated) }];
      }
      return withHistory(session, gate, { summary: `Imported ${rows.length} entries` }, async (ctx) => {
        if (!ctx.beforeFiles) return [404, { error: 'There is no working copy. Pull residents from the gate.' }];
        const beforeBufs = dk.toBoardBuffers(ctx.beforeFiles, ctx.beforeMode);
        const result = simulateResidentImport(gate, beforeBufs, rows, opts);
        if (result.errors.length) {
          return [400, { error: `Import has ${result.errors.length} error(s); fix them before applying`, errors: result.errors }];
        }
        const [, saved] = await applyToCache(gate.phoneNumber, () => result.simulated, ctx);
        for (const [code, note] of result.notesToSave) await saveNote(session, gate, code, note, '', ctx.tx);
        return [200, { added: result.added, updated: result.updated, ...(saved as object) }];
      });
    }, { bodyLimit: 256 * 1024 }),

    route('GET', `${G}/residents/:code`, 'gate', async ({ gate, params }) => {
      const [, list] = await editorResidents(gate);
      const want = params.code.padStart(list.dirDigits, '0');
      const row = list.rows.find((resident) => resident.directoryCode === want);
      return row ? [200, row] : [404, { error: 'Directory code not found' }];
    }),

    route('PUT', `${G}/residents/:code`, 'gate-editor', async ({ session, gate, params, body }) => {
      if (body.email !== undefined) dk.checkEmail(body.email);
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const opts = await editOpts(gate);
      let wantCode = params.code;
      let prevEntryCode = '';
      let prevAreaCode = '';
      let prevPhone = '';
      let afterEntryCode = '';
      let afterAreaCode = '';
      let afterPhone = '';
      let sawAfterRow = false;
      const matchRow = (files: dk.BoardFiles, mode: dk.AreaCodeMode | null) => {
        const rows = adapter.directory.parseDirectory(files, mode).rows;
        const target = adapter.layout === 'series30-triad'
          ? params.code.padStart(dk.namesDirDigits(files['names.bin']), '0')
          : '';
        const row = target
          ? rows.find((r) => r.directoryCode === target)
          : rows.find((r) => dk.noteKey(r.directoryCode) === dk.noteKey(params.code));
        return { code: target || row?.directoryCode || params.code, row };
      };
      const out = await withHistory(session, gate,
        { summary: `Edited directory code ${params.code}` }, async (ctx) => {
          if ('name' in body) dk.checkName(body.name);
          if (ctx.beforeFiles) {
            const prev = matchRow(ctx.beforeFiles, ctx.beforeMode);
            wantCode = prev.code;
            prevEntryCode = prev.row?.entryCode ?? '';
            prevAreaCode = prev.row?.areaCode ?? '';
            prevPhone = prev.row?.phone ?? '';
          }
          const { email: _email, portalEnabled: _portal, ...fields } = body;
          const reply = await editResidentInCache(gate.phoneNumber, wantCode, fields, opts, ctx);
          refuseProfileEdit(gate, ctx, fields);
          if (reply[0] < 300 && ctx.afterFiles) {
            const after = matchRow(ctx.afterFiles, ctx.afterMode ?? null);
            wantCode = after.code;
            if (after.row) {
              sawAfterRow = true;
              afterEntryCode = after.row.entryCode;
              afterAreaCode = after.row.areaCode;
              afterPhone = after.row.phone;
            }
          }
          return reply;
        });
      if (out[0] < 300) {
        const portal = await applyPortalUpdate(gate.phoneNumber, wantCode, body, session.user);
        if (sawAfterRow && (body.phone !== undefined || body.areaCode !== undefined)) {
          try {
            const portalRec = portal ? portal.record : await dk.getResidentPortal(store, gate.phoneNumber, wantCode);
            if (portalRec?.enabled && portalRec.username) {
              const prevDigits = prevPhone.trim() ? `${prevAreaCode}${prevPhone}`.replace(/\D/g, '') : '';
              const nextDigits = afterPhone.trim() ? `${afterAreaCode}${afterPhone}`.replace(/\D/g, '') : '';
              if (nextDigits !== prevDigits) {
                if (!nextDigits) {
                  await dk.run(store, 'UPDATE users SET phone = NULL WHERE username = $1', [portalRec.username]);
                } else {
                  const normalized = dk.checkUserPhone(nextDigits);
                  await dk.run(store, 'UPDATE users SET phone = $2 WHERE username = $1', [portalRec.username, normalized || null]);
                }
              } else if (nextDigits) {
                const normalized = dk.checkUserPhone(nextDigits);
                if (normalized) {
                  await dk.run(store, "UPDATE users SET phone = $2 WHERE username = $1 AND (phone IS NULL OR phone = '')",
                    [portalRec.username, normalized]);
                }
              }
            }
          } catch { /* best-effort sync to linked portal user */ }
        }
        if (sawAfterRow && afterEntryCode !== prevEntryCode) {
          const nextSend = await dk.nextScheduledSend(store, gate.phoneNumber, { enable1812Writes: config.dks.enable1812Writes });
          await notifyResidentCodeChanged(gate.phoneNumber, wantCode, { synced: false, nextScheduledSend: nextSend })
            .catch(logged('gates', `Gate ${gate.phoneNumber}: resident code-change notice failed`));
        }
        if (portal) return [out[0], { ...(out[1] as object), portal }];
      }
      return out;
    }),

    // Resends a Resident Portal invitation email for an invited resident unit.
    webOnly(route('POST', `${G}/residents/:code/resend-invite`, 'gate-editor', async ({ gate, params }) => {
      const portal = await dk.getResidentPortal(store, gate.phoneNumber, params.code);
      if (!portal || !portal.enabled || !portal.username || !portal.invited) {
        return [404, { error: 'No pending Resident Portal invitation for this unit.' }];
      }
      await sendResidentInvite(portal.username, gate.phoneNumber, params.code);
      return [200, { ok: true }];
    })),

    // What History recorded for a directory code, newest first: { changes: [EntryChange] }.
    route('GET', `${G}/residents/:code/history`, 'gate', async ({ gate, params }) => {
      const digits = await workingDirDigitsOf(gate.phoneNumber);
      return [200, { changes: await dk.entryHistory(store, gate.phoneNumber, params.code.padStart(digits, '0')) }];
    }),

    // The local note of a directory code (never sent to the gate). Body: { note } (blank clears it).
    route('PUT', `${G}/residents/:code/note`, 'gate-editor', async ({ session, gate, params, body }) => {
      const digits = await workingDirDigitsOf(gate.phoneNumber);
      const want = params.code.padStart(digits, '0');
      if (!await dk.getResidentCredentials(store, gate.phoneNumber, want)) return [404, { error: 'Directory code not found' }];
      return [200, { note: await saveNote(session, gate, want, body.note) }];
    }),

    // Blanks the slot (the code stays on the gate as an empty unit). The code may be sent without its leading zeros.
    route('DELETE', `${G}/residents/:code`, 'gate-editor', async ({ session, gate, params }) => {
      if (dk.getFamilyAdapter(gate.systemFamily).layout !== 'series30-triad') {
        return [409, { error: "Deleting residents isn't available for this gate type yet." }];
      }
      const code = await fullCode(gate, params.code);
      return withHistory(session, gate, { summary: `Deleted the entry at directory code ${code}` }, async (ctx) => {
        const out = await applyToCache(gate.phoneNumber, (bufs) => dk.tidyBoard(dk.deleteResident(bufs, code)), ctx);
        await dropNote(session, gate, code, out, ctx.tx);
        await dk.syncResidentPortal(ctx.tx, { phone: gate.phoneNumber, code, actor: session.user, remove: true });
        return out;
      });
    }),

    // Takes the directory code off the gate entirely.
    route('DELETE', `${G}/directory-codes/:code`, 'gate-editor', async ({ session, gate, params }) => {
      if (dk.getFamilyAdapter(gate.systemFamily).layout !== 'series30-triad') {
        return [409, { error: "Removing directory codes isn't available for this gate type yet." }];
      }
      const code = await fullCode(gate, params.code);
      return withHistory(session, gate, { summary: `Removed directory code ${code}` }, async (ctx) => {
        const out = await applyToCache(gate.phoneNumber, (bufs) => dk.tidyBoard(dk.removeDirectoryCode(bufs, code)), ctx);
        await dropNote(session, gate, code, out, ctx.tx);
        await dk.syncResidentPortal(ctx.tx, { phone: gate.phoneNumber, code, actor: session.user, remove: true });
        return out;
      });
    }),

    // "Num of Digits in Dir Code". Decreasing wipes all resident data, so it needs confirm: true.
    route('PUT', `${G}/dir-digits`, 'gate-editor', async ({ session, gate, body }) => {
      if (!capsOf(gate).supportsDirDigits) {
        return [409, { error: 'Directory code digit length cannot be changed on Series 1812 gates.' }];
      }
      const from = dk.namesDirDigits((await dk.readCacheFile(store, gate.phoneNumber, 'names.bin')).data);
      if (Number(body.digits) < from && body.confirm !== true) {
        return [400, { error: 'Decreasing the directory code digits destroys all resident data; confirm is required' }];
      }
      return withHistory(session, gate, { summary: `Changed directory code digits from ${from} to ${Number(body.digits)}` },
        (ctx) => applyToCache(gate.phoneNumber, (bufs) => dk.convertDirDigits(bufs, body.digits), ctx));
    }),
  ];
}
