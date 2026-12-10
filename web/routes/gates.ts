/**
 * @module web/routes/gates
 *
 * Gates a user can open: adding, leaving, DKS login, gate users and API keys.
 */
import { z } from 'zod';
import * as dk from '../../index.ts';
import type { Modules } from '../modules.ts';
import { decodeStrictBase64 } from '../jobs.ts';
import { G, parseInput, type Route, route, webOnly } from '../routing.ts';
import type { Gate, Reply } from '../context.ts';
import { logger } from '../../src/logging.ts';

const SELF_EDIT_ERROR = 'You cannot edit your own account from Gate Users. Use User Settings instead.';
const LOGO_BODY_LIMIT = 1536 * 1024;
const LOCAL_SERIAL_BODY_LIMIT = 512 * 1024;
const LogoModeSchema = z.enum(['with_name', 'replace_name'], { message: 'Logo display mode must be "with_name" or "replace_name"' });
const LogoSlotSchema = z.enum(dk.LOGO_SLOTS, { message: 'Branding slot must be "icon", "icon_dark", "banner", or "banner_dark"' });
const LogoUploadBodySchema = z.object({
  data: z.string({ message: 'Logo image data is required' }).min(1, 'Logo image data is required'),
  contentType: z.enum(['image/png', 'image/jpeg', 'image/webp'], { message: 'Logo must be a PNG, JPEG, or WebP image' }),
  slot: LogoSlotSchema.optional(),
  logoMode: LogoModeSchema.optional(),
  slug: z.string().nullable().optional(),
});
const LogoSettingsBodySchema = z.object({
  logoMode: LogoModeSchema.optional(),
  slug: z.string().nullable().optional(),
});

function formatLogoReply(meta: dk.GateLogoMeta | null) {
  return {
    ok: true,
    logoUrl: meta?.logoUrl ?? null,
    logoDarkUrl: meta?.logoDarkUrl ?? null,
    bannerUrl: meta?.bannerUrl ?? null,
    bannerDarkUrl: meta?.bannerDarkUrl ?? null,
    logoMode: meta?.logoMode ?? 'with_name',
    logoSlug: meta?.slug ?? null,
  };
}

