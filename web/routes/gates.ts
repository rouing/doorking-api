/**
 * @module web/routes/gates
 *
 * Gates a user can open: adding, leaving, DKS login, gate users and API keys.
 */
import { z } from 'zod';
import * as dk from '../../index.ts';
import { isHumanGateAdmin } from '../auth.ts';
import type { GateSseEvent } from '../context.ts';
import type { Modules } from '../modules.ts';
import { antiPassBackOn } from '../editing.ts';
import { decodeStrictBase64 } from '../jobs.ts';
import {
  checkExpectedRevision,
  computeLoginRevision,
  parseExpectedRevision,
} from '../jobs/helpers.ts';
import { G, parseInput, type Route, route, webOnly } from '../routing.ts';
import type { Gate, Reply } from '../context.ts';
import { logger } from '../../src/logging.ts';
import { bridgeGatePrecheck, verifyBridgeClaim } from './bridges.ts';
import { endOperationForBindingChange } from '../../src/cloud-operations.ts';
import { CloudSidecarError, type CloudSidecarClient } from '../../src/cloud-sidecar-client.ts';
import type { DiscoverEntrySystem } from '../../src/cloud-wire.ts';

const SELF_EDIT_ERROR =
  'You cannot edit your own account from Gate Users. Use User Settings instead.';
const LOGO_BODY_LIMIT = 1536 * 1024;
const LOCAL_SERIAL_BODY_LIMIT = 512 * 1024;
const LogoModeSchema = z.enum(['with_name', 'replace_name'], {
  message: 'Logo display mode must be "with_name" or "replace_name"',
});
const LogoSlotSchema = z.enum(dk.LOGO_SLOTS, {
  message: 'Branding slot must be "icon", "icon_dark", "banner", or "banner_dark"',
});
const LogoUploadBodySchema = z.object({
  data: z.string({ message: 'Logo image data is required' }).min(1, 'Logo image data is required'),
  contentType: z.enum(['image/png', 'image/jpeg', 'image/webp'], {
    message: 'Logo must be a PNG, JPEG, or WebP image',
  }),
  slot: LogoSlotSchema.optional(),
  logoMode: LogoModeSchema.optional(),
  slug: z.string().nullable().optional(),
});
const LogoSettingsBodySchema = z.object({
  logoMode: LogoModeSchema.optional(),
  slug: z.string().nullable().optional(),
});