/**
 * Gates routes.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function gatesRoutes(modules: Modules): Route[] {
  const { asGate, capsOf, client, config, domainResolver, eligibleSocialResidentGates, gateEmailOptions, gateEvents, gateFor, gateInfo, HUB_ORIGIN, logged, mailer, NO_EMAIL, objectField, prefsOf, PUBLIC_HOSTS, siteNameOf, store, transportHooks } = modules.context;
  const { allSsoProviders, clearFailures, gateSsoCallbackBaseUrl, gateSsoRedirectUris, openSseStream, overLimit, reloadDomains, reloadSso, ssoFlows } = modules.auth;
  const { accessEmail, appUrlForGate, canSendForGate, gateAlert, gateName, mailOrFail, mailTo, securityAlert, sendInvite, sendVerification } = modules.mail;
  const platformEmailCtx: dk.PlatformEmailContext = { enabled: Boolean(mailer), from: config.email.from };
  const { editOpts, editResidentInCache, gateConfigFrom, withHistory } = modules.editing;
  const { snapRunOf } = modules.snapshots;
  const { accountBusy, applyResidentsPull, lockKeyOf, addingJobOf, busy, currentJob, jobStatusFor, publicJobFor, recordGateState, roleText, startLoginCheck, startPull } = modules.jobs;
  /**
   * Asks DKS Cloud whether a DKS login works: null when it does, else the reply to send (502: DKS Cloud failed).
   *
   * @param dksUser - DKS Cloud account username.
   * @param dksPassword - DKS Cloud account password.
   * @returns Promise resolving to `Reply | null`.
   */
  async function dksLoginRefusal(dksUser: string, dksPassword: string): Promise<Reply | null> {
    let reply;
    try { reply = String(await client().checkLogin(dksUser, dksPassword)).trim(); } catch (err) {
      return [502, { error: `DKS Cloud: ${(err as Error).message}` }];
    }
    return reply === 'OK' ? null : [400, { error: `DKS Cloud refused that DKS user and password: ${reply || 'no reply'}` }];
  }

  /**
   * The stored link fields of a checked GateLink, without the empty ones.
   *
   * @param link - From dk.checkGateLink / dk.mergeGateLogin.
   * @returns dksPhone, netHost, netPort, serialDevice, serialBaud (only those set).
   */
  function linkFields(link: ReturnType<typeof dk.checkGateLink>): Pick<dk.GateRecord, 'dksPhone' | 'netHost' | 'netPort' | 'serialDevice' | 'serialBaud'> {
    return {
      ...(link.dksPhone && { dksPhone: link.dksPhone }),
      ...(link.netHost && { netHost: link.netHost }),
      ...(link.netPort && { netPort: link.netPort }),
      ...(link.serialDevice && { serialDevice: link.serialDevice }),
      ...(link.serialBaud && { serialBaud: link.serialBaud }),
    };
  }

  /**
   * The admin-only connection details of a gate (GET /api/gates/:phone/login).
   *
   * @param gate - The gate record.
   * @returns GateLoginInfo.
   */
  function loginInfo(gate: Pick<dk.GateRecord, 'dksUser' | 'dksPassword' | 'connType' | 'systemFamily' | 'boardInfo' | 'dksPhone' | 'netHost' | 'netPort' | 'serialDevice' | 'serialBaud'>): dk.GateLoginInfo {
    const systemFamily = gate.systemFamily;
    return {
      dksUser: gate.dksUser, dksPasswordSet: Boolean(gate.dksPassword), connType: gate.connType, systemFamily,
      boardInfo: gate.boardInfo ?? null,
      capabilities: capsOf({ connType: gate.connType, systemFamily }),
      ...(gate.dksPhone && { dksPhone: gate.dksPhone }),
      ...(gate.connType === 'network_tcp' && { netHost: gate.netHost, netPort: gate.netPort ?? dk.defaultNetPortFor(systemFamily) }),
      ...(gate.connType === 'rs232' && { serialDevice: gate.serialDevice, serialBaud: gate.serialBaud ?? dk.DEFAULT_SERIAL_BAUD }),
      ...(gate.connType === 'local_serial' && { serialBaud: gate.serialBaud ?? dk.DEFAULT_SERIAL_BAUD }),
    };
  }

  // Best-effort sync of a user's updated E.164 phone into their enabled resident portal unit(s) on this gate.
  async function syncPortalUnitPhonesForUser(
    session: Parameters<typeof withHistory>[0],
    gate: Gate,
    targetUsername: string,
    e164Phone: string,
  ): Promise<string> {
    const adapter = dk.getFamilyAdapter(gate.systemFamily);
    if (!adapter.directory.phoneFields(e164Phone)) return '';
    const ownedCodes = await dk.ownedPortalUnits(store, gate.phoneNumber, targetUsername);
    if (!ownedCodes.length) return '';
    const warnings: string[] = [];
    try {
      const working = await dk.loadWorkingState(store, gate.phoneNumber);
      const residents = working?.state.residents || [];
      const opts = await editOpts(gate);
      for (const codeKey of ownedCodes) {
        const unit = residents.find((resident) => dk.noteKey(resident.directoryCode) === codeKey);
        if (!unit) continue;
        const areaCode = unit.areaCode || '';
        const nextFields = adapter.directory.phoneFields(e164Phone, { areaCode, phone: unit.phone || '' });
        if (!nextFields) continue;
        const currentDigits = `${areaCode}${unit.phone || ''}`.replace(/\D/g, '');
        const targetDigits = `${nextFields.areaCode}${nextFields.phone}`.replace(/\D/g, '');
        if (currentDigits === targetDigits) continue;
        const editReply = await withHistory(
          session,
          gate,
          { summary: `Updated call-box phone for ${targetUsername} (unit ${unit.directoryCode})` },
          (ctx) => editResidentInCache(gate.phoneNumber, unit.directoryCode, nextFields, opts, ctx),
        );
        if (editReply[0] >= 300) {
          const msg = String((editReply[1] as { error?: unknown })?.error || 'Could not update gate directory');
          warnings.push(`Unit ${unit.directoryCode}: ${msg}`);
        }
      }
    } catch (err) {
      const msg = (err as Error).message || 'Could not update gate directory';
      logger('gates').warn`Gate ${gate.phoneNumber}: phone sync for ${targetUsername} failed: ${msg}`;
      warnings.push(msg);
    }
    return warnings.length ? `Saved, but call-box phone could not be synced to linked unit(s) (${warnings.join('; ')}).` : '';
  }

  return [
    // The gate the web UI has open (restored on page reload). API clients can ignore it.
    route('PUT', '/api/session/gate', 'user', async ({ session, body }) => {
      const gate = await gateFor(session, dk.checkPhone(body.phoneNumber));
      if (session.gate !== gate.phoneNumber) logger('session').info`${session.user} opened gate ${gate.phoneNumber}`;
      await dk.setSessionGate(store, session.tokenHash, gate.phoneNumber);
      return [200, { gate: await gateInfo(gate) }];
    }, { socialAllowed: 'all' }),

    route('DELETE', '/api/session/gate', 'user', async ({ session }) => { await dk.setSessionGate(store, session.tokenHash, null); return [200, { ok: true }]; }, { socialAllowed: 'all' }),

    // The gates the signed-in user may open, with their role (never master codes or DKS logins).
    route('GET', '/api/gates', 'user', async ({ session }) => {
      const list = session.authClass === 'social_resident'
        ? await eligibleSocialResidentGates(session.user)
        : await dk.userGates(store, session.user);
      const phones = list.map((g) => g.phoneNumber);
      const [logos, domains] = await Promise.all([
        dk.getGateLogoMetaMap(store, phones),
        dk.getVerifiedDomainsMap(store, phones),
      ]);
      return [200, {
        gates: await Promise.all(
          list.map((g) => gateInfo(g, logos.get(g.phoneNumber) ?? null, domains.get(g.phoneNumber) ?? null)),
        ),
      }];
    }, { socialAllowed: 'all' }),

    // Adds a gate: { phoneNumber?, masterCode, connType?, dksUser, dksPassword, dksPhone?, netHost?, netPort?, serialDevice?,
    // serialBaud?, gateConfig }. DKS Cloud gates need the DKS login (checked first); network_tcp / rs232 gates need a target
    // the server allows (checked first) and no DKS login. A gate without its own phone (direct links, or the second panel
    // sharing a dksPhone System ID) gets a synthetic numeric key (900...). Refused (409) when it is managed here already or
    // currently being added. A pending (verified = false) row is staged and a residents pull runs; on success it is
    // confirmed (verified = true) with the user as admin, and on failure the pending row (and staged child rows) is
    // deleted. Progress: GET /api/gate-add.
    route('POST', '/api/gates', 'user', async ({ session, body }) => {
      if (await dk.isResidentOnlyUser(store, session.user)) {
        return [403, { error: 'Staff access is required to add a gate.' }];
      }
      if (await overLimit(`add-gate:${session.user}`, 5)) {
        return [429, { error: 'Too many gate-add attempts. Try again in a few minutes.' }];
      }
      const systemFamily = dk.checkSystemFamily(body.systemFamily);
      const connType = dk.checkConnTypeForFamily(dk.checkConnType(body.connType), systemFamily);
      if (dk.isClientConnType(connType)) {
        return [400, { error: 'Local RS-232 gates must be added via POST /api/gates/local-serial with an initial Web Serial pull.' }];
      }
      const direct = dk.isDirectConnType(connType);
      const masterCode = dk.checkMasterCode(body.masterCode);
      if (!direct && (!String(body.dksUser || '').trim() || !body.dksPassword)) {
        return [400, { error: 'The gate\'s DKS user and password are required' }];
      }
      const link = dk.checkGateLink(body as Omit<dk.GateInput, 'phoneNumber' | 'masterCode'>, connType, systemFamily);
      const target = linkFields(link);
      if (direct) await dk.validateGateTarget({ phoneNumber: '', systemFamily, connType, ...target }, config.transports, transportHooks);
      const given = body.phoneNumber === undefined || body.phoneNumber === null || body.phoneNumber === ''
        ? (direct || target.dksPhone ? null : dk.checkPhone(body.phoneNumber))
        : dk.checkPhone(body.phoneNumber);
      let phoneNumber: string;
      if (given && target.dksPhone && await dk.gateKeyTaken(store, given)) {
        phoneNumber = await dk.allocateSyntheticGateKey(store);
      } else if (given && await dk.gateExists(store, given)) {
        return [409, { error: dk.ALREADY_ADDED }];
      } else {
        phoneNumber = given ?? await dk.allocateSyntheticGateKey(store);
      }
      if (target.dksPhone === phoneNumber) delete target.dksPhone;
      const gateConfig = gateConfigFrom(objectField(body, 'gateConfig') || {});
      const record = { phoneNumber, masterCode, dksUser: link.user, dksPassword: link.pw, connType, systemFamily, boardInfo: null, ...target };
      const adding = asGate({ ...record, addedBy: session.user, addedAt: new Date().toISOString() }, 'admin', session.user);
      const busyError = direct
        ? 'A gate connection is running on this connection target. Try again when it finishes.'
        : 'A gate connection is running with this DKS login. Try again when it finishes.';
      if (accountBusy(adding)) return [409, { error: busyError }];
      if (!direct) {
        const refused = await dksLoginRefusal(link.user, link.pw);
        if (refused) return refused;
      }
      await dk.beginAddGate(store, { ...record, dksPhone: target.dksPhone ?? '' }, session.user);
      // Checked and claimed with nothing in between, so two adds at once can't both start.
      if (accountBusy(adding) || currentJob(phoneNumber).state === 'running') {
        await dk.deletePendingGate(store, phoneNumber);
        return [409, { error: 'Try again in a moment.' }];
      }
      logger('gates').info`${session.user} is adding gate ${phoneNumber} (${connType})`;
      try {
        startPull(adding, 'residents', { adding: true }, { prepare: () => dk.setPrefs(store, phoneNumber, { gateConfig }) });
      } catch (err) {
        await dk.deletePendingGate(store, phoneNumber);
        throw err;
      }
      return [202, { ok: true, phoneNumber }];
    }),

    // Adds a Local RS-232 (Web Serial) gate synchronously using an initial board image pulled locally
    // by the desktop browser. Dedicated 512 KB route so POST /api/gates keeps its strict 10 KB body limit.
    webOnly(route('POST', '/api/gates/local-serial', 'user', async ({ session, body }) => {
      if (await dk.isResidentOnlyUser(store, session.user)) {
        return [403, { error: 'Staff access is required to add a gate.' }];
      }
      if (await overLimit(`add-gate:${session.user}`, 5)) {
        return [429, { error: 'Too many gate-add attempts. Try again in a few minutes.' }];
      }
      const systemFamily = dk.checkSystemFamily(body.systemFamily);
      dk.checkConnTypeForFamily('local_serial', systemFamily);
      const adapter = dk.getFamilyAdapter(systemFamily);
      const caps = capsOf({ connType: 'local_serial', systemFamily });
      const masterCode = dk.checkMasterCode(body.masterCode);
      const serialBaud = dk.checkSerialBaud(body.serialBaud);
      const imageBuf = decodeStrictBase64(body.initialImageB64, adapter.imageSizeBytes, 'initialImageB64');
      let files: dk.BoardFiles;
      try {
        files = adapter.directory.unpackLocalSyncImage(imageBuf);
      } catch (err) {
        throw dk.httpError((err as Error).message, 400);
      }
      const gateConfig = gateConfigFrom(objectField(body, 'gateConfig') || {});
      if (caps.supportsAreaCodes && gateConfig.areaCodes && dk.areaCodeLimit(gateConfig.areaCodes) === 10) {
        return [400, { error: 'Local RS-232 (Web Serial) requires 255-area-code mode.' }];
      }
      let boardInfo: dk.BoardInfo | null = null;
      if (body.boardInfo !== undefined && body.boardInfo !== null) {
        boardInfo = dk.parseBoardInfo(body.boardInfo);
        if (!boardInfo) return [400, { error: 'Invalid boardInfo payload' }];
      }
      const given = body.phoneNumber === undefined || body.phoneNumber === null || body.phoneNumber === ''
        ? null
        : dk.checkPhone(body.phoneNumber);
      if (given && await dk.gateExists(store, given)) {
        return [409, { error: dk.ALREADY_ADDED }];
      }
      const phoneNumber = given ?? await dk.allocateSyntheticGateKey(store);
      await dk.beginAddGate(store, {
        phoneNumber, masterCode, dksUser: '', dksPassword: '', connType: 'local_serial', systemFamily, serialBaud,
      }, session.user);
      try {
        await dk.setPrefs(store, phoneNumber, { gateConfig });
        if (boardInfo) await dk.setGateBoardInfo(store, phoneNumber, boardInfo);
        await recordGateState(phoneNumber, files, masterCode, systemFamily);
        const adding = asGate({
          phoneNumber, masterCode, dksUser: '', dksPassword: '', connType: 'local_serial', systemFamily, boardInfo, serialBaud,
          addedBy: session.user, addedAt: new Date().toISOString(),
        }, 'admin', session.user);
        await applyResidentsPull(adding, files, () => {});
        await dk.confirmGate(store, phoneNumber, session.user);
        await dk.addEvent(store, phoneNumber, {
          user: session.user, action: 'pull', what: 'residents', summary: 'Pulled residents (gate added, Web Serial)', result: 'done',
        });
        logger('gates').info`${session.user} added local_serial gate ${phoneNumber} (${systemFamily})`;
      } catch (err) {
        await dk.deletePendingGate(store, phoneNumber).catch(() => {});
        throw err;
      }
      return [201, { ok: true, phoneNumber, added: true }];
    }, { bodyLimit: LOCAL_SERIAL_BODY_LIMIT })),

    // The connection that checks the gate the user is adding (or the last one, once finished): { job } or { job: null }.
    route('GET', '/api/gate-add', 'user', ({ session }) => {
      const found = addingJobOf(session.user);
      if (!found) return [200, { job: null }];
      const { account: _account, lease: _lease, ...job } = found; // account: the DKS login
      return [200, { job }];
    }),

    route('GET', G, 'gate', async ({ gate }) => [200, await gateInfo(gate)]),

    // Foreground real-time SSE stream for gate job progress, relay state changes, and snapshot runs.
    route('GET', `${G}/events`, 'gate', ({ session, gate, req, reply }) => openSseStream({
      req,
      reply,
      gate,
      session,
      account: lockKeyOf(gate),
      onStart: (writeEvent) => {
        const initialStatus = jobStatusFor(gate);
        writeEvent('job', { job: publicJobFor(gate), status: initialStatus });
        writeEvent('status', initialStatus);
        const currentSnap = snapRunOf(gate.phoneNumber);
        if (currentSnap) writeEvent('snapshot', { run: currentSnap });
      },
      onEvent: (ev, writeEvent) => {
        if (ev.type === 'job') writeEvent('job', { job: ev.job, status: ev.status });
        if (ev.type === 'snapshot') writeEvent('snapshot', { run: ev.run });
        if (ev.type === 'status') writeEvent('status', ev.status);
        if (ev.type === 'relay') writeEvent('relay', { reason: ev.reason });
      },
    })),

    // Leaves the gate (removes the user's own access). The last admin can't leave.
    webOnly(route('DELETE', G, 'gate', async ({ session, gate }) => {
      await dk.revokeAccess(store, gate.phoneNumber, session.user);
      gateEvents.closeForUser(session.user, gate.phoneNumber);
      if (session.gate === gate.phoneNumber) await dk.setSessionGate(store, session.tokenHash, null);
      await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'access', summary: `${session.user} left the gate` });
      logger('gates').info`${session.user} left gate ${gate.phoneNumber}`;
      return [200, { ok: true }];
    })),

    // The gate's connection: GET GateLoginInfo { dksUser, dksPasswordSet, connType, capabilities, dksPhone?, netHost?, netPort?,
    // serialDevice?, serialBaud? } (admins only; the direct-link target is never shown elsewhere). PUT { dksUser?,
    // dksPassword? (blank keeps), masterCode?, connType?, dksPhone?, netHost?, netPort?, serialDevice?, serialBaud? }: a new DKS
    // login is checked with DKS Cloud and saved at once (200); a new master code, connection type or target is checked
    // (target against the server's transports settings first) by a residents pull and saved only when it succeeds (202;
    // progress via G/job).
    webOnly(route('GET', `${G}/login`, 'gate-admin', ({ gate }) => [200, loginInfo(gate)])),
    webOnly(route('PUT', `${G}/login`, 'gate-admin', async ({ session, gate, body }) => {
      if (body.systemFamily !== undefined && dk.checkSystemFamily(body.systemFamily) !== gate.systemFamily) {
        return [400, { error: 'Cannot change systemFamily of an existing gate; delete and re-add the gate instead.' }];
      }
      const nextConnType = body.connType === undefined ? gate.connType : dk.checkConnTypeForFamily(dk.checkConnType(body.connType), gate.systemFamily);
      const direct = dk.isDirectConnType(nextConnType);
      const clientLocal = dk.isClientConnType(nextConnType);
      if (!direct && !clientLocal) {
        const dksUser = body.dksUser === undefined ? gate.dksUser : String(body.dksUser).trim();
        if (!dksUser || !(body.dksPassword || gate.dksPassword)) return [400, { error: 'The gate\'s DKS user and password are required' }];
      }
      const { code: masterCode, type: connType, link } = dk.mergeGateLogin(gate, body as dk.GateLoginChange);
      if (clientLocal) {
        if (masterCode !== gate.masterCode) {
          return [400, { error: 'Changing the master code on a Local RS-232 gate requires a verified Web Serial pull via POST /api/gates/:phone/login/local-serial.' }];
        }
        const nextBaud = link.serialBaud ?? dk.DEFAULT_SERIAL_BAUD;
        const typeChanged = connType !== gate.connType;
        const baudChanged = (gate.serialBaud ?? null) !== nextBaud;
        if (!typeChanged && !baudChanged) return [200, { ...loginInfo(gate), changed: false }];
        if (capsOf({ connType: 'local_serial', systemFamily: gate.systemFamily }).supportsAreaCodes
          && dk.areaCodeLimit((await prefsOf(gate.phoneNumber)).gateConfig?.areaCodes) === 10) {
          return [400, { error: 'Local RS-232 (Web Serial) requires 255-area-code mode. Switch this gate to 255 area codes in Board Settings first.' }];
        }
        const busyReply = await busy(gate);
        if (busyReply) return busyReply;
        const updated = await dk.updateGateLogin(store, gate.phoneNumber, { connType, serialBaud: nextBaud });
        const timers = await dk.listRelayTimers(store, gate.phoneNumber);
        for (const timer of timers) await dk.clearRelayTimer(store, gate.phoneNumber, timer.relay);
        const typeLabel = dk.CONN_TYPE_META.local_serial.label;
        const what = typeChanged ? `connection type (now ${typeLabel})` : `serial baud rate (${nextBaud})`;
        await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'login', summary: `Changed the gate's ${what}` });
        logger('gates').info`${session.user} changed the ${what} of gate ${gate.phoneNumber}`;
        await gateAlert(
          gate.phoneNumber,
          typeChanged ? 'Gate connection type changed' : 'Gate connection updated',
          `${session.user} changed the gate's ${what}.`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
        gateEvents.emit(gate.phoneNumber, { type: 'status', status: jobStatusFor(asGate(updated, gate.role, session.user)) });
        return [200, { ...loginInfo(updated), changed: true }];
      }
      const target = linkFields(link);
      if (direct) await dk.validateGateTarget({ phoneNumber: gate.phoneNumber, systemFamily: gate.systemFamily, connType, ...target }, config.transports, transportHooks);
      const next = { masterCode, connType, dksUser: link.user, dksPassword: link.pw, ...target };
      const loginChanged = !direct && (link.user !== gate.dksUser || link.pw !== gate.dksPassword);
      if (loginChanged) {
        const refused = await dksLoginRefusal(link.user, link.pw);
        if (refused) return refused;
      }
      const targetChanged = (['dksPhone', 'netHost', 'netPort', 'serialDevice', 'serialBaud'] as const)
        .some((key) => (next[key] ?? null) !== (gate[key] ?? null));
      if (masterCode === gate.masterCode && connType === gate.connType && !targetChanged) {
        if (!loginChanged) return [200, { ...loginInfo({ ...gate, ...next }), changed: false }];
        await dk.updateGateLogin(store, gate.phoneNumber, { dksUser: link.user, dksPassword: link.pw });
        await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'login', summary: 'Changed the gate\'s DKS login' });
        logger('gates').info`${session.user} changed the DKS login of gate ${gate.phoneNumber}`;
        await gateAlert(
          gate.phoneNumber,
          'Gate DKS login changed',
          `${session.user} changed the gate's DKS login.`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
        return [200, { ...loginInfo({ ...gate, ...next }), changed: true }];
      }
      const trial: Gate = {
        ...gate, dksPhone: undefined, netHost: undefined, netPort: undefined, serialDevice: undefined, serialBaud: undefined,
        ...next, user: link.user, password: link.pw,
      };
      return busy(gate) || busy(trial) || (startLoginCheck(trial), [202, { checking: true }]);
    })),

    // Switches a gate to Local RS-232 (Web Serial) or updates its masterCode/serialBaud on Local RS-232.
    // Changing masterCode requires verifiedImageB64 (board image pulled with the new code).
    webOnly(route('POST', `${G}/login/local-serial`, 'gate-admin', async ({ session, gate, body }) => {
      dk.checkConnTypeForFamily('local_serial', gate.systemFamily);
      const adapter = dk.getFamilyAdapter(gate.systemFamily);
      const caps = capsOf({ connType: 'local_serial', systemFamily: gate.systemFamily });
      const masterCode = body.masterCode !== undefined && body.masterCode !== null && body.masterCode !== ''
        ? dk.checkMasterCode(body.masterCode)
        : gate.masterCode;
      const serialBaud = dk.checkSerialBaud(body.serialBaud !== undefined ? body.serialBaud : gate.serialBaud);
      const codeChanged = masterCode !== gate.masterCode;
      const hasImage = body.verifiedImageB64 !== undefined && body.verifiedImageB64 !== null && body.verifiedImageB64 !== '';
      if (codeChanged && !hasImage) {
        return [400, { error: 'Changing the master code on a Local RS-232 gate requires verifiedImageB64 from a Web Serial pull.' }];
      }
      let files: dk.BoardFiles | null = null;
      if (hasImage) {
        const verifiedBuf = decodeStrictBase64(body.verifiedImageB64, adapter.imageSizeBytes, 'verifiedImageB64');
        try {
          files = adapter.directory.unpackLocalSyncImage(verifiedBuf);
        } catch (err) {
          throw dk.httpError((err as Error).message, 400);
        }
      }
      let boardInfo: dk.BoardInfo | null = null;
      if (body.boardInfo !== undefined && body.boardInfo !== null) {
        boardInfo = dk.parseBoardInfo(body.boardInfo);
        if (!boardInfo) return [400, { error: 'Invalid boardInfo payload' }];
      }
      if (caps.supportsAreaCodes && dk.areaCodeLimit((await prefsOf(gate.phoneNumber)).gateConfig?.areaCodes) === 10) {
        return [400, { error: 'Local RS-232 (Web Serial) requires 255-area-code mode. Switch this gate to 255 area codes in Board Settings first.' }];
      }
      const busyReply = busy(gate);
      if (busyReply) return await busyReply;
      const priorLogin: dk.GateLoginChange = {
        connType: gate.connType,
        masterCode: gate.masterCode,
        dksUser: gate.dksUser,
        dksPassword: gate.dksPassword,
        dksPhone: gate.dksPhone ?? null,
        netHost: gate.netHost ?? null,
        netPort: gate.netPort ?? null,
        serialDevice: gate.serialDevice ?? null,
        serialBaud: gate.serialBaud ?? null,
      };
      const typeChanged = gate.connType !== 'local_serial';
      const baudChanged = (gate.serialBaud ?? null) !== serialBaud;
      const updated = await dk.updateGateLogin(store, gate.phoneNumber, { connType: 'local_serial', masterCode, serialBaud });
      if (boardInfo) {
        await dk.setGateBoardInfo(store, gate.phoneNumber, boardInfo);
        updated.boardInfo = boardInfo;
      }
      const updatedGate = asGate(updated, gate.role, session.user);
      if (files) {
        try {
          await recordGateState(gate.phoneNumber, files, masterCode, gate.systemFamily);
          await applyResidentsPull(updatedGate, files, () => {});
        } catch (err) {
          await dk.updateGateLogin(store, gate.phoneNumber, priorLogin)
            .catch(logged('gates', 'Failed to roll back gate login after local-serial pull error'));
          throw err;
        }
      }
      const timers = await dk.listRelayTimers(store, gate.phoneNumber);
      for (const timer of timers) await dk.clearRelayTimer(store, gate.phoneNumber, timer.relay);
      const typeLabel = dk.CONN_TYPE_META.local_serial.label;
      const changes = [
        ...(codeChanged ? ['master code'] : []),
        ...(typeChanged ? [`connection type (now ${typeLabel})`] : []),
        ...(!typeChanged && baudChanged ? [`serial baud rate (${serialBaud})`] : []),
      ];
      const what = changes.length ? changes.join(' and ') : 'connection settings';
      await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'login', summary: `Changed the gate's ${what} (Web Serial)` });
      logger('gates').info`${session.user} changed the ${what} of gate ${gate.phoneNumber}`;
      await gateAlert(
        gate.phoneNumber,
        codeChanged ? 'Gate master code changed' : 'Gate connection type changed',
        `${session.user} changed the gate's ${what}.`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      gateEvents.emit(gate.phoneNumber, { type: 'status', status: jobStatusFor(updatedGate) });
      return [200, { ...loginInfo(updated), changed: true, checking: false }];
    }, { bodyLimit: LOCAL_SERIAL_BODY_LIMIT })),

    // Gate users (admins only): GET the list; POST { username, password, role } creates an account with access to this
    // gate (409 { exists: true } when the username is taken: share instead); POST share { username, role } gives an
    // existing account access; PUT { role } changes a role; DELETE takes the user off this gate. A gate always keeps
    // at least one admin.
    webOnly(route('GET', `${G}/users`, 'gate-admin', async ({ gate }) => [200, { users: await dk.gateUsers(store, gate.phoneNumber) }])),
    webOnly(route('POST', `${G}/users`, 'gate-admin', async ({ session, gate, body }) => {
      const role = dk.checkRole(body.role || 'readonly');
      if (await dk.getUser(store, String(body.username ?? ''))) {
        return [409, { error: `The username "${dk.userKey(body.username)}" already exists. Share this gate with them instead.`, exists: true }];
      }
      /**
       * With an email (and email set up) and no password: an invitation link; otherwise a temporary password (and a
       * confirmation link to the email, if one is given).
       */
      const invite = Boolean((await canSendForGate(gate.phoneNumber)) && body.email && !body.password);
      const hasExplicitSso = body.ssoMode !== undefined || body.ssoProviderId !== undefined;
      const user = await dk.transaction(store, async (tx) => {
        const created = await dk.createUser(tx, { username: body.username, password: body.password, email: body.email, createdBy: session.user, invite });
        await dk.grantAccess(tx, gate.phoneNumber, created.username, role, session.user);
        if (hasExplicitSso) {
          const ssoMode = body.ssoMode !== undefined ? body.ssoMode as dk.SsoMode : (body.ssoProviderId ? 'optional' : 'off');
          await dk.setUserGateSso(tx, gate.phoneNumber, created.username, {
            ssoMode,
            ssoProviderId: body.ssoProviderId === undefined ? null : (body.ssoProviderId as string | null),
          });
        } else {
          await dk.assignDefaultGateSso(tx, gate.phoneNumber, created.username);
        }
        await dk.addEvent(tx, gate.phoneNumber, { user: session.user, action: 'access', summary: `${invite ? 'Invited' : 'Created'} user ${created.username} (${roleText(role)})` });
        return created;
      });
      logger('gates').info`${session.user} ${invite ? 'invited' : 'created'} user ${user.username} with ${role} access to gate ${gate.phoneNumber}`;
      await gateAlert(
        gate.phoneNumber,
        `Gate user ${invite ? 'invited' : 'added'}`,
        `${session.user} ${invite ? 'invited' : 'created'} user ${user.username} (${roleText(role)}).`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      try {
        await (invite ? sendInvite(user.username, session.user, gate.phoneNumber) : sendVerification(user.username));
      } catch (err) {
        return [502, { error: `Account ${user.username} was created, but ${(err as Error).message.replace(/^The/, 'the')}${invite ? ' Use Send again in the list.' : ''}`,
          users: await dk.gateUsers(store, gate.phoneNumber) }];
      }
      return [201, { users: await dk.gateUsers(store, gate.phoneNumber), invited: invite }];
    })),
    // Sends a user's invitation again (new link; the old one stops working).
    webOnly(route('POST', `${G}/users/:username/invite`, 'gate-admin', async ({ session, gate, params }) => {
      if (!(await canSendForGate(gate.phoneNumber))) return [503, { error: NO_EMAIL }];
      const user = await dk.getUser(store, params.username);
      if (!user || !await dk.accessOf(store, gate.phoneNumber, user.username)) return [404, { error: `"${dk.userKey(params.username)}" has no access to this gate` }];
      if (!user.invited) return [409, { error: `${user.username} has already accepted their invitation` }];
      await sendInvite(user.username, session.user, gate.phoneNumber);
      return [200, { users: await dk.gateUsers(store, gate.phoneNumber) }];
    })),
    webOnly(route('POST', `${G}/share`, 'gate-admin', async ({ session, gate, body }) => {
      const role = dk.checkRole(body.role || 'readonly');
      const rawTarget = String(body.username ?? body.identifier ?? body.email ?? '');
      const target = await dk.grantAccess(store, gate.phoneNumber, rawTarget, role, session.user);
      const [name, site] = await Promise.all([gateName(gate.phoneNumber), siteNameOf(gate.phoneNumber)]);
      await accessEmail(target, (user) => dk.messages.accessGranted(appUrlForGate(gate.phoneNumber), user.username, session.user, name, roleText(role), { brandName: site || undefined }), gate.phoneNumber);
      await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'access', summary: `Shared the gate with ${target} (${roleText(role)})` });
      logger('gates').info`${session.user} shared gate ${gate.phoneNumber} with ${target} (${role})`;
      await gateAlert(
        gate.phoneNumber,
        'Gate user added',
        `${session.user} shared the gate with ${target} (${roleText(role)}).`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      return [200, { users: await dk.gateUsers(store, gate.phoneNumber) }];
    })),
    webOnly(route('PUT', `${G}/users/:username`, 'gate-admin', async ({ session, gate, params, body }) => {
      const target = dk.userKey(params.username);
      if (target === session.user) return [403, { error: SELF_EDIT_ERROR }];
      if (!await dk.accessOf(store, gate.phoneNumber, target)) {
        return [404, { error: `"${target}" has no access to this gate` }];
      }
      const hasRole = body.role !== undefined;
      const hasEmail = body.email !== undefined;
      const hasPhone = body.phone !== undefined;
      const hasSso = body.ssoMode !== undefined || body.ssoProviderId !== undefined;
      if (!hasRole && !hasEmail && !hasPhone && !hasSso) {
        return [400, { error: 'Provide at least one field to update (role, email, phone, or SSO settings).' }];
      }
      const nextRole: dk.GateRole | null = hasRole ? (body.role === 'resident' ? 'resident' : dk.checkRole(body.role)) : null;
      const nextEmail = hasEmail ? dk.checkEmail(body.email) : '';
      const nextPhone = hasPhone ? dk.checkUserPhone(body.phone) : '';
      if (hasEmail && !nextEmail) {
        const portalUnits = await dk.ownedPortalUnits(store, gate.phoneNumber, target);
        if (portalUnits.length > 0) {
          return [400, { error: 'Cannot clear email while resident portal access is enabled for this user.' }];
        }
      }
      let nextSsoMode: dk.SsoMode | null = null;
      if (hasSso) {
        if (body.ssoMode !== undefined) {
          nextSsoMode = body.ssoMode as dk.SsoMode;
        } else if (body.ssoProviderId === null || body.ssoProviderId === '') {
          nextSsoMode = 'off';
        } else {
          return [400, { error: 'ssoMode is required when setting ssoProviderId' }];
        }
      }
      await dk.transaction(store, async (tx) => {
        if (nextRole) await dk.setRole(tx, gate.phoneNumber, target, nextRole);
        if (hasSso && nextSsoMode !== null) {
          await dk.setUserGateSso(tx, gate.phoneNumber, target, {
            ssoMode: nextSsoMode,
            ssoProviderId: body.ssoProviderId === undefined ? null : (body.ssoProviderId as string | null),
          });
        }
        if (hasEmail || hasPhone) {
          await dk.adminUpdateUserContact(tx, {
            username: target,
            ...(hasEmail && { email: body.email }),
            ...(hasPhone && { phone: body.phone }),
          });
        }
        if (hasEmail) {
          await dk.run(tx, 'UPDATE resident_portal SET email = $3 WHERE phone = $1 AND username = $2', [gate.phoneNumber, target, nextEmail]);
        }
      });
      const changes: string[] = [];
      if (nextRole) {
        gateEvents.closeForUser(target);
        const [name, site] = await Promise.all([gateName(gate.phoneNumber), siteNameOf(gate.phoneNumber)]);
        await accessEmail(target, (user) => dk.messages.roleChanged(appUrlForGate(gate.phoneNumber), user.username, session.user, name, roleText(nextRole), { brandName: site || undefined }), gate.phoneNumber);
        changes.push(`role to ${roleText(nextRole)}`);
      }
      if (hasEmail) changes.push(nextEmail ? 'email' : 'cleared email');
      if (hasPhone) changes.push(nextPhone ? 'phone' : 'cleared phone');
      if (hasSso && nextSsoMode !== null) changes.push(`SSO to ${nextSsoMode}`);
      const warning = hasPhone && nextPhone
        ? await syncPortalUnitPhonesForUser(session, gate, target, nextPhone)
        : '';
      const summary = nextRole && !hasEmail && !hasPhone && !hasSso
        ? `Changed ${target} to ${roleText(nextRole)}`
        : `Updated ${target} (${changes.join(', ')})`;
      await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'access', summary });
      logger('gates').info`${session.user} updated user ${target} on gate ${gate.phoneNumber} (${changes.join(', ')})`;
      await gateAlert(
        gate.phoneNumber,
        nextRole ? 'Gate user role changed' : 'Gate user updated',
        `${session.user}: ${summary}.`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      return [200, { users: await dk.gateUsers(store, gate.phoneNumber), ...(warning ? { warning } : {}) }];
    })),
    webOnly(route('POST', `${G}/users/:username/force-password-reset`, 'gate-admin', async ({ session, gate, params, body }) => {
      const target = dk.userKey(params.username);
      if (target === session.user) return [403, { error: SELF_EDIT_ERROR }];
      const targetUser = await dk.getUser(store, target);
      if (!targetUser || !await dk.accessOf(store, gate.phoneNumber, target)) {
        return [404, { error: `"${target}" has no access to this gate` }];
      }
      const hasTemp = body.password !== undefined && body.password !== null && body.password !== '';
      if (hasTemp && typeof body.password !== 'string') {
        return [400, { error: 'Password must be a string' }];
      }
      const tempPassword = hasTemp ? dk.checkPassword(body.password) : undefined;
      const { sessionsRevoked } = await dk.forcePasswordReset(store, target, tempPassword);
      await clearFailures(target);
      gateEvents.closeForUser(target);
      let resetEmailSent = false;
      let warning = '';
      if (!tempPassword && targetUser.email && !targetUser.invited && (await canSendForGate(gate.phoneNumber))) {
        try {
          const resetToken = await dk.createToken(store, 'reset', target);
          await mailOrFail(targetUser.email, dk.messages.reset(appUrlForGate(gate.phoneNumber), target, resetToken), 'reset', { gatePhone: gate.phoneNumber });
          resetEmailSent = true;
        } catch (err) {
          warning = `Password reset was enforced, but the reset email could not be sent (${(err as Error).message}).`;
        }
      }
      const summary = tempPassword
        ? `Set a temporary password for ${target} (must change on next sign-in)`
        : `Forced password reset for ${target}${resetEmailSent ? ' (reset email sent)' : ''}`;
      await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'access', summary });
      logger('gates').info`${session.user} forced password reset for ${target} on gate ${gate.phoneNumber} (tempPassword=${Boolean(tempPassword)}, sessionsRevoked=${sessionsRevoked}, resetEmailSent=${resetEmailSent})`;
      return [200, { users: await dk.gateUsers(store, gate.phoneNumber), resetEmailSent, sessionsRevoked, ...(warning ? { warning } : {}) }];
    })),
    webOnly(route('DELETE', `${G}/users/:username/mfa`, 'gate-admin', async ({ session, gate, params }) => {
      const target = dk.userKey(params.username);
      if (target === session.user) return [403, { error: SELF_EDIT_ERROR }];
      const targetUser = await dk.getUser(store, target);
      if (!targetUser || !await dk.accessOf(store, gate.phoneNumber, target)) {
        return [404, { error: `"${target}" has no access to this gate` }];
      }
      const { passkeysRemoved, biometricKeysRemoved } = await dk.clearUserMfa(store, target);
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'access',
        summary: `Cleared passkeys (${passkeysRemoved}) and biometric keys (${biometricKeysRemoved}) for ${target}`,
      });
      logger('gates').info`${session.user} cleared MFA for ${target} on gate ${gate.phoneNumber} (passkeys=${passkeysRemoved}, biometricKeys=${biometricKeysRemoved})`;
      if (mailer && targetUser.email) {
        await securityAlert(target, `Your passkeys and biometric keys were cleared by gate admin ${session.user}`);
      }
      return [200, { users: await dk.gateUsers(store, gate.phoneNumber), passkeysRemoved, biometricKeysRemoved }];
    })),
    webOnly(route('DELETE', `${G}/users/:username`, 'gate-admin', async ({ session, gate, params }) => {
      const target = dk.userKey(params.username);
      if (target === session.user) return [403, { error: SELF_EDIT_ERROR }];
      const targetUser = await dk.getUser(store, target);
      const { portalDeactivated, userDeleted } = await dk.revokeAccess(store, gate.phoneNumber, target);
      gateEvents.closeForUser(target, userDeleted ? undefined : gate.phoneNumber);
      const [name, site] = await Promise.all([gateName(gate.phoneNumber), siteNameOf(gate.phoneNumber)]);
      if (targetUser && targetUser.email && targetUser.notifyAccess) {
        await mailTo(targetUser.email, dk.messages.accessRemoved(targetUser.username, session.user, name, { brandName: site || undefined }), 'access', { gatePhone: gate.phoneNumber });
      }
      const suffix = userDeleted ? ' (portal deactivated and portal user removed)'
        : portalDeactivated ? ' (portal deactivated)' : '';
      await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'access', summary: `Removed ${target} from the gate${suffix}` });
      logger('gates').info`${session.user} removed ${target} from gate ${gate.phoneNumber} (portalDeactivated=${portalDeactivated}, userDeleted=${userDeleted})`;
      await gateAlert(
        gate.phoneNumber,
        'Gate user removed',
        `${session.user} removed ${target} from the gate${suffix}.`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      return [200, { users: await dk.gateUsers(store, gate.phoneNumber), portalDeactivated, userDeleted }];
    })),

    // API keys of this gate (admins, web only): GET the list (never the keys); POST { name, role, expiresDays (0 never,
    // 30, 90, 365) } creates one and returns it once as `key`; DELETE revokes one at once.
    webOnly(route('GET', `${G}/api-keys`, 'gate-admin', async ({ gate }) => [200, { apiKeys: await dk.listApiKeys(store, gate.phoneNumber) }])),
    webOnly(route('POST', `${G}/api-keys`, 'gate-admin', async ({ session, gate, body }) => {
      const out = await dk.createApiKey(store, gate.phoneNumber, { name: body.name, role: body.role || 'readonly', expiresDays: body.expiresDays, scopes: body.scopes }, session.user);
      const scopeSuffix = out.apiKey.scopes ? `, scopes: ${out.apiKey.scopes.join(', ')}` : '';
      await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'apikey', summary: `Created API key "${out.apiKey.name}" (${roleText(out.apiKey.role)}${scopeSuffix})` });
      logger('api').info`Gate ${gate.phoneNumber}: API key ${out.apiKey.id} "${out.apiKey.name}" (${out.apiKey.role}${scopeSuffix}) created by ${session.user}`;
      return [201, out];
    })),
    webOnly(route('DELETE', `${G}/api-keys/:id`, 'gate-admin', async ({ session, gate, params }) => {
      const name = await dk.revokeApiKey(store, gate.phoneNumber, params.id);
      gateEvents.closeForUser(`api-id:${params.id}`, gate.phoneNumber);
      await dk.addEvent(store, gate.phoneNumber, { user: session.user, action: 'apikey', summary: `Revoked API key "${name}"` });
      logger('api').info`Gate ${gate.phoneNumber}: API key ${params.id} "${name}" revoked by ${session.user}`;
      return [200, { apiKeys: await dk.listApiKeys(store, gate.phoneNumber) }];
    })),

    // Gate-scoped test alert (sends email + push according to current user prefs and gate extra recipients).
    webOnly(route('POST', `${G}/alerts/test`, 'gate-admin', async ({ session, gate, body }) => {
      let category: dk.AlertCategory = 'gateFailures';
      if (body.category !== undefined && body.category !== null && body.category !== '') {
        const rawCat = String(body.category).trim();
        if (!dk.ALERT_CATEGORIES.includes(rawCat as dk.AlertCategory)) {
          return [400, { error: `Unknown alert category "${rawCat}"` }];
        }
        category = rawCat as dk.AlertCategory;
      }
      const { emailed, pushed } = await gateAlert(
        gate.phoneNumber,
        'Test gate alert',
        `Test alert triggered by ${session.user}.`,
        category,
      );
      return [200, { ok: true, emailed, pushed }];
    })),

    // Gate-scoped email delivery log (outbox entries attributed to this gate).
    webOnly(route('GET', `${G}/emails`, 'gate-admin', async ({ gate, req }) => {
      const qLimit = (req.query as Record<string, string | undefined>).limit;
      const parsed = qLimit !== undefined && qLimit !== '' ? Number(qLimit) : NaN;
      const limit = Number.isFinite(parsed) ? Math.min(100, Math.max(1, Math.trunc(parsed))) : 50;
      return [200, { emailEnabled: await canSendForGate(gate.phoneNumber), emails: await dk.listEmails(store, { phone: gate.phoneNumber, limit }) }];
    })),

    // Per-gate custom logo branding (gate-admin, step-up required for mutations) + public immutable token delivery.
    webOnly(route('PUT', `${G}/logo`, 'gate-admin', async ({ session, gate, body }) => {
      const input = parseInput(LogoUploadBodySchema, body);
      const slot: dk.LogoSlot = input.slot ?? 'icon';
      const rawBytes = dk.decodeLogoBase64(input.data, slot);
      const validated = dk.validateLogoBinary(rawBytes, input.contentType, slot);
      const normalized = await dk.normalizeLogoToPng(rawBytes, validated.mime, config.cameras.ffmpeg || undefined, slot);
      const meta = await dk.upsertGateLogo(store, gate.phoneNumber, {
        slot,
        mime: normalized.mime,
        bytes: normalized.bytes,
        ...(input.logoMode !== undefined && { logoMode: input.logoMode }),
        ...(input.slug !== undefined && { slug: input.slug }),
      });
      await reloadDomains();
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'logo.upload',
        summary: `Updated gate ${slot} branding (${meta.logoMode}${meta.slug ? `, slug "${meta.slug}"` : ''})`,
      });
      logger('gates').info`Gate ${gate.phoneNumber}: branding ${slot} uploaded by ${session.user} (${normalized.mime}, ${normalized.bytes.length} bytes)`;
      return [200, formatLogoReply(meta)];
    }, { bodyLimit: LOGO_BODY_LIMIT })),

    webOnly(route('PUT', `${G}/logo/settings`, 'gate-admin', async ({ session, gate, body }) => {
      const input = parseInput(LogoSettingsBodySchema, body);
      const meta = await dk.updateGateLogoSettings(store, gate.phoneNumber, {
        ...(input.logoMode !== undefined && { logoMode: input.logoMode }),
        ...(input.slug !== undefined && { slug: input.slug }),
      });
      await reloadDomains();
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'logo.settings',
        summary: `Updated gate branding settings (${meta.logoMode}${meta.slug ? `, slug "${meta.slug}"` : ''})`,
      });
      logger('gates').info`Gate ${gate.phoneNumber}: branding settings updated by ${session.user}`;
      return [200, formatLogoReply(meta)];
    })),

    webOnly(route('DELETE', `${G}/logo`, 'gate-admin', async ({ session, gate, req }) => {
      const rawSlot = (req.query as Record<string, unknown> | undefined)?.slot;
      let slot: dk.LogoSlot | undefined;
      if (rawSlot !== undefined) {
        const parsed = LogoSlotSchema.safeParse(rawSlot);
        if (!parsed.success) {
          return [400, { error: 'Branding slot must be "icon", "icon_dark", "banner", or "banner_dark"' }];
        }
        slot = parsed.data;
      }
      const { meta } = await dk.deleteGateLogo(store, gate.phoneNumber, slot);
      await reloadDomains();
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'logo.delete',
        summary: slot ? `Removed gate branding (${slot})` : 'Removed gate logo',
      });
      logger('gates').info`Gate ${gate.phoneNumber}: branding removed (${slot ?? 'all'}) by ${session.user}`;
      return [200, formatLogoReply(meta)];
    })),

    // Per-gate custom domain binding (gate-admin, web-only; mutations require step-up).
    webOnly(route('GET', `${G}/domain`, 'gate-admin', async ({ gate }) => {
      const [domainReply, gateCount] = await Promise.all([
        dk.getGateDomain(store, gate.phoneNumber, config.server.customDomains),
        dk.verifiedGateCount(store),
      ]);
      return [200, { ...domainReply, hubOrigin: HUB_ORIGIN, verifiedGateCount: gateCount }];
    })),

    webOnly(route('PUT', `${G}/domain`, 'gate-admin', async ({ session, gate, body }) => {
      if (await overLimit(`domain-set:${gate.phoneNumber}`, 10)) {
        return [429, { error: 'Too many custom domain updates. Wait a few minutes and try again.' }];
      }
      const reservedHosts = config.server.customDomains.cnameTarget
        ? [...PUBLIC_HOSTS, config.server.customDomains.cnameTarget]
        : PUBLIC_HOSTS;
      const saved = await dk.setGateDomain(store, gate.phoneNumber, body.domain, reservedHosts, config.server.customDomains);
      const gateCount = await dk.verifiedGateCount(store);
      if (saved.domain?.status === 'verified') {
        return [200, { ...saved, hubOrigin: HUB_ORIGIN, verifiedGateCount: gateCount }];
      }
      await reloadDomains();
      const domainName = saved.domain?.domain || '';
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'domain.set',
        summary: `Set custom domain "${domainName}" (pending DNS verification)`,
      });
      logger('gates').info`Gate ${gate.phoneNumber}: custom domain set to ${domainName} by ${session.user}`;
      await gateAlert(
        gate.phoneNumber,
        'Custom domain updated',
        `${session.user} configured custom domain "${domainName}" (pending DNS verification).`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      return [200, { ...saved, hubOrigin: HUB_ORIGIN, verifiedGateCount: gateCount }];
    })),

    webOnly(route('POST', `${G}/domain/verify`, 'gate-admin', async ({ session, gate }) => {
      if (await overLimit(`domain-verify:${gate.phoneNumber}`, 10)) {
        return [429, { error: 'Too many DNS verification attempts. Wait a few minutes and try again.' }];
      }
      const result = await dk.verifyGateDomain(store, gate.phoneNumber, config.server.customDomains, domainResolver);
      await reloadDomains();
      const domainName = result.domain?.domain || '';
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'domain.verify',
        summary: result.ok
          ? `Verified custom domain "${domainName}" (${result.domain?.recordType?.toUpperCase() || 'DNS'})`
          : `Custom domain verification failed for "${domainName}": ${result.error || 'DNS mismatch'}`,
      });
      if (result.ok) {
        logger('gates').info`Gate ${gate.phoneNumber}: custom domain ${domainName} verified by ${session.user} (${result.domain?.recordType})`;
        await gateAlert(
          gate.phoneNumber,
          'Custom domain verified',
          `${session.user} verified custom domain "${domainName}" (${result.domain?.recordType?.toUpperCase() || 'DNS'}).`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
      } else {
        logger('gates').warn`Gate ${gate.phoneNumber}: custom domain ${domainName} verification failed for ${session.user}: ${result.error}`;
      }
      return [200, { ...result, hubOrigin: HUB_ORIGIN, verifiedGateCount: await dk.verifiedGateCount(store) }];
    })),

    webOnly(route('DELETE', `${G}/domain`, 'gate-admin', async ({ session, gate }) => {
      const existing = await dk.getGateDomain(store, gate.phoneNumber, config.server.customDomains);
      const removed = await dk.deleteGateDomain(store, gate.phoneNumber);
      await reloadDomains();
      if (removed) {
        const domainName = existing.domain?.domain || '';
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'domain.delete',
          summary: `Removed custom domain "${domainName}"`,
        });
        logger('gates').info`Gate ${gate.phoneNumber}: custom domain ${domainName} removed by ${session.user}`;
        await gateAlert(
          gate.phoneNumber,
          'Custom domain removed',
          `${session.user} removed custom domain "${domainName}".`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
      }
      return [200, { ok: true, hubOrigin: HUB_ORIGIN, verifiedGateCount: await dk.verifiedGateCount(store) }];
    })),

    // Per-gate OAuth / OIDC SSO providers (staff & admin ONLY; resident portal accounts never use SSO).
    route('GET', `${G}/sso`, 'gate-admin', async ({ gate, req }) => {
      const providers = (await dk.listGateSsoProviders(store, gate.phoneNumber)).map((provider) => {
        const redirectUris = gateSsoRedirectUris(req, gate.phoneNumber, provider.id);
        return { ...provider, redirectUri: redirectUris[0], redirectUris };
      });
      return [200, { providers, callbackBaseUrl: gateSsoCallbackBaseUrl(req) }];
    }),

    webOnly(route('POST', `${G}/sso`, 'gate-admin', async ({ session, gate, req, body }) => {
      const created = await dk.createGateSsoProvider(store, gate.phoneNumber, body);
      await reloadSso();
      ssoFlows.invalidate(created.id);
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'sso.create',
        summary: `Added SSO provider "${created.name}" (${created.id})`,
      });
      logger('gates').info`Gate ${gate.phoneNumber}: SSO provider ${created.id} "${created.name}" created by ${session.user}`;
      await gateAlert(
        gate.phoneNumber,
        'Gate SSO provider added',
        `${session.user} added SSO provider "${created.name}" (${created.id}).`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      const redirectUris = gateSsoRedirectUris(req, gate.phoneNumber, created.id);
      return [201, { provider: { ...created, redirectUri: redirectUris[0], redirectUris } }];
    })),

    webOnly(route('PUT', `${G}/sso/:id`, 'gate-admin', async ({ session, gate, req, params, body }) => {
      const updated = await dk.updateGateSsoProvider(store, gate.phoneNumber, params.id, body, allSsoProviders());
      await reloadSso();
      ssoFlows.invalidate(updated.id);
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'sso.update',
        summary: `Updated SSO provider "${updated.name}" (${updated.id})`,
      });
      logger('gates').info`Gate ${gate.phoneNumber}: SSO provider ${updated.id} "${updated.name}" updated by ${session.user}`;
      await gateAlert(
        gate.phoneNumber,
        'Gate SSO provider updated',
        `${session.user} updated SSO provider "${updated.name}" (${updated.id}).`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      const redirectUris = gateSsoRedirectUris(req, gate.phoneNumber, updated.id);
      return [200, { provider: { ...updated, redirectUri: redirectUris[0], redirectUris } }];
    })),

    webOnly(route('DELETE', `${G}/sso/:id`, 'gate-admin', async ({ session, gate, params }) => {
      const { name, affectedUsers } = await dk.deleteGateSsoProvider(store, gate.phoneNumber, params.id, allSsoProviders());
      await reloadSso();
      ssoFlows.invalidate(params.id);
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'sso.delete',
        summary: `Deleted SSO provider "${name}" (${params.id})`,
      });
      logger('gates').info`Gate ${gate.phoneNumber}: SSO provider ${params.id} "${name}" deleted by ${session.user} (affectedUsers=${affectedUsers})`;
      await gateAlert(
        gate.phoneNumber,
        'Gate SSO provider deleted',
        `${session.user} deleted SSO provider "${name}" (${params.id}).`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      return [200, { ok: true, affectedUsers }];
    })),

    webOnly(route('POST', `${G}/sso/:id/test`, 'gate-admin', async ({ session, gate, params }) => {
      if (!dk.GATE_SSO_ID_RE.test(params.id)) return [400, { error: 'Invalid SSO provider ID' }];
      const runtimeProvider = await dk.getGateSsoProviderRuntime(store, gate.phoneNumber, params.id);
      if (!runtimeProvider) return [404, { error: 'SSO provider not found' }];
      let diag: dk.GateSsoDiscoveryDiagnostics;
      try {
        diag = await dk.testGateSsoDiscovery(runtimeProvider, ssoFlows.discoveryTestOptions());
      } catch (err) {
        const msg = (err as Error).message || 'OIDC discovery test failed';
        logger('gates').warn`Gate ${gate.phoneNumber}: OIDC discovery test failed for ${params.id} "${runtimeProvider.name}" by ${session.user}: ${msg}`;
        return [200, { ok: false, error: msg }];
      }
      const testedAt = await dk.markGateSsoTested(store, gate.phoneNumber, params.id);
      await reloadSso();
      ssoFlows.invalidate(params.id);
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'sso.test',
        summary: `Tested OIDC discovery for "${runtimeProvider.name}" (${params.id}, ${diag.jwksKeyCount} JWKS key(s))`,
      });
      logger('gates').info`Gate ${gate.phoneNumber}: OIDC discovery tested for ${params.id} "${runtimeProvider.name}" by ${session.user} (jwksKeyCount=${diag.jwksKeyCount})`;
      await gateAlert(
        gate.phoneNumber,
        'Gate SSO discovery tested',
        `${session.user} tested OIDC discovery for "${runtimeProvider.name}" (${params.id}).`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      return [200, {
        ok: true,
        issuerMatch: true,
        issuer: diag.issuer,
        authorizationEndpoint: diag.authorizationEndpoint,
        tokenEndpoint: diag.tokenEndpoint,
        jwksUri: diag.jwksUri,
        jwksCount: diag.jwksKeyCount,
        supportsAuthTime: diag.supportsAuthTime,
        testedAt,
      }];
    })),

    webOnly(route('POST', `${G}/sso/:id/apply-all`, 'gate-admin', async ({ session, gate, params, body }) => {
      const { ssoMode } = parseInput(dk.GateSsoApplyAllSchema, body);
      const { updatedCount, providerName } = await dk.applyGateSsoToAllStaff(store, gate.phoneNumber, params.id, ssoMode);
      await reloadSso();
      ssoFlows.invalidate(params.id);
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'sso.apply_all',
        summary: `Applied SSO provider "${providerName}" (${ssoMode}) to ${updatedCount} staff user(s)`,
      });
      logger('gates').info`Gate ${gate.phoneNumber}: SSO provider ${params.id} "${providerName}" applied (${ssoMode}) to ${updatedCount} staff user(s) by ${session.user}`;
      await gateAlert(
        gate.phoneNumber,
        'Gate SSO applied to staff',
        `${session.user} set SSO provider "${providerName}" (${ssoMode}) for ${updatedCount} staff user(s).`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      return [200, { ok: true, updatedCount, users: await dk.gateUsers(store, gate.phoneNumber) }];
    })),

    // Per-gate outbound email settings (platform default + Reply-To, or per-gate BYO SMTP).
    webOnly(route('GET', `${G}/email`, 'gate-admin', async ({ gate }) => [
      200,
      await dk.getGateEmailSettings(store, gate.phoneNumber, platformEmailCtx),
    ])),

    webOnly(route('PUT', `${G}/email`, 'gate-admin', async ({ session, gate, body }) => {
      const saved = await dk.upsertGateEmailSettings(
        store,
        gate.phoneNumber,
        body,
        session.user,
        platformEmailCtx,
        gateEmailOptions,
      );
      const summary = saved.mode === 'smtp'
        ? `Configured custom SMTP email (${saved.smtp?.host}:${saved.smtp?.port})`
        : 'Updated gate email settings (platform default)';
      await dk.addEvent(store, gate.phoneNumber, {
        user: session.user,
        action: 'email.update',
        summary,
      });
      logger('gates').info`Gate ${gate.phoneNumber}: email settings updated (mode=${saved.mode}) by ${session.user}`;
      await gateAlert(
        gate.phoneNumber,
        'Gate email settings updated',
        `${session.user} ${saved.mode === 'smtp' ? `configured custom SMTP (${saved.smtp?.host}:${saved.smtp?.port})` : 'updated outbound email settings (platform default)'}.`,
        'adminAudit',
      ).catch(logged('email', 'Admin audit alert not sent'));
      return [200, saved];
    })),

    webOnly(route('DELETE', `${G}/email`, 'gate-admin', async ({ session, gate }) => {
      const { deleted, email } = await dk.deleteGateEmailSettings(store, gate.phoneNumber, platformEmailCtx);
      if (deleted) {
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'email.delete',
          summary: 'Reset gate email settings to platform default',
        });
        logger('gates').info`Gate ${gate.phoneNumber}: email settings reset to default by ${session.user}`;
        await gateAlert(
          gate.phoneNumber,
          'Gate email settings reset',
          `${session.user} reset outbound email settings to the platform default.`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
      }
      return [200, { ok: true, email }];
    })),

    webOnly(route('POST', `${G}/email/test`, 'gate-admin', async ({ session, gate }) => {
      if (await overLimit(`email-test:${gate.phoneNumber}`, 5) || await overLimit(`email-test-user:${session.user}`, 5)) {
        return [429, { error: 'Too many test emails sent. Wait a few minutes and try again.' }];
      }
      const user = await dk.getUser(store, session.user);
      if (!user?.email) {
        return [400, { error: 'Add and verify an email address on your account before sending a test email.' }];
      }
      const result = await dk.sendGateTestEmail(store, gate.phoneNumber, user.email, {
        mailer,
        platformFrom: config.email.from,
        siteName: await siteNameOf(gate.phoneNumber),
        ...gateEmailOptions,
      });
      if (result.ok) {
        logger('gates').info`Gate ${gate.phoneNumber}: test email (${result.mode}) sent to ${user.email} by ${session.user}`;
      } else {
        logger('gates').warn`Gate ${gate.phoneNumber}: test email (${result.mode}) failed for ${session.user}: ${result.error}`;
      }
      return [200, result];
    })),

    route('GET', '/api/branding/:token', 'public', async ({ params, reply }) => {
      const logo = await dk.getGateLogoByToken(store, params.token);
      if (!logo) return [404, { error: 'Not found' }];
      return reply
        .type(logo.mime)
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cross-Origin-Resource-Policy', 'same-origin')
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .header('Cache-Control', 'public, max-age=31536000, immutable')
        .send(logo.bytes);
    }),
  ];
}