const CLOUD_WEB_DISABLED_ERROR = 'DK Cloud web integration is not enabled on this server.';
const AddGateDiscoverBodySchema = z.strictObject({
  dksUser: z.string({ message: 'DKS user is required' }).trim().min(1, 'DKS user is required'),
  dksPassword: z.string({ message: 'DKS password is required' }).min(1, 'DKS password is required'),
  phoneNumber: z.string().optional(),
  masterCode: z.string().optional(),
});
const EditGateDiscoverBodySchema = z.strictObject({
  dksUser: z.string().trim().min(1, 'DKS user cannot be blank').optional(),
  dksPassword: z.string().min(1, 'DKS password cannot be blank').optional(),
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
  const {
    areaCodesFallback,
    asGate,
    baseCapsOf,
    capsOf,
    cloudSidecar,
    client,
    connTypeChangeRefusal,
    config,
    defaults,
    domainResolver,
    effectiveRelayLabels,
    eligibleSocialResidentGates,
    firmwareRangeOf,
    gateBindingPayload,
    gateEmailOptions,
    gateEvents,
    gateFor,
    gateInfo,
    HUB_ORIGIN,
    logged,
    loginInfo,
    mailer,
    NO_EMAIL,
    NO_GATE,
    objectField,
    prefsOf,
    PUBLIC_HOSTS,
    serial,
    siteNameOf,
    store,
    transportHooks,
  } = modules.context;
  const {
    allSsoProviders,
    clearFailures,
    gateSsoCallbackBaseUrl,
    gateSsoRedirectUris,
    openSseStream,
    overLimit,
    reloadDomains,
    reloadSso,
    ssoFlows,
  } = modules.auth;
  const {
    accessEmail,
    appUrlForGate,
    canSendForGate,
    gateAlert,
    gateName,
    mailOrFail,
    mailTo,
    securityAlert,
    sendInvite,
    sendShareInviteEmail,
    sendVerification,
  } = modules.mail;
  const callerIsServerAdmin = async (username: string, isApiKey: boolean): Promise<boolean> =>
    !isApiKey && Boolean((await dk.getUser(store, username))?.isServerAdmin);
  const closeStreamsAndEmailRoleChange = async (
    phoneNumber: string,
    targetUsername: string,
    actorUsername: string,
    newRole: dk.GateRole,
  ): Promise<void> => {
    gateEvents.closeForUser(targetUsername, phoneNumber);
    const [name, site] = await Promise.all([gateName(phoneNumber), siteNameOf(phoneNumber)]);
    await accessEmail(
      targetUsername,
      (user) =>
        dk.messages.roleChanged(
          appUrlForGate(phoneNumber),
          user.username,
          actorUsername,
          name,
          roleText(newRole),
          { brandName: site || undefined },
        ),
      phoneNumber,
    );
  };
  type LockedGateUserGuard =
    | { ok: false; reply: Reply }
    | {
        ok: true;
        targetRow: {
          username: string;
          is_server_admin: boolean;
          email: string | null;
          password_hash: string;
        };
        lockedRole: dk.GateRole | null;
        portalRows: Array<{ code: string; email: string }>;
      };
  const lockAndGuardGateUser = async (
    tx: dk.Store,
    phone: string,
    target: string,
    actorUsername: string,
    actorIsServerAdmin: boolean,
    opts: {
      requireAccess: boolean;
      checkShared: boolean;
      lockGateForUpdate?: boolean;
      lockPortal?: boolean;
      skipGuardsForNewMember?: boolean;
    },
  ): Promise<LockedGateUserGuard> => {
    const phoneKey = dk.phoneDigits(phone);
    // Global lock order (A4-04): managed_gates -> resident_portal -> users -> gate_share_invites.
    await dk.one(
      tx,
      opts.lockGateForUpdate
        ? 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE'
        : 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR KEY SHARE',
      [phoneKey],
    );
    const portalRows = opts.lockPortal
      ? await dk.all<{ code: string; email: string }>(
          tx,
          'SELECT code, email FROM resident_portal WHERE phone = $1 AND username = $2 ORDER BY code FOR UPDATE',
          [phoneKey, target],
        )
      : [];
    const lockedUsers = await dk.all<{
      username: string;
      is_server_admin: boolean;
      email: string | null;
      password_hash: string;
    }>(
      tx,
      'SELECT username, is_server_admin, email, password_hash FROM users WHERE username = ANY($1::text[]) ORDER BY username FOR UPDATE',
      [[...new Set([target, actorUsername])].sort()],
    );
    const targetRow = lockedUsers.find((u) => u.username === target);
    const lockedRole = targetRow ? await dk.accessOf(tx, phoneKey, target) : null;
    if (opts.requireAccess && (!targetRow || !lockedRole)) {
      return { ok: false, reply: [404, { error: `"${target}" has no access to this gate` }] };
    }
    if (!targetRow || (!lockedRole && opts.skipGuardsForNewMember)) {
      return {
        ok: true,
        targetRow: targetRow ?? {
          username: target,
          is_server_admin: false,
          email: null,
          password_hash: '',
        },
        lockedRole,
        portalRows,
      };
    }
    if (targetRow.is_server_admin && !actorIsServerAdmin) {
      return {
        ok: false,
        reply: [
          403,
          {
            error: 'Only a server administrator can modify a server administrator account.',
            code: 'SERVER_ADMIN_REQUIRED',
          },
        ],
      };
    }
    if (opts.checkShared && !actorIsServerAdmin) {
      const otherAccess = await dk.one(
        tx,
        'SELECT 1 AS x FROM gate_access WHERE username = $1 AND phone <> $2 LIMIT 1',
        [target, phoneKey],
      );
      const otherPortal = await dk.one(
        tx,
        'SELECT 1 AS x FROM resident_portal WHERE username = $1 AND enabled = TRUE AND phone <> $2 LIMIT 1',
        [target, phoneKey],
      );
      if (otherAccess || otherPortal) {
        return {
          ok: false,
          reply: [
            409,
            {
              error:
                'This account has access to multiple gates and cannot be modified by a single-gate administrator.',
              code: 'USER_SHARED_ACROSS_GATES',
            },
          ],
        };
      }
    }
    return { ok: true, targetRow, lockedRole, portalRows };
  };
  const platformEmailCtx: dk.PlatformEmailContext = {
    enabled: Boolean(mailer),
    from: config.email.from,
  };
  const { gateConfigFrom } = modules.editing;
  const { snapRunOf } = modules.snapshots;
  const {
    accountBusy,
    acquireAccount,
    applyResidentsPull,
    applyResidentsPullLocked,
    lockKeyOf,
    addingJobOf,
    currentJob,
    runGateConnectionChange,
    jobStatusFor,
    publicJobFor,
    pulledMode,
    recordGateState,
    releaseAccount,
    requireSameConnection,
    roleText,
    startLoginCheck,
    startPull,
  } = modules.jobs;
  /**
   * Asks DKS Cloud whether a DKS login works: null when it does, else the reply to send (502: DKS Cloud failed).
   *
   * @param dksUser - DKS Cloud account username.
   * @param dksPassword - DKS Cloud account password.
   * @returns Promise resolving to `Reply | null`.
   */
  async function dksLoginRefusal(dksUser: string, dksPassword: string): Promise<Reply | null> {
    let reply;
    try {
      reply = String(await client().checkLogin(dksUser, dksPassword)).trim();
    } catch (err) {
      return [502, { error: `DKS Cloud: ${(err as Error).message}` }];
    }
    return reply === 'OK'
      ? null
      : [400, { error: `DKS Cloud refused that DKS user and password: ${reply || 'no reply'}` }];
  }

  const discoverLimiter = dk.createPgRateLimiter(store.pool, {
    keyPrefix: 'dk_cloud_discover',
    points: 10,
    duration: 60,
    failClosed: true,
    schemaName: store.schema,
  });

  function cloudSidecarOrReply():
    { ok: true; client: CloudSidecarClient } | { ok: false; reply: Reply } {
    if (!config.cloudWeb.enabled || !cloudSidecar) {
      return {
        ok: false,
        reply: [403, { error: CLOUD_WEB_DISABLED_ERROR, code: 'CLOUD_WEB_DISABLED' }],
      };
    }
    return { ok: true, client: cloudSidecar };
  }

  function mapDiscoverError(err: unknown): Reply {
    if (err instanceof CloudSidecarError) {
      // 400, not 401: to every client a 401 means its own session here has ended.
      if (err.code === 'AUTH_FAILED') {
        return [400, { error: 'DK Cloud rejected those credentials.', code: 'AUTH_FAILED' }];
      }
      if (err.code === 'SIDECAR_BUSY' || err.statusCode === 503) {
        return [
          503,
          {
            error: 'DK Cloud is busy right now. Try again in a moment.',
            code: 'SIDECAR_BUSY',
          },
        ];
      }
      if (err.code === 'TIMEOUT' || err.code === 'SIDECAR_TIMEOUT' || err.statusCode === 504) {
        return [504, { error: 'DK Cloud timed out while listing entry systems.', code: 'TIMEOUT' }];
      }
      return [
        502,
        {
          error: 'Could not reach DK Cloud right now. Try again shortly.',
          code: 'CLOUD_WEB_UNAVAILABLE',
        },
      ];
    }
    return [
      502,
      {
        error: 'Could not reach DK Cloud right now. Try again shortly.',
        code: 'CLOUD_WEB_UNAVAILABLE',
      },
    ];
  }

  async function verifyDkCloudBinding(
    credentials: { username: string; password: string },
    binding: { entrySystemId: string; wirePhone: string; masterCode: string },
  ): Promise<Reply | null> {
    const sidecar = cloudSidecarOrReply();
    if (!sidecar.ok) return sidecar.reply;
    let systems: DiscoverEntrySystem[];
    try {
      systems = (await sidecar.client.discover(credentials)).systems;
    } catch (err) {
      return mapDiscoverError(err);
    }
    const target = systems.find((sys) => sys.id === binding.entrySystemId);
    if (!target) {
      return [
        400,
        {
          error: `DK Cloud entry system "${binding.entrySystemId}" was not found on that login.`,
        },
      ];
    }
    const expectedPhone = dk.phoneDigits(binding.wirePhone);
    const actualPhone = dk.phoneDigits(target.systemPhone);
    if (!expectedPhone || actualPhone !== expectedPhone) {
      return [
        400,
        { error: 'The selected DK Cloud entry system phone number does not match this gate.' },
      ];
    }
    if (target.masterCode.trim() !== binding.masterCode.trim()) {
      return [
        400,
        { error: 'The selected DK Cloud entry system master code does not match this gate.' },
      ];
    }
    if (!target.usable) {
      const rawStatus = target.status.trim();
      const rawPermission = target.permission.trim();
      if (target.unusableReason === 'status') {
        return [
          400,
          {
            error:
              rawStatus === ''
                ? 'The selected DK Cloud entry system is not active and cannot be enabled.'
                : `The selected DK Cloud entry system is not active and cannot be enabled. DoorKing reports a status this program does not know: "${rawStatus}".`,
          },
        ];
      }
      if (target.unusableReason === 'permission') {
        return [
          400,
          {
            error:
              rawPermission === ''
                ? 'The selected DK Cloud login does not have writable access to that entry system.'
                : `The selected DK Cloud login does not have writable access to that entry system. DoorKing reports an access right this program does not know: "${rawPermission}".`,
          },
        ];
      }
      return [400, { error: 'The selected DK Cloud entry system cannot be enabled.' }];
    }
    return null;
  }

  /**
   * The stored link fields of a checked GateLink, without the empty ones.
   *
   * @param link - From dk.checkGateLink / dk.mergeGateLogin.
   * @returns dksPhone, netHost, netPort, serialDevice, serialBaud (only those set).
   */
  function linkFields(
    link: ReturnType<typeof dk.checkGateLink>,
  ): Pick<
    dk.GateRecord,
    'dksPhone' | 'netHost' | 'netPort' | 'serialDevice' | 'serialBaud' | 'bridgeDevice'
  > {
    return {
      ...(link.dksPhone && { dksPhone: link.dksPhone }),
      ...(link.netHost && { netHost: link.netHost }),
      ...(link.netPort && { netPort: link.netPort }),
      ...(link.serialDevice && { serialDevice: link.serialDevice }),
      ...(link.serialBaud && { serialBaud: link.serialBaud }),
      ...(link.bridgeDevice && { bridgeDevice: link.bridgeDevice }),
    };
  }

  /**
   * The board profile inputs of a request, checked for the family. An absent key keeps the stored input when one is
   * given and is Not set otherwise; null or a blank string clears it.
   *
   * @param systemFamily - The gate's family.
   * @param raw - The request body or query.
   * @param [stored] - The gate's stored inputs (Gate login).
   * @returns The checked inputs.
   * @throws HTTP 400 on a bad input or a revision without a model.
   */
  function checkedProfile(
    systemFamily: dk.SystemFamily,
    raw: Record<string, unknown>,
    stored?: dk.ProfileInputs,
  ): dk.ProfileInputs {
    const profile: dk.ProfileInputs = {
      boardModel:
        stored && raw.boardModel === undefined
          ? stored.boardModel
          : dk.checkBoardModel(raw.boardModel, dk.getFamilyAdapter(systemFamily).models),
      boardRevision:
        stored && raw.boardRevision === undefined
          ? stored.boardRevision
          : dk.checkBoardRevision(raw.boardRevision),
      memPlus:
        stored && raw.memPlus === undefined
          ? stored.memPlus
          : dk.checkMemPlus(raw.memPlus, dk.familySupportsMemPlus(systemFamily)),
    };
    if (
      !stored ||
      profile.boardModel !== stored.boardModel ||
      profile.boardRevision !== stored.boardRevision
    ) {
      dk.checkProfileCombination(profile);
    }
    return profile;
  }

  /**
   * The refusal of an Add Gate serial baud rate the board profile does not offer.
   *
   * @param gate - The new gate's family, connection type and board profile.
   * @param serialBaud - The checked rate, or null on a type without one.
   * @returns The 400 reply, or null.
   */
  function addGateBaudRefusal(
    gate: Parameters<typeof capsOf>[0],
    serialBaud: number | null,
  ): Reply | null {
    if (serialBaud === null || capsOf(gate).serialBauds.includes(serialBaud)) return null;
    return [400, { error: dk.profileUnsupportedMessage(gate, 'serialBauds') }];
  }

  /**
   * The refusal of a Gate login request whose board profile would take away what the gate uses: Anti-Pass Back or
   * Tracker while on, 255 area codes while the gate's setting is 255, the serial baud rate the request leaves, or a
   * relay that is recorded as held. Compared with the capabilities before the change; reads the database only, and
   * runs inside the gate's lock (so it never asks whether the account is busy).
   *
   * @param gate - The stored gate.
   * @param profile - The inputs the request leaves (checkedProfile with the stored gate).
   * @param connType - The connection type the request leaves.
   * @param serialBaud - The serial baud rate the request leaves, or null on a type without one.
   * @returns The 409 text, or null.
   */
  async function profileChangeRefusal(
    gate: Gate,
    profile: dk.ProfileInputs,
    connType: dk.ConnType,
    serialBaud: number | null,
    db: dk.Store = store,
    serialBaudExplicit = true,
  ): Promise<string | null> {
    const before = capsOf(gate);
    const after = capsOf({ ...gate, ...profile });
    const reasons: string[] = [];
    const apbRemoved = before.supportsApb && !after.supportsApb;
    const trackerRemoved = before.supportsTracker && !after.supportsTracker;
    const mode255Removed = before.areaCodeModes.includes(255) && !after.areaCodeModes.includes(255);
    if (apbRemoved || trackerRemoved || mode255Removed) {
      const prefs = await prefsOf(gate.phoneNumber, db);
      if (apbRemoved && antiPassBackOn(prefs.gateConfig)) {
        reasons.push(
          'Anti-Pass Back is on for this gate, and the new board profile does not have it. Turn Anti-Pass Back off first.',
        );
      }
      if (trackerRemoved && prefs.tracker?.enabled) {
        reasons.push(
          'Tracker is on for this gate, and the new board profile does not have it. Turn Tracker off first.',
        );
      }
      if (
        mode255Removed &&
        dk.areaCodeLimit(prefs.gateConfig?.areaCodes || areaCodesFallback(gate)) === 255
      ) {
        reasons.push(
          'This gate is set to 255 area codes, and the new board profile cannot hold them. Change Area codes to 10 first.',
        );
      }
    }
    const afterBauds = capsOf({ ...gate, ...profile, connType }).serialBauds;
    const checkBaud =
      serialBaudExplicit ||
      connType !== gate.connType ||
      (serialBaud !== null && before.serialBauds.includes(serialBaud));
    if (serialBaud !== null && checkBaud && !afterBauds.includes(serialBaud)) {
      reasons.push(dk.profileUnsupportedMessage({ ...gate, ...profile }, 'serialBauds'));
    }
    // The relays the current capabilities offer and the new ones do not.
    const allRelays =
      (before.liveRelays && !after.liveRelays) || (before.localRelays && !after.localRelays);
    const relay0 = before.supportsRelay0 && !after.supportsRelay0;
    const fewer = after.maxRelays < before.maxRelays;
    if (allRelays || relay0 || fewer) {
      const holds = (await dk.listRelayHolds(db, gate.phoneNumber)).filter(
        ({ relay }) => allRelays || (relay0 && relay === 0) || (fewer && relay >= after.maxRelays),
      );
      if (holds.length)
        reasons.push(dk.relayHoldRefusal(holds, await effectiveRelayLabels(gate, { db })));
    }
    return reasons.length ? reasons.join(' ') : null;
  }

  /** The History event, log line and admin alert of a saved board profile. */
  async function auditProfileChange(user: string, phone: string): Promise<void> {
    await dk.addEvent(store, phone, {
      user,
      action: 'login',
      summary: "Changed the gate's board profile",
    });
    logger('gates').info`${user} changed the board profile of gate ${phone}`;
    await gateAlert(
      phone,
      'Gate board profile changed',
      `${user} changed the gate's board profile.`,
      'adminAudit',
    ).catch(logged('email', 'Admin audit alert not sent'));
  }

  /**
   * The gate configuration a new gate is stored with. Anti-Pass Back on is refused when the board profile takes it
   * away. On a family with area codes, an "Area codes" value the board cannot hold is refused (a blank one counts as
   * the setting it falls back to), and a gate whose family cannot hold the server default stores that fallback.
   *
   * @param raw - The posted gateConfig.
   * @param gate - The new gate's family, connection type and board profile.
   * @returns The gate configuration.
   * @throws HTTP 400 on a bad value.
   */
  function addGateConfig(
    raw: Record<string, unknown>,
    gate: Parameters<typeof capsOf>[0],
  ): Record<string, string> {
    const cfg = gateConfigFrom(raw);
    const caps = capsOf(gate);
    if (cfg.antiPassBack === 'Y' && baseCapsOf(gate).supportsApb && !caps.supportsApb) {
      throw dk.httpError(dk.profileUnsupportedMessage(gate, 'supportsApb'), 409);
    }
    if (!caps.supportsAreaCodes) return cfg;
    const fallback = areaCodesFallback(gate);
    const setting = cfg.areaCodes || fallback;
    if (!caps.areaCodeModes.includes(dk.areaCodeLimit(setting))) {
      throw dk.httpError(`This gate's board cannot be set to ${setting}`, 400);
    }
    if (!cfg.areaCodes && fallback !== defaults.areaCodes) cfg.areaCodes = fallback;
    return cfg;
  }

  return [
    // The gate the web UI has open (restored on page reload). API clients can ignore it.
    route(
      'PUT',
      '/api/session/gate',
      'user',
      async ({ session, body }) => {
        const gate = await gateFor(session, dk.checkPhone(body.phoneNumber));
        if (!(await dk.setSessionGate(store, session.tokenHash, gate.phoneNumber, session.user)))
          return [404, { error: NO_GATE }];
        if (session.gate !== gate.phoneNumber)
          logger('session').info`${session.user} opened gate ${gate.phoneNumber}`;
        return [200, { gate: await gateInfo(gate) }];
      },
      { socialAllowed: 'all' },
    ),

    route(
      'DELETE',
      '/api/session/gate',
      'user',
      async ({ session }) => {
        await dk.setSessionGate(store, session.tokenHash, null);
        return [200, { ok: true }];
      },
      { socialAllowed: 'all' },
    ),

    // The gates the signed-in user may open, with their role (never master codes or DKS logins).
    route(
      'GET',
      '/api/gates',
      'user',
      async ({ session }) => {
        const list =
          session.authClass === 'social_resident'
            ? await eligibleSocialResidentGates(session.user)
            : await dk.userGates(store, session.user);
        const phones = list.map((g) => g.phoneNumber);
        const [logos, domains] = await Promise.all([
          dk.getGateLogoMetaMap(store, phones),
          dk.getVerifiedDomainsMap(store, phones),
        ]);
        return [
          200,
          {
            gates: await Promise.all(
              list.map((g) =>
                gateInfo(g, logos.get(g.phoneNumber) ?? null, domains.get(g.phoneNumber) ?? null),
              ),
            ),
          },
        ];
      },
      { socialAllowed: 'all' },
    ),

    // Adds a gate: { phoneNumber?, masterCode, systemFamily, connType?, dksUser, dksPassword, dksPhone?, netHost?, netPort?,
    // serialDevice?, serialBaud?, boardModel?, boardRevision?, memPlus?, gateConfig }. The board profile is optional; a
    // serialBaud it does not offer is 400, and an omitted one is the highest it offers. DKS Cloud gates need the DKS login (checked first); network_tcp / rs232 gates need a target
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
        return [
          400,
          {
            error:
              'Local RS-232 gates must be added via POST /api/gates/local-serial with an initial Web Serial pull.',
          },
        ];
      }
      const profiled = { connType, systemFamily, ...checkedProfile(systemFamily, body) };
      const direct = dk.isDirectConnType(connType);
      const masterCode = dk.checkMasterCode(body.masterCode);
      if (!direct && (!dk.bodyText(body.dksUser, 'dksUser').trim() || !body.dksPassword)) {
        return [400, { error: "The gate's DKS user and password are required" }];
      }
      let bridgeClaim: dk.BridgeClaim | undefined;
      if (connType === 'serial_bridge') {
        if (!config.transports.bridge.enabled)
          return [403, { error: dk.BRIDGES_OFF, code: 'BRIDGES_OFF' }];
        const verified = await verifyBridgeClaim(modules, session.user, {
          deviceId: body.bridgeDevice,
          claimCode: body.bridgeClaimCode,
          name: body.bridgeName ?? 'Serial Bridge',
        });
        if (Array.isArray(verified)) return verified;
        bridgeClaim = verified;
      }
      const link = dk.checkGateLink(
        body as Omit<dk.GateInput, 'phoneNumber' | 'masterCode'>,
        connType,
        systemFamily,
        capsOf(profiled).serialBauds,
      );
      const baudRefused = addGateBaudRefusal(profiled, link.serialBaud);
      if (baudRefused) return baudRefused;
      const target = linkFields(link);
      if (direct)
        await dk.validateGateTarget(
          { phoneNumber: '', systemFamily, connType, ...target },
          config.transports,
          transportHooks,
        );
      const given =
        body.phoneNumber === undefined || body.phoneNumber === null || body.phoneNumber === ''
          ? direct || target.dksPhone
            ? null
            : dk.checkPhone(body.phoneNumber)
          : dk.checkPhone(body.phoneNumber);
      let phoneNumber: string;
      if (given && target.dksPhone && (await dk.gateKeyTaken(store, given))) {
        phoneNumber = await dk.allocateSyntheticGateKey(store);
      } else if (given && (await dk.gateExists(store, given))) {
        return [409, { error: dk.ALREADY_ADDED }];
      } else {
        phoneNumber = given ?? (await dk.allocateSyntheticGateKey(store));
      }
      if (target.dksPhone === phoneNumber) delete target.dksPhone;
      const overlay = dk.checkDkCloudOverlay(body, capsOf(profiled).supportsDkCloud);
      const record = {
        phoneNumber,
        masterCode,
        dksUser: link.user,
        dksPassword: link.pw,
        boardInfo: null,
        ...profiled,
        ...target,
        dkCloudEnabled: overlay.dkCloudEnabled,
        ...(overlay.dkCloudEntrySystemId && { dkCloudEntrySystemId: overlay.dkCloudEntrySystemId }),
      };
      const gateConfig = addGateConfig(objectField(body, 'gateConfig') || {}, record);
      const adding = asGate(
        {
          ...record,
          addedBy: session.user,
          addedAt: new Date().toISOString(),
        },
        'admin',
        session.user,
      );
      const busyError = direct
        ? 'A gate connection is running on this connection target. Try again when it finishes.'
        : 'A gate connection is running with this DKS login. Try again when it finishes.';
      if (await accountBusy(adding)) return [409, { error: busyError }];
      if (!direct) {
        const refused = await dksLoginRefusal(link.user, link.pw);
        if (refused) return refused;
      }
      if (overlay.dkCloudEnabled && overlay.dkCloudEntrySystemId) {
        const bindingRefused = await verifyDkCloudBinding(
          { username: link.user, password: link.pw },
          {
            entrySystemId: overlay.dkCloudEntrySystemId,
            wirePhone: dk.wirePhoneOf({ phoneNumber, dksPhone: target.dksPhone }),
            masterCode,
          },
        );
        if (bindingRefused) return bindingRefused;
      }
      await dk.beginAddGate(
        store,
        {
          ...record,
          dksPhone: target.dksPhone ?? '',
          dkCloudEnabled: overlay.dkCloudEnabled,
          dkCloudEntrySystemId: overlay.dkCloudEntrySystemId,
        },
        session.user,
        bridgeClaim,
      );
      const claim = await acquireAccount(adding).catch(async (err: unknown) => {
        await dk.deletePendingGate(store, phoneNumber);
        if (err && typeof err === 'object' && 'status' in err && err.status === 409) return null;
        throw err;
      });
      if (!claim) return [409, { error: 'Try again in a moment.' }];
      if (currentJob(phoneNumber).state === 'running') {
        releaseAccount(claim);
        await dk.deletePendingGate(store, phoneNumber);
        return [409, { error: 'Try again in a moment.' }];
      }
      if (bridgeClaim) modules.bridges.promotePendingToRegistered(bridgeClaim.id, 'assigned');
      logger('gates').info`${session.user} is adding gate ${phoneNumber} (${connType})`;
      try {
        void startPull(
          adding,
          'residents',
          claim,
          { adding: true },
          { prepare: () => dk.setPrefs(store, phoneNumber, { gateConfig }) },
        );
      } catch (err) {
        releaseAccount(claim);
        await dk.deletePendingGate(store, phoneNumber);
        throw err;
      }
      return [202, { ok: true, phoneNumber }];
    }),

    // Adds a Local RS-232 (Web Serial) gate synchronously using an initial board image pulled locally
    // by the desktop browser. Dedicated 512 KB route so POST /api/gates keeps its strict 10 KB body limit. The board
    // profile and serialBaud are checked as on POST /api/gates.
    webOnly(
      route(
        'POST',
        '/api/gates/local-serial',
        'user',
        async ({ session, body }) => {
          if (await dk.isResidentOnlyUser(store, session.user)) {
            return [403, { error: 'Staff access is required to add a gate.' }];
          }
          if (await overLimit(`add-gate:${session.user}`, 5)) {
            return [429, { error: 'Too many gate-add attempts. Try again in a few minutes.' }];
          }
          const systemFamily = dk.checkSystemFamily(body.systemFamily);
          dk.checkConnTypeForFamily('local_serial', systemFamily);
          const adapter = dk.getFamilyAdapter(systemFamily);
          const masterCode = dk.checkMasterCode(body.masterCode);
          const profiled = {
            connType: 'local_serial' as const,
            systemFamily,
            ...checkedProfile(systemFamily, body),
          };
          const serialBaud = dk.checkSerialBaud(
            body.serialBaud,
            dk.highestSerialBaud(capsOf(profiled).serialBauds),
          );
          const baudRefused = addGateBaudRefusal(profiled, serialBaud);
          if (baudRefused) return baudRefused;
          const imageBuf = decodeStrictBase64(
            body.initialImageB64,
            adapter.imageSizeBytes,
            'initialImageB64',
          );
          let files: dk.BoardFiles;
          try {
            files = adapter.directory.unpackLocalSyncImage(imageBuf);
          } catch (err) {
            throw dk.httpError((err as Error).message, 400);
          }
          const gateConfig = addGateConfig(objectField(body, 'gateConfig') || {}, profiled);
          let boardInfo: dk.BoardInfo | null = null;
          if (body.boardInfo !== undefined && body.boardInfo !== null) {
            boardInfo = dk.parseBoardInfo(body.boardInfo);
            if (!boardInfo) return [400, { error: 'Invalid boardInfo payload' }];
          }
          const given =
            body.phoneNumber === undefined || body.phoneNumber === null || body.phoneNumber === ''
              ? null
              : dk.checkPhone(body.phoneNumber);
          if (given && (await dk.gateExists(store, given))) {
            return [409, { error: dk.ALREADY_ADDED }];
          }
          const phoneNumber = given ?? (await dk.allocateSyntheticGateKey(store));
          await dk.beginAddGate(
            store,
            { phoneNumber, masterCode, dksUser: '', dksPassword: '', serialBaud, ...profiled },
            session.user,
          );
          try {
            await dk.setPrefs(store, phoneNumber, { gateConfig });
            if (boardInfo) await dk.setGateBoardInfo(store, phoneNumber, boardInfo);
            const mode = await pulledMode(phoneNumber, files);
            await recordGateState(phoneNumber, files, mode, masterCode, systemFamily);
            const adding = asGate(
              {
                phoneNumber,
                masterCode,
                dksUser: '',
                dksPassword: '',
                boardInfo,
                serialBaud,
                ...profiled,
                dkCloudEnabled: false,
                addedBy: session.user,
                addedAt: new Date().toISOString(),
              },
              'admin',
              session.user,
            );
            await applyResidentsPull(adding, files, mode, () => {});
            await dk.confirmGate(store, phoneNumber, session.user);
            await dk.addEvent(store, phoneNumber, {
              user: session.user,
              action: 'pull',
              what: 'residents',
              summary: 'Pulled residents (gate added, Web Serial)',
              result: 'done',
            });
            logger('gates')
              .info`${session.user} added local_serial gate ${phoneNumber} (${systemFamily})`;
          } catch (err) {
            await dk.deletePendingGate(store, phoneNumber).catch(() => {});
            throw err;
          }
          return [201, { ok: true, phoneNumber, added: true }];
        },
        { bodyLimit: LOCAL_SERIAL_BODY_LIMIT },
      ),
    ),

    // The connection that checks the gate the user is adding (or the last one, once finished): { job } or { job: null }.
    route('GET', '/api/gate-add', 'user', ({ session }) => {
      const found = addingJobOf(session.user);
      if (!found) return [200, { job: null }];
      const { account: _account, lease: _lease, ...job } = found; // account: the DKS login
      return [200, { job }];
    }),

    // The capabilities a new gate would have: ?systemFamily=&connType=&boardModel=&boardRevision=&memPlus=, checked as
    // Add Gate checks them; no gate is needed. An omitted connType answers for the family's first allowed type, so a
    // form learns that list before it holds a valid type. { capabilities, firmwareRange } (firmwareRange null on 1812).
    route('GET', '/api/gate-capabilities', 'user', ({ req }) => {
      const query = (req.query || {}) as Record<string, unknown>;
      const systemFamily = dk.checkSystemFamily(query.systemFamily);
      const fallbackConnType = query.fallbackConnType === 'true' || query.fallbackConnType === '1';
      const allowed = dk.familyAllowedConnTypes(systemFamily);
      const firstAllowed = allowed[0];
      if (!firstAllowed) throw dk.httpError('No connection types configured for gate family', 500);
      let connType: dk.ConnType;
      if (query.connType === undefined || query.connType === '') {
        connType = firstAllowed;
      } else if (fallbackConnType) {
        const candidate =
          typeof query.connType === 'string' &&
          (dk.CONN_TYPES as readonly string[]).includes(query.connType)
            ? (query.connType as dk.ConnType)
            : null;
        connType = candidate && allowed.includes(candidate) ? candidate : firstAllowed;
      } else {
        connType = dk.checkConnTypeForFamily(dk.checkConnType(query.connType), systemFamily);
      }
      let dkCloudEnabled = false;
      if (query.dkCloudEnabled !== undefined && query.dkCloudEnabled !== '') {
        if (query.dkCloudEnabled === 'true' || query.dkCloudEnabled === '1') {
          dkCloudEnabled = true;
        } else if (query.dkCloudEnabled === 'false' || query.dkCloudEnabled === '0') {
          dkCloudEnabled = false;
        } else {
          throw dk.httpError('dkCloudEnabled must be true or false', 400);
        }
      }
      const capabilities = capsOf({
        connType,
        systemFamily,
        dkCloudEnabled,
        ...checkedProfile(systemFamily, query),
      });
      return [
        200,
        {
          ...(fallbackConnType && { connType }),
          capabilities,
          firmwareRange: firmwareRangeOf(systemFamily),
        },
      ];
    }),

    route('GET', G, 'gate', async ({ gate }) => [200, await gateInfo(gate)]),

    // Foreground real-time SSE stream for gate job progress, relay state changes, and snapshot runs.
    route('GET', `${G}/events`, 'gate', async ({ session, gate, req, reply }) => {
      // Subscribe before reading the gate so no committed change can fall between SELECT and subscribe.
      const buffered: GateSseEvent[] = [];
      let dispatch: (ev: GateSseEvent) => void = (ev) => {
        buffered.push(ev);
      };
      let closedEarly = false;
      let closeStream: (() => void) | null = null;
      const user = session.apiKey ? `api-id:${session.apiKey.id}` : session.user;
      const unsubscribe = gateEvents.subscribe(gate.phoneNumber, (ev) => dispatch(ev), {
        account: lockKeyOf(gate),
        user,
        close: () => {
          closedEarly = true;
          closeStream?.();
        },
      });
      let freshRec: dk.GateRecord | null;
      let freshRole: dk.GateRole | null;
      try {
        [freshRec, freshRole] = await Promise.all([
          dk.getGate(store, gate.phoneNumber),
          session.apiKey
            ? Promise.resolve(gate.role)
            : dk.accessOf(store, gate.phoneNumber, session.user),
        ]);
      } catch (err) {
        unsubscribe();
        throw err;
      }
      if (
        closedEarly ||
        req.raw.destroyed ||
        reply.raw.destroyed ||
        !freshRole ||
        freshRole === 'resident' ||
        freshRole !== gate.role
      ) {
        unsubscribe();
        return [403, { error: 'Access revoked' }];
      }
      if (!freshRec) {
        unsubscribe();
        return [404, { error: 'Gate not found' }];
      }
      const freshGate = asGate(freshRec, freshRole, gate.actor);
      gateEvents.setSubscriberAccount(unsubscribe, lockKeyOf(freshGate));
      return openSseStream({
        req,
        reply,
        gate: freshGate,
        session,
        requireStaff: true,
        unsubscribe,
        onCloseReady: (cleanup) => {
          closeStream = cleanup;
        },
        onStart: (writeEvent) => {
          const initialHumanAdmin = isHumanGateAdmin(session, freshGate);
          let adminEventChain = Promise.resolve();
          const writeOneEvent = (ev: GateSseEvent, adminAllowed: boolean) => {
            if (ev.type === 'gate') writeEvent('gate', ev.gate);
            if (ev.type === 'job') {
              const liveJob = currentJob(freshGate.phoneNumber);
              const jobPayload =
                adminAllowed && liveJob.id !== undefined && liveJob.id === ev.job.id
                  ? publicJobFor(freshGate, { isAdmin: true })
                  : ev.job;
              writeEvent('job', { job: jobPayload, status: ev.status });
            }
            if (ev.type === 'snapshot') writeEvent('snapshot', { run: ev.run });
            if (ev.type === 'status') writeEvent('status', ev.status);
            if (ev.type === 'relay') writeEvent('relay', { reason: ev.reason });
          };
          const emitLive = (ev: GateSseEvent) => {
            if (!initialHumanAdmin) {
              writeOneEvent(ev, false);
              return;
            }
            // Re-check current role before emitting privileged job events so a demotion race never leaks details.
            const task = adminEventChain.then(async () => {
              if (closedEarly || req.raw.destroyed || reply.raw.destroyed) return;
              if (ev.type !== 'job') {
                writeOneEvent(ev, false);
                return;
              }
              const liveRole = await dk.accessOf(store, freshGate.phoneNumber, session.user);
              if (liveRole !== 'admin') {
                writeOneEvent(ev, false);
                closeStream?.();
                return;
              }
              writeOneEvent(ev, true);
            });
            adminEventChain = task.catch((err) => {
              logger('api').warn`SSE role check failed: ${(err as Error).message}`;
              writeOneEvent(ev, false);
            });
            gateEvents.trackAuthCheck(adminEventChain);
          };
          writeEvent('gate', gateBindingPayload(freshRec));
          const initialStatus = jobStatusFor(freshGate);
          writeEvent('job', {
            job: publicJobFor(freshGate, { isAdmin: initialHumanAdmin }),
            status: initialStatus,
          });
          writeEvent('status', initialStatus);
          const currentSnap = snapRunOf(gate.phoneNumber);
          if (currentSnap) writeEvent('snapshot', { run: currentSnap });
          dispatch = emitLive;
          for (const ev of buffered.splice(0)) emitLive(ev);
        },
        onEvent: () => {},
      });
    }),

    // Leaves the gate (removes the user's own access). The last admin can't leave.
    webOnly(
      route('DELETE', G, 'gate', async ({ session, gate }) => {
        await dk.revokeAccess(store, gate.phoneNumber, session.user);
        gateEvents.closeForUser(session.user, gate.phoneNumber);
        if (session.gate === gate.phoneNumber)
          await dk.setSessionGate(store, session.tokenHash, null);
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'access',
          summary: `${session.user} left the gate`,
        });
        logger('gates').info`${session.user} left gate ${gate.phoneNumber}`;
        return [200, { ok: true }];
      }),
    ),

    // The gate's connection: GET GateLoginInfo { dksUser, dksPasswordSet, connType, capabilities, boardModel, boardRevision,
    // memPlus, relayHolds, firmwareRange, dksPhone?, netHost?, netPort?, serialDevice?, serialBaud? } (admins only; the direct-link target is
    // never shown elsewhere). PUT { dksUser?, dksPassword? (blank keeps), masterCode?, connType?, dksPhone?, netHost?, netPort?,
    // serialDevice?, serialBaud?, boardModel?, boardRevision?, memPlus? (absent keeps; null or blank clears) }: the board
    // profile is saved at once, inside the gate's lock and after its guards (409); a new DKS login is checked with DKS Cloud and
    // saved at once (200); a new master code, connection type or target is checked (target against the server's transports
    // settings first) by a residents pull and saved only when it succeeds (202; progress via G/job). A change to a connection
    // type without live relays is 409 while a relay hold is recorded.
    webOnly(
      route('GET', `${G}/login`, 'gate-admin', async ({ gate }) => [200, await loginInfo(gate)]),
    ),
    webOnly(
      route('PUT', `${G}/login`, 'gate-admin', async ({ session, gate, body }) => {
        // Every 400 of the body comes first.
        const expectedRevision = parseExpectedRevision(body.expectedRevision);
        if (
          body.systemFamily !== undefined &&
          dk.checkSystemFamily(body.systemFamily) !== gate.systemFamily
        ) {
          return [
            400,
            {
              error:
                'Cannot change systemFamily of an existing gate; delete and re-add the gate instead.',
            },
          ];
        }
        const nextConnType =
          body.connType === undefined
            ? gate.connType
            : dk.checkConnTypeForFamily(dk.checkConnType(body.connType), gate.systemFamily);
        const direct = dk.isDirectConnType(nextConnType);
        const clientLocal = dk.isClientConnType(nextConnType);
        if (!direct && !clientLocal) {
          const dksUser =
            body.dksUser === undefined ? gate.dksUser : dk.bodyText(body.dksUser, 'dksUser').trim();
          if (!dksUser || !(body.dksPassword || gate.dksPassword))
            return [400, { error: "The gate's DKS user and password are required" }];
        }
        const profile = checkedProfile(gate.systemFamily, body, gate);
        const profileChanged = (['boardModel', 'boardRevision', 'memPlus'] as const).some(
          (key) => profile[key] !== gate[key],
        );
        const profiled: Gate = { ...gate, ...profile };
        if (
          body.masterCode !== undefined &&
          body.masterCode !== null &&
          dk.bodyText(body.masterCode, 'masterCode').trim() !== ''
        ) {
          dk.checkMasterCode(body.masterCode);
        }
        const loginChange = await dk.withAutoBridge(store, gate, body);
        if (nextConnType === 'serial_bridge') {
          const candidateBridge =
            loginChange.bridgeDevice === undefined ? gate.bridgeDevice : loginChange.bridgeDevice;
          const choiceRefusal = await dk.bridgeChoiceRefusal(store, candidateBridge, {
            phone: gate.phoneNumber,
            bridgeEnabled: config.transports.bridge.enabled,
          });
          if (choiceRefusal)
            return [
              choiceRefusal.status,
              {
                error: choiceRefusal.error,
                ...(choiceRefusal.code ? { code: choiceRefusal.code } : {}),
              },
            ];
        }
        const {
          code: masterCode,
          type: connType,
          link,
          dkCloudEnabled: nextDkCloudEnabled,
          dkCloudEntrySystemId: nextDkCloudEntrySystemId,
        } = dk.mergeGateLogin(
          gate,
          loginChange,
          capsOf({ ...profiled, connType: nextConnType }).serialBauds,
        );
        if (clientLocal && masterCode !== gate.masterCode) {
          return [
            400,
            {
              error:
                'Changing the master code on a Local RS-232 gate requires a verified Web Serial pull via POST /api/gates/:phone/login/local-serial.',
            },
          ];
        }
        const target = linkFields(link);
        const serialBaudExplicit = body.serialBaud !== undefined;
        const typeChanged = connType !== gate.connType;
        const baudPreserved = !serialBaudExplicit && !typeChanged;
        const next = {
          masterCode,
          connType,
          dksUser: link.user,
          dksPassword: link.pw,
          dkCloudEnabled: nextDkCloudEnabled,
          ...(nextDkCloudEntrySystemId && { dkCloudEntrySystemId: nextDkCloudEntrySystemId }),
          ...target,
        };
        const nextBaud = link.serialBaud ?? (baudPreserved ? null : dk.DEFAULT_SERIAL_BAUD);
        const baudChanged = (gate.serialBaud ?? null) !== nextBaud;
        const targetChanged = (
          ['dksPhone', 'netHost', 'netPort', 'serialDevice', 'serialBaud', 'bridgeDevice'] as const
        ).some((key) => (next[key] ?? null) !== (gate[key] ?? null));
        if (direct) {
          const skipStoredBaudCheck =
            connType === 'rs232' &&
            baudPreserved &&
            !targetChanged &&
            masterCode === gate.masterCode;
          await dk.validateGateTarget(
            {
              phoneNumber: gate.phoneNumber,
              systemFamily: gate.systemFamily,
              connType,
              ...target,
              ...(skipStoredBaudCheck && { serialBaud: undefined }),
            },
            config.transports,
            transportHooks,
          );
        }
        const loginChanged =
          !direct && !clientLocal && (link.user !== gate.dksUser || link.pw !== gate.dksPassword);
        const overlayChanged =
          nextDkCloudEnabled !== gate.dkCloudEnabled ||
          nextDkCloudEntrySystemId !== (gate.dkCloudEntrySystemId ?? null);
        const enablingOrChangingId =
          nextDkCloudEnabled &&
          (!gate.dkCloudEnabled ||
            nextDkCloudEntrySystemId !== (gate.dkCloudEntrySystemId ?? null));
        const disablingOverlay = gate.dkCloudEnabled && !nextDkCloudEnabled;
        const bindingInputChanged =
          link.user !== gate.dksUser ||
          (link.dksPhone ?? null) !== (gate.dksPhone ?? null) ||
          masterCode !== gate.masterCode;
        // Password-only changes on an enabled gate skip sidecar verification; every send rechecks binding.
        const needsBindingCheck =
          nextDkCloudEnabled && (enablingOrChangingId || bindingInputChanged);
        // Reject stale expectedRevision before any external DKS Cloud, sidecar, or bridge contact.
        if (expectedRevision !== undefined) {
          const current = await dk.getGate(store, gate.phoneNumber);
          if (!current) return [404, { error: 'Gate not found' }];
          checkExpectedRevision(expectedRevision, computeLoginRevision(store.key, current));
        }
        if (loginChanged) {
          const refused = await dksLoginRefusal(link.user, link.pw);
          if (refused) return refused;
        }
        if (needsBindingCheck && nextDkCloudEntrySystemId) {
          const bindingRefused = await verifyDkCloudBinding(
            { username: link.user, password: link.pw },
            {
              entrySystemId: nextDkCloudEntrySystemId,
              wirePhone: dk.wirePhoneOf({
                phoneNumber: gate.phoneNumber,
                dksPhone: target.dksPhone,
              }),
              masterCode,
            },
          );
          if (bindingRefused) return bindingRefused;
        }
        const branch = clientLocal
          ? typeChanged || baudChanged || overlayChanged
            ? 'local'
            : 'unchanged'
          : masterCode === gate.masterCode && !typeChanged && !targetChanged
            ? overlayChanged
              ? 'overlay'
              : loginChanged
                ? 'dksLogin'
                : 'unchanged'
            : 'check';
        if (branch === 'check' && connType === 'serial_bridge') {
          const isSameAssignedBridge =
            gate.connType === 'serial_bridge' && link.bridgeDevice === gate.bridgeDevice;
          const bridgeBlocked = await bridgeGatePrecheck(modules, link.bridgeDevice, {
            allowStartupGrace: isSameAssignedBridge,
          });
          if (bridgeBlocked) return bridgeBlocked;
        }
        const trial: Gate = {
          ...profiled,
          dksPhone: undefined,
          netHost: undefined,
          netPort: undefined,
          serialDevice: undefined,
          serialBaud: undefined,
          bridgeDevice: undefined,
          dkCloudEntrySystemId: undefined,
          ...next,
          user: link.user,
          password: link.pw,
        };
        // Under the gate's lock (and trial's lock when changing targets): the guards, the profile save and the saves no job makes; database calls only.
        let updated = null as dk.GateRecord | null;
        let savedAfterProfile = null as dk.GateRecord | null;
        let checkJobId = '';
        let startedCheck = false;
        let abandonedOpId = '';
        const refused = await runGateConnectionChange<Reply | null>(
          gate,
          async (claim) => {
            const txResult = await dk.transaction(
              store,
              async (
                tx,
              ): Promise<
                | { ok: false; refusal: string }
                | { ok: true; saved: dk.GateRecord | null; bindingTouched: boolean }
              > => {
                await dk.one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE', [
                  dk.phoneDigits(gate.phoneNumber),
                ]);
                const lockedGate = await dk.getGate(tx, gate.phoneNumber);
                if (!lockedGate) throw dk.httpError('Gate not found', 404);
                checkExpectedRevision(
                  expectedRevision,
                  computeLoginRevision(store.key, lockedGate),
                );
                await requireSameConnection(gate, { boardProfile: true }, lockedGate);
                const refusal =
                  (await profileChangeRefusal(
                    gate,
                    profile,
                    connType,
                    link.serialBaud,
                    tx,
                    serialBaudExplicit,
                  )) ?? (await connTypeChangeRefusal(gate, connType, tx));
                if (refusal) return { ok: false, refusal };
                const bindingTouched = dk.isCloudBindingChanged(gate, {
                  dkCloudEnabled: nextDkCloudEnabled,
                  dkCloudEntrySystemId: nextDkCloudEntrySystemId,
                  connType,
                  dksPhone: link.dksPhone,
                  masterCode,
                  dksUser: link.user,
                });
                if (bindingTouched) {
                  const opGuard = await endOperationForBindingChange(tx, {
                    phone: gate.phoneNumber,
                    bindingChanged: true,
                    disablingOverlay,
                    readOnly: true,
                  });
                  abandonedOpId = opGuard.abandonedOperationId ?? '';
                }
                if (branch === 'local') {
                  if (profileChanged) await dk.setGateBoardProfile(tx, gate.phoneNumber, profile);
                  const savedLocal = await dk.updateGateLogin(
                    tx,
                    gate.phoneNumber,
                    {
                      connType,
                      ...(baudPreserved ? {} : { serialBaud: nextBaud ?? undefined }),
                      dkCloudEnabled: false,
                      dkCloudEntrySystemId: null,
                    },
                    { actor: session.user },
                  );
                  return { ok: true, saved: savedLocal, bindingTouched };
                }
                if (branch === 'overlay') {
                  if (profileChanged) await dk.setGateBoardProfile(tx, gate.phoneNumber, profile);
                  const savedOverlayRow = await dk.updateGateLogin(
                    tx,
                    gate.phoneNumber,
                    {
                      dksUser: link.user,
                      dksPassword: link.pw,
                      dkCloudEnabled: nextDkCloudEnabled,
                      dkCloudEntrySystemId: nextDkCloudEntrySystemId,
                    },
                    { actor: session.user },
                  );
                  return { ok: true, saved: savedOverlayRow, bindingTouched };
                }
                if (branch === 'dksLogin') {
                  if (profileChanged) await dk.setGateBoardProfile(tx, gate.phoneNumber, profile);
                  const savedDks = await dk.updateGateLogin(
                    tx,
                    gate.phoneNumber,
                    {
                      dksUser: link.user,
                      dksPassword: link.pw,
                    },
                    { actor: session.user },
                  );
                  return { ok: true, saved: savedDks, bindingTouched };
                }
                if (profileChanged) await dk.setGateBoardProfile(tx, gate.phoneNumber, profile);
                const afterProfile = await dk.getGate(tx, gate.phoneNumber);
                return { ok: true, saved: afterProfile, bindingTouched };
              },
            );
            if (!txResult.ok)
              return { committed: false, value: [409, { error: txResult.refusal }] };
            updated = txResult.saved;
            savedAfterProfile = txResult.saved;
            if (branch === 'local' || branch === 'overlay') {
              return {
                committed: true,
                value: null,
                saved: updated ?? undefined,
                clearJob: true,
                emitGate: true,
                emitStatus: true,
              };
            }
            if (branch === 'dksLogin') {
              const accountChanged = link.user !== gate.dksUser;
              return {
                committed: true,
                value: null,
                saved: updated ?? undefined,
                clearJob: txResult.bindingTouched || accountChanged,
                emitGate: txResult.bindingTouched || accountChanged || profileChanged,
                emitStatus: txResult.bindingTouched || accountChanged,
              };
            }
            if (branch === 'check') {
              // Hand claim to startLoginCheck before withAccount's finally runs.
              const started = startLoginCheck(trial, claim);
              checkJobId = started.jobId;
              void started.done;
              startedCheck = true;
            }
            return {
              committed: profileChanged,
              value: null,
              saved: savedAfterProfile ?? undefined,
              emitGate: profileChanged,
            };
          },
          { also: branch === 'check' ? trial : undefined },
        );
        if (refused) return refused;
        if (profileChanged) await auditProfileChange(session.user, gate.phoneNumber);
        if (startedCheck) {
          return [
            202,
            {
              ...(await loginInfo(savedAfterProfile ?? profiled)),
              checking: true,
              jobId: checkJobId,
            },
          ];
        }
        if (branch === 'unchanged') {
          return [
            200,
            {
              ...(await loginInfo(
                savedAfterProfile ?? (clientLocal ? profiled : { ...profiled, ...next }),
              )),
              changed: profileChanged,
            },
          ];
        }
        if (branch === 'overlay') {
          const savedOverlay = updated;
          if (!savedOverlay) throw dk.httpError('Gate update failed', 500);
          const actionText = !gate.dkCloudEnabled
            ? 'Enabled DK Cloud'
            : !nextDkCloudEnabled
              ? abandonedOpId
                ? `Disabled DK Cloud (abandoned pending operation ${abandonedOpId})`
                : 'Disabled DK Cloud'
              : 'Updated DK Cloud binding';
          const summary = loginChanged ? `${actionText} and changed DKS login` : actionText;
          if (!abandonedOpId || loginChanged) {
            await dk.addEvent(store, gate.phoneNumber, {
              user: session.user,
              action: 'login',
              summary,
            });
          }
          logger('gates').info`${session.user}: ${summary} on gate ${gate.phoneNumber}`;
          await gateAlert(
            gate.phoneNumber,
            'Gate DK Cloud setting changed',
            `${session.user}: ${summary}.`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
          return [200, { ...(await loginInfo(savedOverlay)), changed: true }];
        }
        if (branch === 'dksLogin') {
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'login',
            summary: "Changed the gate's DKS login",
          });
          logger('gates').info`${session.user} changed the DKS login of gate ${gate.phoneNumber}`;
          await gateAlert(
            gate.phoneNumber,
            'Gate DKS login changed',
            `${session.user} changed the gate's DKS login.`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
          if (!updated) throw dk.httpError('Gate update failed', 500);
          return [200, { ...(await loginInfo(updated)), changed: true }];
        }
        if (!updated) throw dk.httpError('Gate update failed', 500);
        const saved = updated;
        await dk.cancelRelayTimers(store, gate.phoneNumber);
        const typeLabel = dk.CONN_TYPE_META.local_serial.label;
        const what = typeChanged
          ? `connection type (now ${typeLabel})`
          : `serial baud rate (${nextBaud})`;
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'login',
          summary: `Changed the gate's ${what}`,
        });
        logger('gates').info`${session.user} changed the ${what} of gate ${gate.phoneNumber}`;
        await gateAlert(
          gate.phoneNumber,
          typeChanged ? 'Gate connection type changed' : 'Gate connection updated',
          `${session.user} changed the gate's ${what}.`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
        return [200, { ...(await loginInfo(saved)), changed: true }];
      }),
    ),

    // Switches a gate to Local RS-232 (Web Serial) or updates its masterCode/serialBaud on Local RS-232.
    // Changing masterCode requires verifiedImageB64 (board image pulled with the new code).
    webOnly(
      route(
        'POST',
        `${G}/login/local-serial`,
        'gate-admin',
        async ({ session, gate, body }) => {
          const expectedRevision = parseExpectedRevision(body.expectedRevision);
          dk.checkConnTypeForFamily('local_serial', gate.systemFamily);
          const adapter = dk.getFamilyAdapter(gate.systemFamily);
          const bodyMasterCode =
            body.masterCode !== undefined && body.masterCode !== null && body.masterCode !== ''
              ? dk.checkMasterCode(body.masterCode)
              : undefined;
          const serialBauds = capsOf({ ...gate, connType: 'local_serial' }).serialBauds;
          const serialBaud = dk.checkSerialBaud(
            body.serialBaud !== undefined ? body.serialBaud : gate.serialBaud,
            dk.highestSerialBaud(serialBauds),
          );
          const codeChanged = bodyMasterCode !== undefined && bodyMasterCode !== gate.masterCode;
          const hasImage =
            body.verifiedImageB64 !== undefined &&
            body.verifiedImageB64 !== null &&
            body.verifiedImageB64 !== '';
          if (codeChanged && !hasImage) {
            return [
              400,
              {
                error:
                  'Changing the master code on a Local RS-232 gate requires verifiedImageB64 from a Web Serial pull.',
              },
            ];
          }
          let files: dk.BoardFiles | null = null;
          if (hasImage) {
            const verifiedBuf = decodeStrictBase64(
              body.verifiedImageB64,
              adapter.imageSizeBytes,
              'verifiedImageB64',
            );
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
          if (!serialBauds.includes(serialBaud))
            return [409, { error: dk.profileUnsupportedMessage(gate, 'serialBauds') }];
          const typeChanged = gate.connType !== 'local_serial';
          const baudChanged = (gate.serialBaud ?? null) !== serialBaud;
          // One transaction covers login, binding-change operation settlement, board info, and image pull.
          let saved = null as dk.GateRecord | null;
          const afterCommit: (() => Promise<void>)[] = [];
          const refused = await runGateConnectionChange<Reply | null>(gate, async () => {
            let localRefusal: string | null = null;
            // Lock order: account claim -> serial(phone) -> transaction -> managed_gates FOR UPDATE.
            await serial(gate.phoneNumber, async (hold): Promise<void> => {
              await dk.transaction(store, async (tx) => {
                await dk.one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE', [
                  dk.phoneDigits(gate.phoneNumber),
                ]);
                const lockedGate = await dk.getGate(tx, gate.phoneNumber);
                if (!lockedGate) throw dk.httpError('Gate not found', 404);
                checkExpectedRevision(
                  expectedRevision,
                  computeLoginRevision(store.key, lockedGate),
                );
                await requireSameConnection(gate, { boardProfile: true }, lockedGate);
                localRefusal = await connTypeChangeRefusal(gate, 'local_serial', tx);
                if (localRefusal) return;
                const record = await dk.updateGateLogin(
                  tx,
                  gate.phoneNumber,
                  {
                    connType: 'local_serial',
                    ...(bodyMasterCode !== undefined && { masterCode: bodyMasterCode }),
                    serialBaud,
                    dkCloudEnabled: false,
                    dkCloudEntrySystemId: null,
                  },
                  { actor: session.user },
                );
                if (boardInfo) {
                  await dk.setGateBoardInfo(tx, gate.phoneNumber, boardInfo);
                  record.boardInfo = boardInfo;
                }
                if (files) {
                  const mode = await pulledMode(gate.phoneNumber, files, undefined, tx);
                  await recordGateState(
                    gate.phoneNumber,
                    files,
                    mode,
                    record.masterCode,
                    gate.systemFamily,
                    tx,
                  );
                  await applyResidentsPullLocked(
                    hold,
                    asGate(record, gate.role, session.user),
                    files,
                    mode,
                    () => {},
                    { tx, afterCommit },
                  );
                }
                saved = record;
              });
            });
            if (localRefusal) return { committed: false, value: [409, { error: localRefusal }] };
            return {
              committed: true,
              value: null,
              saved: saved ?? undefined,
              clearJob: true,
              emitGate: true,
              emitStatus: true,
            };
          });
          if (refused) return refused;
          if (!saved) throw dk.httpError('Gate update failed', 500);
          const updated = saved;
          // Optional pull History/archive writes run after commit (best-effort, matching d3c4138).
          for (const fn of afterCommit) await fn();
          await dk.cancelRelayTimers(store, gate.phoneNumber);
          const typeLabel = dk.CONN_TYPE_META.local_serial.label;
          const changes = [
            ...(codeChanged ? ['master code'] : []),
            ...(typeChanged ? [`connection type (now ${typeLabel})`] : []),
            ...(!typeChanged && baudChanged ? [`serial baud rate (${serialBaud})`] : []),
          ];
          const what = changes.length ? changes.join(' and ') : 'connection settings';
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'login',
            summary: `Changed the gate's ${what} (Web Serial)`,
          });
          logger('gates').info`${session.user} changed the ${what} of gate ${gate.phoneNumber}`;
          await gateAlert(
            gate.phoneNumber,
            codeChanged ? 'Gate master code changed' : 'Gate connection type changed',
            `${session.user} changed the gate's ${what}.`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
          return [200, { ...(await loginInfo(updated)), changed: true, checking: false }];
        },
        { bodyLimit: LOCAL_SERIAL_BODY_LIMIT },
      ),
    ),

    // Split DK Cloud discovery routes (closed schemas; never echo masterCode; rate-limited 10/min).
    webOnly(
      route('POST', '/api/gates/dk-cloud/discover', 'user', async ({ session, body }) => {
        if (await dk.isResidentOnlyUser(store, session.user)) {
          return [403, { error: 'Staff access is required to discover DK Cloud systems.' }];
        }
        const rate = await discoverLimiter.consume(`add:${session.user}`);
        if (!rate.allowed) {
          return [429, { error: 'Too many DK Cloud discovery requests. Try again in a minute.' }];
        }
        const input = parseInput(AddGateDiscoverBodySchema, body);
        const sidecar = cloudSidecarOrReply();
        if (!sidecar.ok) return sidecar.reply;
        const phoneFilter =
          input.phoneNumber !== undefined && input.phoneNumber.trim() !== ''
            ? dk.checkPhone(input.phoneNumber)
            : null;
        const codeFilter =
          input.masterCode !== undefined && input.masterCode.trim() !== ''
            ? dk.checkMasterCode(input.masterCode)
            : null;
        let systems: DiscoverEntrySystem[];
        try {
          systems = (
            await sidecar.client.discover({
              username: input.dksUser,
              password: input.dksPassword,
            })
          ).systems;
        } catch (err) {
          return mapDiscoverError(err);
        }
        return [
          200,
          {
            systems: systems.map((sys) => {
              const phoneOk =
                phoneFilter === null || dk.phoneDigits(sys.systemPhone) === phoneFilter;
              const codeOk = codeFilter === null || sys.masterCode.trim() === codeFilter;
              return {
                id: sys.id,
                name: sys.entrySystemName,
                systemPhone: sys.systemPhone,
                permission: sys.permission,
                status: sys.status,
                matched: phoneOk && codeOk,
              };
            }),
          },
        ];
      }),
    ),
    webOnly(
      route('POST', `${G}/dk-cloud/discover`, 'gate-admin', async ({ session, gate, body }) => {
        const rate = await discoverLimiter.consume(`edit:${gate.phoneNumber}:${session.user}`);
        if (!rate.allowed) {
          return [429, { error: 'Too many DK Cloud discovery requests. Try again in a minute.' }];
        }
        const input = parseInput(EditGateDiscoverBodySchema, body);
        const sidecar = cloudSidecarOrReply();
        if (!sidecar.ok) return sidecar.reply;
        const username = input.dksUser ?? gate.dksUser;
        const password = input.dksPassword ?? gate.dksPassword;
        if (!username || !password) {
          return [400, { error: "The gate's DKS user and password are required" }];
        }
        let systems: DiscoverEntrySystem[];
        try {
          systems = (await sidecar.client.discover({ username, password })).systems;
        } catch (err) {
          return mapDiscoverError(err);
        }
        const wirePhone = dk.phoneDigits(dk.wirePhoneOf(gate));
        const masterCode = gate.masterCode.trim();
        return [
          200,
          {
            systems: systems
              .filter(
                (sys) =>
                  dk.phoneDigits(sys.systemPhone) === wirePhone &&
                  sys.masterCode.trim() === masterCode,
              )
              .map((sys) => ({
                id: sys.id,
                name: sys.entrySystemName,
                systemPhone: sys.systemPhone,
                permission: sys.permission,
                status: sys.status,
                matched: true,
              })),
          },
        ];
      }),
    ),

    // Gate users (admins only): GET the list; POST { username, password, role } creates an account with access to this
    // gate (409 { exists: true } when the username is taken: share instead); POST share { username, role } gives an
    // existing account access; PUT { role } changes a role; DELETE takes the user off this gate. A gate always keeps
    // at least one admin.
    webOnly(
      route('GET', `${G}/users`, 'gate-admin', async ({ gate }) => [
        200,
        { users: await dk.gateUsers(store, gate.phoneNumber) },
      ]),
    ),
    webOnly(
      route('POST', `${G}/users`, 'gate-admin', async ({ session, gate, body }) => {
        const role = dk.checkRole(body.role || 'readonly');
        if (await dk.getUser(store, dk.bodyText(body.username, 'username'))) {
          return [
            409,
            {
              error: `The username "${dk.userKey(body.username)}" already exists. Share this gate with them instead.`,
              exists: true,
            },
          ];
        }
        /**
         * With an email (and email set up) and no password: an invitation link; otherwise a temporary password (and a
         * confirmation link to the email, if one is given).
         */
        const invite = Boolean(
          (await canSendForGate(gate.phoneNumber)) && body.email && !body.password,
        );
        const hasExplicitSso = body.ssoMode !== undefined || body.ssoProviderId !== undefined;
        const user = await dk.transaction(store, async (tx) => {
          const created = await dk.createUser(tx, {
            username: body.username,
            password: body.password,
            email: body.email,
            createdBy: session.user,
            invite,
            isServerAdmin: false,
          });
          await dk.grantAccess(tx, gate.phoneNumber, created.username, role, session.user);
          if (hasExplicitSso) {
            const ssoMode =
              body.ssoMode !== undefined
                ? (body.ssoMode as dk.SsoMode)
                : body.ssoProviderId
                  ? 'optional'
                  : 'off';
            await dk.setUserGateSso(tx, gate.phoneNumber, created.username, {
              ssoMode,
              ssoProviderId:
                body.ssoProviderId === undefined ? null : (body.ssoProviderId as string | null),
            });
          } else {
            await dk.assignDefaultGateSso(tx, gate.phoneNumber, created.username);
          }
          await dk.addEvent(tx, gate.phoneNumber, {
            user: session.user,
            action: 'access',
            summary: `${invite ? 'Invited' : 'Created'} user ${created.username} (${roleText(role)})`,
          });
          return created;
        });
        logger('gates')
          .info`${session.user} ${invite ? 'invited' : 'created'} user ${user.username} with ${role} access to gate ${gate.phoneNumber}`;
        await gateAlert(
          gate.phoneNumber,
          `Gate user ${invite ? 'invited' : 'added'}`,
          `${session.user} ${invite ? 'invited' : 'created'} user ${user.username} (${roleText(role)}).`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
        try {
          await (invite
            ? sendInvite(user.username, session.user, gate.phoneNumber)
            : sendVerification(user.username));
        } catch (err) {
          return [
            502,
            {
              error: `Account ${user.username} was created, but ${(err as Error).message.replace(/^The/, 'the')}${invite ? ' Use Send again in the list.' : ''}`,
              users: await dk.gateUsers(store, gate.phoneNumber),
            },
          ];
        }
        return [201, { users: await dk.gateUsers(store, gate.phoneNumber), invited: invite }];
      }),
    ),
    // Sends a user's invitation again (new link; the old one stops working).
    webOnly(
      route(
        'POST',
        `${G}/users/:username/invite`,
        'gate-admin',
        async ({ session, gate, params }) => {
          if (!(await canSendForGate(gate.phoneNumber))) return [503, { error: NO_EMAIL }];
          const target = dk.userKey(params.username);
          const isAdmin = await callerIsServerAdmin(session.user, Boolean(session.apiKey));
          const checked = await dk.transaction(
            store,
            async (tx): Promise<{ ok: false; reply: Reply } | { ok: true; username: string }> => {
              const guard = await lockAndGuardGateUser(
                tx,
                gate.phoneNumber,
                target,
                session.user,
                isAdmin,
                { requireAccess: true, checkShared: true },
              );
              if (!guard.ok) return guard;
              if (guard.targetRow.password_hash !== '!') {
                return {
                  ok: false,
                  reply: [
                    409,
                    { error: `${guard.targetRow.username} has already accepted their invitation` },
                  ],
                };
              }
              return { ok: true, username: guard.targetRow.username };
            },
          );
          if (!checked.ok) return checked.reply;
          await sendInvite(checked.username, session.user, gate.phoneNumber);
          return [200, { users: await dk.gateUsers(store, gate.phoneNumber) }];
        },
      ),
    ),
    webOnly(
      route('POST', `${G}/share`, 'gate-admin', async ({ session, gate, body }) => {
        const role = dk.checkRole(body.role || 'readonly');
        const rawTarget = dk.bodyText(body.username ?? body.identifier ?? body.email, 'username');
        const lookup = dk.userKey(rawTarget);
        const matched = lookup
          ? (await dk.getUser(store, lookup)) || (await dk.findUserByEmail(store, lookup))
          : null;
        if (!matched) {
          return [404, { error: `There is no user "${lookup}"` }];
        }
        const isAdmin = await callerIsServerAdmin(session.user, Boolean(session.apiKey));
        const txResult = await dk.transaction(
          store,
          async (
            tx,
          ): Promise<
            | { kind: 'updated' }
            | { kind: 'invited'; shareInvite: dk.GateShareInvite }
            | { kind: 'refused'; reply: Reply }
          > => {
            await dk.one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE', [
              gate.phoneNumber,
            ]);
            const lockedUsers = await dk.all<{ username: string; is_server_admin: boolean }>(
              tx,
              'SELECT username, is_server_admin FROM users WHERE username = ANY($1::text[]) ORDER BY username FOR UPDATE',
              [[...new Set([matched.username, session.user])].sort()],
            );
            const targetRow = lockedUsers.find((u) => u.username === matched.username);
            if (!targetRow) {
              return { kind: 'refused', reply: [404, { error: `There is no user "${lookup}"` }] };
            }
            const lockedRole = await dk.accessOf(tx, gate.phoneNumber, matched.username);
            if (lockedRole && lockedRole !== 'resident') {
              if (targetRow.is_server_admin && !isAdmin) {
                return {
                  kind: 'refused',
                  reply: [
                    403,
                    {
                      error:
                        'Only a server administrator can modify a server administrator account.',
                      code: 'SERVER_ADMIN_REQUIRED',
                    },
                  ],
                };
              }
              await dk.setRole(tx, gate.phoneNumber, matched.username, role);
              return { kind: 'updated' };
            }
            const shareInvite = await dk.createShareInvite(
              tx,
              {
                phone: gate.phoneNumber,
                targetUsername: matched.username,
                role,
                portalCode: null,
                actor: { kind: 'user', username: session.user },
              },
              { inTx: true },
            );
            return { kind: 'invited', shareInvite };
          },
        );
        if (txResult.kind === 'refused') return txResult.reply;
        if (txResult.kind === 'updated') {
          await closeStreamsAndEmailRoleChange(
            gate.phoneNumber,
            matched.username,
            session.user,
            role,
          );
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'access',
            summary: `Changed ${matched.username} to ${roleText(role)}`,
          });
          return [200, { users: await dk.gateUsers(store, gate.phoneNumber), invited: false }];
        }
        await sendShareInviteEmail(matched.username, session.user, gate.phoneNumber, role, null);
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'access',
          summary: `Invited ${matched.username} to ${roleText(role)} access`,
        });
        logger('gates')
          .info`${session.user} invited ${matched.username} to gate ${gate.phoneNumber} (${role})`;
        return [
          202,
          {
            users: await dk.gateUsers(store, gate.phoneNumber),
            invited: true,
            shareInvite: txResult.shareInvite,
          },
        ];
      }),
    ),
    webOnly(
      route('GET', `${G}/share-invites`, 'gate-admin', async ({ gate }) => [
        200,
        { invites: await dk.listGateShareInvites(store, gate.phoneNumber) },
      ]),
    ),
    webOnly(
      route('DELETE', `${G}/share-invites/:id`, 'gate-admin', async ({ gate, params }) => {
        await dk.revokeGateShareInvite(store, gate.phoneNumber, params.id);
        return [200, { invites: await dk.listGateShareInvites(store, gate.phoneNumber) }];
      }),
    ),
    route('GET', '/api/admin/login-audit', 'user', async ({ session, req }) => {
      const caller = await dk.getUser(store, session.user);
      if (!caller?.isServerAdmin) {
        return [
          403,
          {
            error: 'Server administrator access is required.',
            code: 'SERVER_ADMIN_REQUIRED',
          },
        ];
      }
      const query = req.query as Record<string, string | undefined>;
      const entries = await dk.listServerLoginAudit(store, {
        limit: dk.queryInt(query.limit, 'limit', { fallback: 100 }),
        outcome: query.outcome === 'failed' ? 'failed' : '',
        gatePhone: typeof query.gatePhone === 'string' ? query.gatePhone : '',
      });
      return [200, { entries }];
    }),
    webOnly(
      route(
        'PUT',
        `${G}/users/:username`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const target = dk.userKey(params.username);
          if (target === session.user) return [403, { error: SELF_EDIT_ERROR }];
          const hasRole = body.role !== undefined;
          const hasEmail = body.email !== undefined;
          const hasPhone = body.phone !== undefined;
          const hasSso = body.ssoMode !== undefined || body.ssoProviderId !== undefined;
          if (!hasRole && !hasEmail && !hasPhone && !hasSso) {
            return [
              400,
              {
                error:
                  'Provide at least one field to update (role, email, phone, or SSO settings).',
              },
            ];
          }
          const nextRole: dk.GateRole | null = hasRole
            ? body.role === 'resident'
              ? 'resident'
              : dk.checkRole(body.role)
            : null;
          const nextEmail = hasEmail ? dk.checkEmail(body.email) : '';
          const nextPhone = hasPhone ? dk.checkUserPhone(body.phone) : '';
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
          const isAdmin = await callerIsServerAdmin(session.user, Boolean(session.apiKey));
          const txResult = await dk.transaction(
            store,
            async (
              tx,
            ): Promise<
              | { kind: 'updated' }
              | { kind: 'invited'; shareInvite: dk.GateShareInvite }
              | { kind: 'refused'; reply: Reply }
            > => {
              const guard = await lockAndGuardGateUser(
                tx,
                gate.phoneNumber,
                target,
                session.user,
                isAdmin,
                {
                  requireAccess: false,
                  checkShared: hasEmail || hasPhone,
                  lockGateForUpdate: true,
                  lockPortal: true,
                  skipGuardsForNewMember: true,
                },
              );
              if (!guard.ok) return { kind: 'refused', reply: guard.reply };
              const { targetRow, lockedRole, portalRows } = guard;
              // A2-04: existing non-members requesting a staff role go through invite-only 202 with no contact/SSO mutation.
              if (!lockedRole) {
                if (!targetRow.password_hash || !nextRole || nextRole === 'resident') {
                  return {
                    kind: 'refused',
                    reply: [404, { error: `"${target}" has no access to this gate` }],
                  };
                }
                if (hasEmail || hasPhone || hasSso) {
                  return {
                    kind: 'refused',
                    reply: [
                      400,
                      {
                        error:
                          'Cannot modify contact or SSO settings for a user without access to this gate.',
                      },
                    ],
                  };
                }
                const shareInvite = await dk.createShareInvite(
                  tx,
                  {
                    phone: gate.phoneNumber,
                    targetUsername: target,
                    role: nextRole,
                    portalCode: null,
                    actor: { kind: 'user', username: session.user },
                  },
                  { inTx: true },
                );
                return { kind: 'invited', shareInvite };
              }
              if (hasEmail && !nextEmail) {
                const activePortal =
                  portalRows.length > 0 &&
                  (await dk.ownedPortalUnits(tx, gate.phoneNumber, target)).length > 0;
                if (activePortal) {
                  return {
                    kind: 'refused',
                    reply: [
                      400,
                      {
                        error:
                          'Cannot clear email while resident portal access is enabled for this user.',
                      },
                    ],
                  };
                }
              }
              const elevatingToStaff = Boolean(
                nextRole && nextRole !== 'resident' && lockedRole === 'resident',
              );
              if (nextRole && !elevatingToStaff) {
                await dk.setRole(tx, gate.phoneNumber, target, nextRole);
              }
              if (hasSso && nextSsoMode !== null) {
                await dk.setUserGateSso(tx, gate.phoneNumber, target, {
                  ssoMode: nextSsoMode,
                  ssoProviderId:
                    body.ssoProviderId === undefined ? null : (body.ssoProviderId as string | null),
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
                const changedCodes = portalRows
                  .filter((row) => row.email.trim().toLowerCase() !== nextEmail.toLowerCase())
                  .map((row) => row.code);
                if (changedCodes.length) {
                  await dk.revokePendingPortalInvites(tx, gate.phoneNumber, changedCodes);
                }
                await dk.run(
                  tx,
                  'UPDATE resident_portal SET email = $3 WHERE phone = $1 AND username = $2',
                  [gate.phoneNumber, target, nextEmail],
                );
              }
              if (elevatingToStaff && nextRole) {
                const shareInvite = await dk.createShareInvite(
                  tx,
                  {
                    phone: gate.phoneNumber,
                    targetUsername: target,
                    role: nextRole,
                    portalCode: null,
                    actor: { kind: 'user', username: session.user },
                  },
                  { inTx: true },
                );
                return { kind: 'invited', shareInvite };
              }
              return { kind: 'updated' };
            },
          );
          if (txResult.kind === 'refused') return txResult.reply;
          if (txResult.kind === 'invited' && nextRole) {
            await sendShareInviteEmail(target, session.user, gate.phoneNumber, nextRole, null);
            await dk.addEvent(store, gate.phoneNumber, {
              user: session.user,
              action: 'access',
              summary: `Invited ${target} to ${roleText(nextRole)} access`,
            });
            return [
              202,
              {
                users: await dk.gateUsers(store, gate.phoneNumber),
                invited: true,
                shareInvite: txResult.shareInvite,
              },
            ];
          }
          const changes: string[] = [];
          if (nextRole) {
            await closeStreamsAndEmailRoleChange(gate.phoneNumber, target, session.user, nextRole);
            changes.push(`role to ${roleText(nextRole)}`);
          }
          if (hasEmail) changes.push(nextEmail ? 'email' : 'cleared email');
          if (hasPhone) changes.push(nextPhone ? 'phone' : 'cleared phone');
          if (hasSso && nextSsoMode !== null) changes.push(`SSO to ${nextSsoMode}`);
          const summary =
            nextRole && !hasEmail && !hasPhone && !hasSso
              ? `Changed ${target} to ${roleText(nextRole)}`
              : `Updated ${target} (${changes.join(', ')})`;
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'access',
            summary,
          });
          logger('gates')
            .info`${session.user} updated user ${target} on gate ${gate.phoneNumber} (${changes.join(', ')})`;
          await gateAlert(
            gate.phoneNumber,
            nextRole ? 'Gate user role changed' : 'Gate user updated',
            `${session.user}: ${summary}.`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
          return [200, { users: await dk.gateUsers(store, gate.phoneNumber) }];
        },
      ),
    ),
    webOnly(
      route(
        'POST',
        `${G}/users/:username/force-password-reset`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const target = dk.userKey(params.username);
          if (target === session.user) return [403, { error: SELF_EDIT_ERROR }];
          const hasTemp =
            body.password !== undefined && body.password !== null && body.password !== '';
          if (hasTemp && typeof body.password !== 'string') {
            return [400, { error: 'Password must be a string' }];
          }
          const tempPassword = hasTemp ? dk.checkPassword(body.password) : undefined;
          const isAdmin = await callerIsServerAdmin(session.user, Boolean(session.apiKey));
          const result = await dk.transaction(
            store,
            async (
              tx,
            ): Promise<
              | { ok: false; reply: Reply }
              | { ok: true; sessionsRevoked: number; email: string | null; invited: boolean }
            > => {
              const guard = await lockAndGuardGateUser(
                tx,
                gate.phoneNumber,
                target,
                session.user,
                isAdmin,
                { requireAccess: true, checkShared: true },
              );
              if (!guard.ok) return guard;
              const { sessionsRevoked } = await dk.forcePasswordReset(tx, target, tempPassword);
              return {
                ok: true,
                sessionsRevoked,
                email: guard.targetRow.email,
                invited: guard.targetRow.password_hash === '!',
              };
            },
          );
          if (!result.ok) return result.reply;
          const { sessionsRevoked } = result;
          await clearFailures(target);
          gateEvents.closeForUser(target);
          let resetEmailSent = false;
          let warning = '';
          if (
            !tempPassword &&
            result.email &&
            !result.invited &&
            (await canSendForGate(gate.phoneNumber))
          ) {
            try {
              const resetToken = await dk.createToken(store, 'reset', target);
              await mailOrFail(
                result.email,
                dk.messages.reset(appUrlForGate(gate.phoneNumber), target, resetToken),
                'reset',
                { gatePhone: gate.phoneNumber },
              );
              resetEmailSent = true;
            } catch (err) {
              warning = `Password reset was enforced, but the reset email could not be sent (${(err as Error).message}).`;
            }
          }
          const summary = tempPassword
            ? `Set a temporary password for ${target} (must change on next sign-in)`
            : `Forced password reset for ${target}${resetEmailSent ? ' (reset email sent)' : ''}`;
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'access',
            summary,
          });
          logger('gates')
            .info`${session.user} forced password reset for ${target} on gate ${gate.phoneNumber} (tempPassword=${Boolean(tempPassword)}, sessionsRevoked=${sessionsRevoked}, resetEmailSent=${resetEmailSent})`;
          return [
            200,
            {
              users: await dk.gateUsers(store, gate.phoneNumber),
              resetEmailSent,
              sessionsRevoked,
              ...(warning ? { warning } : {}),
            },
          ];
        },
      ),
    ),
    webOnly(
      route(
        'DELETE',
        `${G}/users/:username/mfa`,
        'gate-admin',
        async ({ session, gate, params }) => {
          const target = dk.userKey(params.username);
          if (target === session.user) return [403, { error: SELF_EDIT_ERROR }];
          const isAdmin = await callerIsServerAdmin(session.user, Boolean(session.apiKey));
          const result = await dk.transaction(
            store,
            async (
              tx,
            ): Promise<
              | { ok: false; reply: Reply }
              | {
                  ok: true;
                  passkeysRemoved: number;
                  biometricKeysRemoved: number;
                  email: string | null;
                }
            > => {
              const guard = await lockAndGuardGateUser(
                tx,
                gate.phoneNumber,
                target,
                session.user,
                isAdmin,
                { requireAccess: true, checkShared: true },
              );
              if (!guard.ok) return guard;
              const cleared = await dk.clearUserMfa(tx, target);
              return { ok: true, ...cleared, email: guard.targetRow.email };
            },
          );
          if (!result.ok) return result.reply;
          const { passkeysRemoved, biometricKeysRemoved } = result;
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'access',
            summary: `Cleared passkeys (${passkeysRemoved}) and biometric keys (${biometricKeysRemoved}) for ${target}`,
          });
          logger('gates')
            .info`${session.user} cleared MFA for ${target} on gate ${gate.phoneNumber} (passkeys=${passkeysRemoved}, biometricKeys=${biometricKeysRemoved})`;
          if (mailer && result.email) {
            await securityAlert(
              target,
              `Your passkeys and biometric keys were cleared by gate admin ${session.user}`,
            );
          }
          return [
            200,
            {
              users: await dk.gateUsers(store, gate.phoneNumber),
              passkeysRemoved,
              biometricKeysRemoved,
            },
          ];
        },
      ),
    ),
    webOnly(
      route('DELETE', `${G}/users/:username`, 'gate-admin', async ({ session, gate, params }) => {
        const target = dk.userKey(params.username);
        if (target === session.user) return [403, { error: SELF_EDIT_ERROR }];
        const targetUser = await dk.getUser(store, target);
        const isAdmin = await callerIsServerAdmin(session.user, Boolean(session.apiKey));
        const { portalDeactivated, userDeleted } = await dk.revokeAccess(
          store,
          gate.phoneNumber,
          target,
          { actorIsServerAdmin: isAdmin },
        );
        gateEvents.closeForUser(target, userDeleted ? undefined : gate.phoneNumber);
        const [name, site] = await Promise.all([
          gateName(gate.phoneNumber),
          siteNameOf(gate.phoneNumber),
        ]);
        if (targetUser && targetUser.email && targetUser.notifyAccess) {
          await mailTo(
            targetUser.email,
            dk.messages.accessRemoved(targetUser.username, session.user, name, {
              brandName: site || undefined,
            }),
            'access',
            { gatePhone: gate.phoneNumber },
          );
        }
        const suffix = userDeleted
          ? ' (portal deactivated and portal user removed)'
          : portalDeactivated
            ? ' (portal deactivated)'
            : '';
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'access',
          summary: `Removed ${target} from the gate${suffix}`,
        });
        logger('gates')
          .info`${session.user} removed ${target} from gate ${gate.phoneNumber} (portalDeactivated=${portalDeactivated}, userDeleted=${userDeleted})`;
        await gateAlert(
          gate.phoneNumber,
          'Gate user removed',
          `${session.user} removed ${target} from the gate${suffix}.`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
        return [
          200,
          { users: await dk.gateUsers(store, gate.phoneNumber), portalDeactivated, userDeleted },
        ];
      }),
    ),

    // API keys of this gate (admins, web only): GET the list (never the keys); POST { name, role, expiresDays (0 never,
    // 30, 90, 365) } creates one and returns it once as `key`; DELETE revokes one at once.
    webOnly(
      route('GET', `${G}/api-keys`, 'gate-admin', async ({ gate }) => [
        200,
        { apiKeys: await dk.listApiKeys(store, gate.phoneNumber) },
      ]),
    ),
    webOnly(
      route('POST', `${G}/api-keys`, 'gate-admin', async ({ session, gate, body }) => {
        const out = await dk.createApiKey(
          store,
          gate.phoneNumber,
          {
            name: body.name,
            role: body.role || 'readonly',
            expiresDays: body.expiresDays,
            scopes: body.scopes,
          },
          session.user,
        );
        const scopeSuffix = out.apiKey.scopes ? `, scopes: ${out.apiKey.scopes.join(', ')}` : '';
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'apikey',
          summary: `Created API key "${out.apiKey.name}" (${roleText(out.apiKey.role)}${scopeSuffix})`,
        });
        logger('api')
          .info`Gate ${gate.phoneNumber}: API key ${out.apiKey.id} "${out.apiKey.name}" (${out.apiKey.role}${scopeSuffix}) created by ${session.user}`;
        return [201, out];
      }),
    ),
    webOnly(
      route('DELETE', `${G}/api-keys/:id`, 'gate-admin', async ({ session, gate, params }) => {
        const name = await dk.revokeApiKey(store, gate.phoneNumber, params.id);
        gateEvents.closeForUser(`api-id:${params.id}`, gate.phoneNumber);
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'apikey',
          summary: `Revoked API key "${name}"`,
        });
        logger('api')
          .info`Gate ${gate.phoneNumber}: API key ${params.id} "${name}" revoked by ${session.user}`;
        return [200, { apiKeys: await dk.listApiKeys(store, gate.phoneNumber) }];
      }),
    ),

    // Gate-scoped test alert (sends email + push according to current user prefs and gate extra recipients).
    webOnly(
      route('POST', `${G}/alerts/test`, 'gate-admin', async ({ session, gate, body }) => {
        let category: dk.AlertCategory = 'gateFailures';
        if (body.category !== undefined && body.category !== null && body.category !== '') {
          const rawCat = dk.bodyText(body.category, 'category').trim();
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
      }),
    ),

    // Gate-scoped email delivery log (outbox entries attributed to this gate).
    webOnly(
      route('GET', `${G}/emails`, 'gate-admin', async ({ gate, req }) => {
        const qLimit = (req.query as Record<string, string | undefined>).limit;
        const limit = Math.min(100, Math.max(1, dk.queryInt(qLimit, 'limit', { fallback: 50 })));
        return [
          200,
          {
            emailEnabled: await canSendForGate(gate.phoneNumber),
            emails: await dk.listEmails(store, { phone: gate.phoneNumber, limit }),
          },
        ];
      }),
    ),

    // Per-gate custom logo branding (gate-admin, step-up required for mutations) + public immutable token delivery.
    webOnly(
      route(
        'PUT',
        `${G}/logo`,
        'gate-admin',
        async ({ session, gate, body }) => {
          const input = parseInput(LogoUploadBodySchema, body);
          const slot: dk.LogoSlot = input.slot ?? 'icon';
          const rawBytes = dk.decodeLogoBase64(input.data, slot);
          const validated = dk.validateLogoBinary(rawBytes, input.contentType, slot);
          const normalized = await dk.normalizeLogoToPng(
            rawBytes,
            validated.mime,
            config.cameras.ffmpeg || undefined,
            slot,
          );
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
          logger('gates')
            .info`Gate ${gate.phoneNumber}: branding ${slot} uploaded by ${session.user} (${normalized.mime}, ${normalized.bytes.length} bytes)`;
          return [200, formatLogoReply(meta)];
        },
        { bodyLimit: LOGO_BODY_LIMIT },
      ),
    ),

    webOnly(
      route('PUT', `${G}/logo/settings`, 'gate-admin', async ({ session, gate, body }) => {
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
        logger('gates')
          .info`Gate ${gate.phoneNumber}: branding settings updated by ${session.user}`;
        return [200, formatLogoReply(meta)];
      }),
    ),

    webOnly(
      route('DELETE', `${G}/logo`, 'gate-admin', async ({ session, gate, req }) => {
        const rawSlot = (req.query as Record<string, unknown> | undefined)?.slot;
        let slot: dk.LogoSlot | undefined;
        if (rawSlot !== undefined) {
          const parsed = LogoSlotSchema.safeParse(rawSlot);
          if (!parsed.success) {
            return [
              400,
              { error: 'Branding slot must be "icon", "icon_dark", "banner", or "banner_dark"' },
            ];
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
        logger('gates')
          .info`Gate ${gate.phoneNumber}: branding removed (${slot ?? 'all'}) by ${session.user}`;
        return [200, formatLogoReply(meta)];
      }),
    ),

    // Per-gate custom domain binding (gate-admin, web-only; mutations require step-up).
    webOnly(
      route('GET', `${G}/domain`, 'gate-admin', async ({ gate }) => {
        const [domainReply, gateCount] = await Promise.all([
          dk.getGateDomain(store, gate.phoneNumber, config.server.customDomains),
          dk.verifiedGateCount(store),
        ]);
        return [200, { ...domainReply, hubOrigin: HUB_ORIGIN, verifiedGateCount: gateCount }];
      }),
    ),

    webOnly(
      route('PUT', `${G}/domain`, 'gate-admin', async ({ session, gate, body }) => {
        if (await overLimit(`domain-set:${gate.phoneNumber}`, 10)) {
          return [
            429,
            { error: 'Too many custom domain updates. Wait a few minutes and try again.' },
          ];
        }
        const reservedHosts = config.server.customDomains.cnameTarget
          ? [...PUBLIC_HOSTS, config.server.customDomains.cnameTarget]
          : PUBLIC_HOSTS;
        const saved = await dk.setGateDomain(
          store,
          gate.phoneNumber,
          body.domain,
          reservedHosts,
          config.server.customDomains,
        );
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
        logger('gates')
          .info`Gate ${gate.phoneNumber}: custom domain set to ${domainName} by ${session.user}`;
        await gateAlert(
          gate.phoneNumber,
          'Custom domain updated',
          `${session.user} configured custom domain "${domainName}" (pending DNS verification).`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
        return [200, { ...saved, hubOrigin: HUB_ORIGIN, verifiedGateCount: gateCount }];
      }),
    ),

    webOnly(
      route('POST', `${G}/domain/verify`, 'gate-admin', async ({ session, gate }) => {
        if (await overLimit(`domain-verify:${gate.phoneNumber}`, 10)) {
          return [
            429,
            { error: 'Too many DNS verification attempts. Wait a few minutes and try again.' },
          ];
        }
        const result = await dk.verifyGateDomain(
          store,
          gate.phoneNumber,
          config.server.customDomains,
          domainResolver,
        );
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
          logger('gates')
            .info`Gate ${gate.phoneNumber}: custom domain ${domainName} verified by ${session.user} (${result.domain?.recordType})`;
          await gateAlert(
            gate.phoneNumber,
            'Custom domain verified',
            `${session.user} verified custom domain "${domainName}" (${result.domain?.recordType?.toUpperCase() || 'DNS'}).`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
        } else {
          logger('gates')
            .warn`Gate ${gate.phoneNumber}: custom domain ${domainName} verification failed for ${session.user}: ${result.error}`;
        }
        return [
          200,
          {
            ...result,
            hubOrigin: HUB_ORIGIN,
            verifiedGateCount: await dk.verifiedGateCount(store),
          },
        ];
      }),
    ),

    webOnly(
      route('DELETE', `${G}/domain`, 'gate-admin', async ({ session, gate }) => {
        const existing = await dk.getGateDomain(
          store,
          gate.phoneNumber,
          config.server.customDomains,
        );
        const removed = await dk.deleteGateDomain(store, gate.phoneNumber);
        await reloadDomains();
        if (removed) {
          const domainName = existing.domain?.domain || '';
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'domain.delete',
            summary: `Removed custom domain "${domainName}"`,
          });
          logger('gates')
            .info`Gate ${gate.phoneNumber}: custom domain ${domainName} removed by ${session.user}`;
          await gateAlert(
            gate.phoneNumber,
            'Custom domain removed',
            `${session.user} removed custom domain "${domainName}".`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
        }
        return [
          200,
          { ok: true, hubOrigin: HUB_ORIGIN, verifiedGateCount: await dk.verifiedGateCount(store) },
        ];
      }),
    ),

    // Per-gate OAuth / OIDC SSO providers (staff & admin ONLY; resident portal accounts never use SSO).
    webOnly(
      route('GET', `${G}/sso`, 'gate-admin', async ({ gate, req }) => {
        const providers = (await dk.listGateSsoProviders(store, gate.phoneNumber)).map(
          (provider) => {
            const redirectUris = gateSsoRedirectUris(req, gate.phoneNumber, provider.id);
            return { ...provider, redirectUri: redirectUris[0], redirectUris };
          },
        );
        return [200, { providers, callbackBaseUrl: gateSsoCallbackBaseUrl(req) }];
      }),
    ),

    webOnly(
      route('POST', `${G}/sso`, 'gate-admin', async ({ session, gate, req, body }) => {
        const created = await dk.createGateSsoProvider(store, gate.phoneNumber, body);
        await reloadSso();
        ssoFlows.invalidate(created.id);
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'sso.create',
          summary: `Added SSO provider "${created.name}" (${created.id})`,
        });
        logger('gates')
          .info`Gate ${gate.phoneNumber}: SSO provider ${created.id} "${created.name}" created by ${session.user}`;
        await gateAlert(
          gate.phoneNumber,
          'Gate SSO provider added',
          `${session.user} added SSO provider "${created.name}" (${created.id}).`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
        const redirectUris = gateSsoRedirectUris(req, gate.phoneNumber, created.id);
        return [201, { provider: { ...created, redirectUri: redirectUris[0], redirectUris } }];
      }),
    ),

    webOnly(
      route('PUT', `${G}/sso/:id`, 'gate-admin', async ({ session, gate, req, params, body }) => {
        const updated = await dk.updateGateSsoProvider(
          store,
          gate.phoneNumber,
          params.id,
          body,
          allSsoProviders(),
        );
        await reloadSso();
        ssoFlows.invalidate(updated.id);
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'sso.update',
          summary: `Updated SSO provider "${updated.name}" (${updated.id})`,
        });
        logger('gates')
          .info`Gate ${gate.phoneNumber}: SSO provider ${updated.id} "${updated.name}" updated by ${session.user}`;
        await gateAlert(
          gate.phoneNumber,
          'Gate SSO provider updated',
          `${session.user} updated SSO provider "${updated.name}" (${updated.id}).`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
        const redirectUris = gateSsoRedirectUris(req, gate.phoneNumber, updated.id);
        return [200, { provider: { ...updated, redirectUri: redirectUris[0], redirectUris } }];
      }),
    ),

    webOnly(
      route('DELETE', `${G}/sso/:id`, 'gate-admin', async ({ session, gate, params }) => {
        const { name, affectedUsers } = await dk.deleteGateSsoProvider(
          store,
          gate.phoneNumber,
          params.id,
          allSsoProviders(),
        );
        await reloadSso();
        ssoFlows.invalidate(params.id);
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'sso.delete',
          summary: `Deleted SSO provider "${name}" (${params.id})`,
        });
        logger('gates')
          .info`Gate ${gate.phoneNumber}: SSO provider ${params.id} "${name}" deleted by ${session.user} (affectedUsers=${affectedUsers})`;
        await gateAlert(
          gate.phoneNumber,
          'Gate SSO provider deleted',
          `${session.user} deleted SSO provider "${name}" (${params.id}).`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
        return [200, { ok: true, affectedUsers }];
      }),
    ),

    webOnly(
      route('POST', `${G}/sso/:id/test`, 'gate-admin', async ({ session, gate, params }) => {
        if (!dk.GATE_SSO_ID_RE.test(params.id)) return [400, { error: 'Invalid SSO provider ID' }];
        const runtimeProvider = await dk.getGateSsoProviderRuntime(
          store,
          gate.phoneNumber,
          params.id,
        );
        if (!runtimeProvider) return [404, { error: 'SSO provider not found' }];
        let diag: dk.GateSsoDiscoveryDiagnostics;
        try {
          diag = await dk.testGateSsoDiscovery(runtimeProvider, ssoFlows.discoveryTestOptions());
        } catch (err) {
          const msg = (err as Error).message || 'OIDC discovery test failed';
          logger('gates')
            .warn`Gate ${gate.phoneNumber}: OIDC discovery test failed for ${params.id} "${runtimeProvider.name}" by ${session.user}: ${msg}`;
          return [200, { ok: false, error: msg }];
        }
        const testedAt = await dk.markGateSsoTested(store, gate.phoneNumber, params.id);
        await reloadSso();
        ssoFlows.invalidate(params.id);
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'sso.test',
          summary: `Tested OIDC discovery for "${runtimeProvider.name}" (${params.id}, ${diag.jwksCount} JWKS key(s))`,
        });
        logger('gates')
          .info`Gate ${gate.phoneNumber}: OIDC discovery tested for ${params.id} "${runtimeProvider.name}" by ${session.user} (jwksCount=${diag.jwksCount})`;
        await gateAlert(
          gate.phoneNumber,
          'Gate SSO discovery tested',
          `${session.user} tested OIDC discovery for "${runtimeProvider.name}" (${params.id}).`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
        return [
          200,
          {
            ok: true,
            issuerMatch: true,
            issuer: diag.issuer,
            authorizationEndpoint: diag.authorizationEndpoint,
            tokenEndpoint: diag.tokenEndpoint,
            jwksUri: diag.jwksUri,
            jwksCount: diag.jwksCount,
            supportsAuthTime: diag.supportsAuthTime,
            testedAt,
          },
        ];
      }),
    ),

    webOnly(
      route(
        'POST',
        `${G}/sso/:id/apply-all`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const { ssoMode } = parseInput(dk.GateSsoApplyAllSchema, body);
          const { updatedCount, providerName } = await dk.applyGateSsoToAllStaff(
            store,
            gate.phoneNumber,
            params.id,
            ssoMode,
          );
          await reloadSso();
          ssoFlows.invalidate(params.id);
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'sso.apply_all',
            summary: `Applied SSO provider "${providerName}" (${ssoMode}) to ${updatedCount} staff user(s)`,
          });
          logger('gates')
            .info`Gate ${gate.phoneNumber}: SSO provider ${params.id} "${providerName}" applied (${ssoMode}) to ${updatedCount} staff user(s) by ${session.user}`;
          await gateAlert(
            gate.phoneNumber,
            'Gate SSO applied to staff',
            `${session.user} set SSO provider "${providerName}" (${ssoMode}) for ${updatedCount} staff user(s).`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
          return [
            200,
            { ok: true, updatedCount, users: await dk.gateUsers(store, gate.phoneNumber) },
          ];
        },
      ),
    ),

    // Per-gate outbound email settings (platform default + Reply-To, or per-gate BYO SMTP).
    webOnly(
      route('GET', `${G}/email`, 'gate-admin', async ({ gate }) => [
        200,
        await dk.getGateEmailSettings(store, gate.phoneNumber, platformEmailCtx),
      ]),
    ),

    webOnly(
      route('PUT', `${G}/email`, 'gate-admin', async ({ session, gate, body }) => {
        const saved = await dk.upsertGateEmailSettings(
          store,
          gate.phoneNumber,
          body,
          session.user,
          platformEmailCtx,
          gateEmailOptions,
        );
        const summary =
          saved.mode === 'smtp'
            ? `Configured custom SMTP email (${saved.smtp?.host}:${saved.smtp?.port})`
            : 'Updated gate email settings (platform default)';
        await dk.addEvent(store, gate.phoneNumber, {
          user: session.user,
          action: 'email.update',
          summary,
        });
        logger('gates')
          .info`Gate ${gate.phoneNumber}: email settings updated (mode=${saved.mode}) by ${session.user}`;
        await gateAlert(
          gate.phoneNumber,
          'Gate email settings updated',
          `${session.user} ${saved.mode === 'smtp' ? `configured custom SMTP (${saved.smtp?.host}:${saved.smtp?.port})` : 'updated outbound email settings (platform default)'}.`,
          'adminAudit',
        ).catch(logged('email', 'Admin audit alert not sent'));
        return [200, saved];
      }),
    ),

    webOnly(
      route('DELETE', `${G}/email`, 'gate-admin', async ({ session, gate }) => {
        const { deleted, email } = await dk.deleteGateEmailSettings(
          store,
          gate.phoneNumber,
          platformEmailCtx,
        );
        if (deleted) {
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'email.delete',
            summary: 'Reset gate email settings to platform default',
          });
          logger('gates')
            .info`Gate ${gate.phoneNumber}: email settings reset to default by ${session.user}`;
          await gateAlert(
            gate.phoneNumber,
            'Gate email settings reset',
            `${session.user} reset outbound email settings to the platform default.`,
            'adminAudit',
          ).catch(logged('email', 'Admin audit alert not sent'));
        }
        return [200, { ok: true, email }];
      }),
    ),

    webOnly(
      route('POST', `${G}/email/test`, 'gate-admin', async ({ session, gate }) => {
        if (
          (await overLimit(`email-test:${gate.phoneNumber}`, 5)) ||
          (await overLimit(`email-test-user:${session.user}`, 5))
        ) {
          return [429, { error: 'Too many test emails sent. Wait a few minutes and try again.' }];
        }
        const user = await dk.getUser(store, session.user);
        if (!user?.email) {
          return [
            400,
            {
              error: 'Add and verify an email address on your account before sending a test email.',
            },
          ];
        }
        const result = await dk.sendGateTestEmail(store, gate.phoneNumber, user.email, {
          mailer,
          platformFrom: config.email.from,
          siteName: await siteNameOf(gate.phoneNumber),
          ...gateEmailOptions,
        });
        if (result.ok) {
          logger('gates')
            .info`Gate ${gate.phoneNumber}: test email (${result.mode}) sent to ${user.email} by ${session.user}`;
        } else {
          logger('gates')
            .warn`Gate ${gate.phoneNumber}: test email (${result.mode}) failed for ${session.user}: ${result.error}`;
        }
        return [200, result];
      }),
    ),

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
