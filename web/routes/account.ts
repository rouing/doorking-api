/**
 * @module web/routes/account
 *
 * The signed-in user's own settings, password, passkeys and linked sign-ins.
 */
import * as dk from '../../index.ts';
import { requestHost } from '../auth.ts';
import { type Route, route } from '../routing.ts';
import type { Modules } from '../modules.ts';
import { logger } from '../../src/logging.ts';
import { listUserSessions, revokeUserSession, type SessionTimeouts } from '../../src/users.ts';

/**
 * Account routes.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function accountRoutes(modules: Modules): Route[] {
  const {
    asGate,
    config,
    effectiveRelayLabels,
    eligibleSocialResidentGates,
    gateEvents,
    isSocialResidentGateEligible,
    logged,
    mailer,
    NO_EMAIL,
    permittedRelaysForUser,
    prefsOf,
    siteNameOf,
    SOCIAL_GATE_DISABLED,
    SOCIAL_STAFF_FORBIDDEN,
    STEP_UP_MS,
    store,
  } = modules.context;
  const {
    allSsoProviders,
    approvals,
    clientIp,
    confirmOwnPassword,
    hostGatePhone,
    meReply,
    originForAllowedHost,
    overLimit,
    passwordOff,
    providerOf,
    pushApprovals,
    reauthNeed,
    reauthRefusal,
    relyingParty,
    RESET_PER_ACCOUNT,
    socialCookieOpts,
    socialFlows,
    socialHubOrigin,
    socialProviderOf,
    socialProviders,
    stepUpRefusal,
    stepUpUntil,
    strongUntil,
  } = modules.auth;
  const { editOpts, editResidentInCache, withHistory } = modules.editing;
  const { gateAlert, mailTo, securityAlert, sendVerification } = modules.mail;
  const passkeysReply = async (user: string) => {
    const fcmOn = modules.push.fcmEnabled();
    const [passkeys, userHandle, fcmTokens, bioKeys] = await Promise.all([
      dk.listPasskeys(store, user),
      dk.passkeyUserHandle(store, user),
      fcmOn ? dk.listFcmTokens(store, user) : Promise.resolve([]),
      fcmOn ? dk.listBiometricKeys(store, user) : Promise.resolve([]),
    ]);
    return {
      passkeys,
      userHandle,
      pushApprovalAvailable: fcmOn && fcmTokens.length > 0 && bioKeys.length > 0,
    };
  };
  const fcmReply = async (user: string) => ({
    enabled: modules.push.fcmEnabled(),
    tokens: await dk.listFcmTokens(store, user),
  });
  const sessionTimeouts = (): SessionTimeouts => ({
    idleMs: config.security.sessionIdleMinutes * 60_000,
    maxAgeMs: config.security.sessionMaxHours * 3_600_000,
    nativeIdleMs: config.security.nativeSessionIdleDays * 86_400_000,
    nativeMaxAgeMs: config.security.nativeSessionMaxDays * 86_400_000,
  });
  const activeSessionsReply = async (user: string, currentTokenHash?: string) => ({
    sessions: await listUserSessions(store, user, { ...sessionTimeouts(), currentTokenHash }),
  });
  const aiClientsReply = async (user: string) => {
    const sessions = await dk.listMcpSessions(store, user);
    const enriched = await Promise.all(
      sessions.map(async (s) => {
        const relaySummary: Array<{
          phone: string;
          siteName: string;
          relays: Array<{ relay: number; name: string }>;
        }> = [];
        for (const [phone, relayList] of Object.entries(s.relays)) {
          const [labels, siteName] = await Promise.all([
            effectiveRelayLabels(phone),
            siteNameOf(phone),
          ]);
          relaySummary.push({
            phone,
            siteName: siteName || `Gate ${phone}`,
            relays: relayList.map((r) => ({ relay: r, name: labels[String(r)] || `Relay ${r}` })),
          });
        }
        return { ...s, clientType: s.clientType ?? 'mcp', relaySummary };
      }),
    );
    return { clients: enriched };
  };

  function deviceLabelFrom(given: unknown, userAgent: unknown): string {
    const custom = dk.bodyText(given, 'label').trim().slice(0, 80);
    if (custom) return custom;
    const ua = dk.toText(userAgent);
    if (!ua) return 'Another device';
    const browser = /Edg\//i.test(ua)
      ? 'Edge'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Chrome\//i.test(ua)
          ? 'Chrome'
          : /Safari\//i.test(ua)
            ? 'Safari'
            : '';
    const os = /Android/i.test(ua)
      ? 'Android'
      : /iPhone|iPad/i.test(ua)
        ? 'iOS'
        : /Mac OS X/i.test(ua)
          ? 'macOS'
          : /Windows/i.test(ua)
            ? 'Windows'
            : /Linux/i.test(ua)
              ? 'Linux'
              : '';
    if (browser && os) return `${browser} on ${os}`;
    return browser || os || 'Another device';
  }

  /** Resolves enabled resident portal units for `username` along with their current directory call-box phone. */
  async function linkedResidentUnits(username: string, socialOnly = false) {
    const owned = await dk.ownedPortalUnitsAllGates(store, username);
    if (!owned.length) return [];
    const byGate = new Map<string, string[]>();
    for (const row of owned) byGate.set(row.phone, [...(byGate.get(row.phone) || []), row.code]);
    const out: Array<{
      gatePhone: string;
      directoryCode: string;
      phone: string;
      areaCode: string;
    }> = [];
    for (const [gatePhone, codes] of byGate) {
      if (socialOnly && !(await isSocialResidentGateEligible(username, gatePhone))) continue;
      const rec = await dk.getGate(store, gatePhone);
      if (!rec) continue;
      const portal = dk.normalizeResidentPortalPrefs(
        (await prefsOf(gatePhone)).residentPortal,
        rec.systemFamily,
      );
      if (!portal.enabled) continue;
      const working = await dk.loadWorkingState(store, gatePhone);
      const residents = working?.state.residents || [];
      for (const codeKey of codes) {
        const unit = residents.find((r) => dk.noteKey(r.directoryCode) === codeKey);
        if (!unit) continue;
        const areaCode = unit.areaCode || '';
        const digits = `${areaCode}${unit.phone || ''}`.replace(/\D/g, '');
        out.push({ gatePhone, directoryCode: unit.directoryCode, phone: digits, areaCode });
      }
    }
    return out;
  }

  /** Syncs a resident's updated phone directly into their linked gate directory unit(s). */
  async function syncLinkedUnitPhones(
    session: Parameters<typeof withHistory>[0],
    e164Phone: string,
    socialOnly = false,
  ): Promise<{
    sync?: { updatedUnits: string[]; nextScheduledSend: string | null };
    warnings: string[];
  }> {
    const trimmedPhone = String(e164Phone ?? '').trim();
    const linked = trimmedPhone ? await linkedResidentUnits(session.user, socialOnly) : [];
    if (!trimmedPhone || !linked.length) return { warnings: [] };
    const updatedUnits: string[] = [];
    const nextSends: string[] = [];
    const warnings: string[] = [];
    const byGate = new Map<string, typeof linked>();
    for (const item of linked)
      byGate.set(item.gatePhone, [...(byGate.get(item.gatePhone) || []), item]);
    for (const [gatePhone, units] of byGate) {
      try {
        const rec = await dk.getGate(store, gatePhone);
        if (!rec) continue;
        const gate = asGate(rec, 'resident', session.user);
        const adapter = dk.getFamilyAdapter(gate.systemFamily);
        const opts = await editOpts(gate);
        for (const unit of units) {
          const nextFields = adapter.directory.phoneFields(trimmedPhone, {
            areaCode: unit.areaCode,
            phone: unit.phone,
          });
          if (!nextFields) continue;
          const targetDigits = `${nextFields.areaCode}${nextFields.phone}`.replace(/\D/g, '');
          if (unit.phone === targetDigits) continue;
          const editReply = await withHistory(
            session,
            gate,
            {
              summary: `Resident ${session.user} (unit ${unit.directoryCode}) updated call-box phone number`,
            },
            (ctx) =>
              editResidentInCache(gate.phoneNumber, unit.directoryCode, nextFields, opts, ctx),
          );
          if (editReply[0] >= 300) {
            const msg =
              dk.toText((editReply[1] as { error?: unknown })?.error) ||
              'Could not update gate directory';
            warnings.push(`Unit ${unit.directoryCode}: ${msg}`);
            continue;
          }
          updatedUnits.push(unit.directoryCode);
          const nextSend = await dk.nextScheduledSend(store, gate.phoneNumber, {
            enable1812Writes: config.dks.enable1812Writes,
          });
          if (nextSend) nextSends.push(nextSend);
          await gateAlert(
            gate.phoneNumber,
            `Resident updated call-box phone (Unit ${unit.directoryCode})`,
            `${session.user} (directory code ${unit.directoryCode}) updated their call-box phone number to ${dk.fmtPhone(targetDigits)} in the working copy.${nextSend ? ` Next scheduled send: ${new Date(nextSend).toLocaleString('en-US')}.` : ' Please review and click Send to gate.'}`,
            'residentChanges',
          ).catch(logged('gate', `Gate ${gate.phoneNumber}: phone-update admin alert failed`));
        }
      } catch (err) {
        const msg = (err as Error).message || 'Could not update gate directory';
        logger('gate')
          .warn`Gate ${gatePhone}: resident phone sync for ${session.user} failed: ${msg}`;
        warnings.push(`Gate ${gatePhone}: ${msg}`);
      }
    }
    return {
      sync: updatedUnits.length
        ? { updatedUnits, nextScheduledSend: nextSends.sort()[0] || null }
        : undefined,
      warnings,
    };
  }

  /** Resolves all buzz-openable relays per gate accessible to `username`, with each relay's current hidden state. */
  async function accessiblePortalRelays(
    username: string,
    hiddenRelays: Record<string, number[]>,
    socialOnly = false,
  ) {
    const gates = socialOnly
      ? await eligibleSocialResidentGates(username)
      : await dk.userGates(store, username);
    const out: Array<{
      phone: string;
      siteName: string;
      systemFamily: string;
      connType: string;
      relays: Array<{ relay: number; name: string; hidden: boolean }>;
    }> = [];
    for (const g of gates) {
      const prefs = await prefsOf(g.phoneNumber);
      const allowed = await permittedRelaysForUser(g, g.role, username, { prefs });
      if (!allowed.length) continue;
      const labels = await effectiveRelayLabels(g.phoneNumber, {
        systemFamily: g.systemFamily,
        prefs,
      });
      const hidden = new Set(hiddenRelays[g.phoneNumber] || []);
      const siteName = (await siteNameOf(g.phoneNumber)) || `Gate ${g.phoneNumber}`;
      out.push({
        phone: g.phoneNumber,
        siteName,
        systemFamily: g.systemFamily,
        connType: g.connType,
        relays: allowed.map((relay) => ({
          relay,
          name: labels[String(relay)] || `Relay ${relay}`,
          hidden: hidden.has(relay),
        })),
      });
    }
    return out;
  }

  return [
    // The signed-in user's own settings: GET { username, email, pendingEmail, phone, dark, notifyAccess, notifyAlerts, hiddenRelays, portalRelays };
    // PUT changes any of email (needs the current password), phone, dark, notifyAccess, notifyAlerts, hiddenRelays.
    route(
      'GET',
      '/api/me',
      'user',
      async ({ session }) => {
        const user = await dk.getUser(store, session.user);
        if (!user) return [401, { error: 'Not logged in' }];
        const base = await meReply(user);
        const socialOnly = session.authClass === 'social_resident';
        const [linkedUnits, portalRelays] = await Promise.all([
          linkedResidentUnits(session.user, socialOnly),
          accessiblePortalRelays(session.user, user.hiddenRelays, socialOnly),
        ]);
        const fallbackPhone =
          !base.phone && linkedUnits.length
            ? linkedUnits.map((u) => u.phone).find(Boolean) || ''
            : '';
        const displayPhone =
          base.phone || (fallbackPhone.length === 10 ? `+1${fallbackPhone}` : fallbackPhone);
        const publicLinkedUnits = linkedUnits.map(({ gatePhone, directoryCode, phone }) => ({
          gatePhone,
          directoryCode,
          phone,
        }));
        return [
          200,
          {
            ...base,
            phone: displayPhone,
            portalRelays,
            ...(publicLinkedUnits.length && { linkedUnits: publicLinkedUnits }),
          },
        ];
      },
      { socialAllowed: 'all' },
    ),
    // { email?, phone?, dark?, notifyAccess?, notifyAlerts?, hiddenRelays? }. A new email waits for its confirmation link (sent to it); the
    // old confirmed address is told about the change. For residents with portal units, updating phone also updates their
    // unit's call-box phone in the gate working copy so they can self-serve update it.
    route(
      'PUT',
      '/api/me',
      'user',
      async ({ session, body }) => {
        const was = await dk.getUser(store, session.user);
        if (!was) return [401, { error: 'Not logged in' }];
        const isSocialSession = session.authClass === 'social_resident';
        if (isSocialSession) {
          if (
            body.email !== undefined &&
            dk.bodyText(body.email, 'email').trim().toLowerCase() !==
              (was.email || '').toLowerCase()
          ) {
            return [403, { error: SOCIAL_STAFF_FORBIDDEN }];
          }
          const pureResident = await dk.isResidentOnlyUser(store, session.user);
          if (!pureResident && (body.notifyAlerts !== undefined || body.alertPrefs !== undefined)) {
            return [403, { error: SOCIAL_STAFF_FORBIDDEN }];
          }
        }
        if (
          !isSocialSession &&
          body.email !== undefined &&
          ![was.email, was.pendingEmail].includes(
            dk.bodyText(body.email, 'email').trim().toLowerCase(),
          )
        ) {
          const refused = await reauthRefusal(session, 'email', body.password); // a changed email could take over the account by password reset
          if (refused) return refused;
        }
        const user = await dk.updateUserSettings(store, session.user, {
          email: isSocialSession ? undefined : body.email,
          dark: body.dark,
          phone: body.phone,
          notifyAccess: body.notifyAccess,
          notifyAlerts: body.notifyAlerts,
          alertPrefs: body.alertPrefs,
          hiddenRelays: body.hiddenRelays,
        });
        const warnings: string[] = [];
        if (user.pendingEmail && user.pendingEmail !== was.pendingEmail) {
          // The new address is saved (waiting) either way; a failed confirmation email is reported, not refused.
          let emailWarning = '';
          try {
            await sendVerification(user.username);
          } catch {
            emailWarning =
              "Saved, but the confirmation email couldn't be sent. Use Send the link again.";
          }
          if (emailWarning) warnings.push(emailWarning);
          if (user.email)
            await mailTo(
              user.email,
              dk.messages.emailChanged(user.username, user.pendingEmail),
              'security',
            );
          logger('session')[
            !mailer || emailWarning ? 'warn' : 'info'
          ]`${user.username} asked to change their email (confirmation ${!mailer ? 'not sent: email is off' : emailWarning ? 'not queued' : 'sent'})`;
        }

        const phoneSyncResult =
          body.phone !== undefined && user.phone
            ? await syncLinkedUnitPhones(session, user.phone, isSocialSession)
            : { sync: undefined, warnings: [] };
        const gatePhoneSync = phoneSyncResult.sync;
        if (phoneSyncResult.warnings.length) {
          warnings.push(
            `Saved, but your call-box phone could not be synced to all gates (${phoneSyncResult.warnings.join('; ')}).`,
          );
        }
        const warning = warnings.join(' ');

        return [
          200,
          {
            ...(await meReply(user)),
            ...(warning && { warning }),
            ...(gatePhoneSync && { gatePhoneSync }),
          },
        ];
      },
      { socialAllowed: 'all' },
    ),
    // Sends the confirmation link for the pending email again.
    route('POST', '/api/me/email/resend', 'user', async ({ session }) => {
      if (!mailer) return [503, { error: NO_EMAIL }];
      if (await overLimit(`verify-resend:${session.user}`, RESET_PER_ACCOUNT)) {
        return [
          429,
          { error: 'Too many confirmation emails requested. Try again in a few minutes.' },
        ];
      }
      const user = await dk.getUser(store, session.user);
      if (!user) return [401, { error: 'Not logged in' }];
      if (!user.pendingEmail) return [400, { error: 'There is no email waiting to be confirmed' }];
      await sendVerification(user.username);
      return [200, { ok: true }];
    }),

    // Changes the user's own password ({ current, password }); their other sessions end.
    route('PUT', '/api/me/password', 'user', async ({ session, body }) => {
      const off = await passwordOff(session.user);
      if (off) return [403, { error: off }];
      const currentUser = await dk.getUser(store, session.user);
      if (currentUser && !currentUser.hasPassword) {
        const reauth = await reauthRefusal(session, 'email', body.current);
        if (reauth) return [reauth[0], { ...(reauth[1] as object), code: 'REAUTH_REQUIRED' }];
      }
      const refused = await confirmOwnPassword(session.user, body.current);
      if (refused) return refused;
      await dk.changeOwnPassword(store, session.user, {
        current: body.current,
        next: body.password,
        keepSession: session.tokenHash,
      });
      gateEvents.closeForUser(session.user);
      await securityAlert(session.user, 'Your password was changed');
      logger('session').info`${session.user} changed their password`;
      return [200, { ok: true }];
    }),

    // Incoming recipient-accepted gate share and Resident Portal invitations.
    route(
      'GET',
      '/api/me/share-invites',
      'user',
      async ({ session }) => [200, { invites: await dk.listMyShareInvites(store, session.user) }],
      { socialAllowed: 'all' },
    ),
    route(
      'POST',
      '/api/me/share-invites/:id/accept',
      'user',
      async ({ session, params }) => {
        try {
          const invite = await dk.acceptShareInvite(store, session.user, params.id, {
            isSocialResident: session.authClass === 'social_resident',
            hasStepUp: Boolean(stepUpUntil(session)),
          });
          if (invite.role !== 'resident') gateEvents.closeForUser(session.user);
          return [200, { shareInvite: invite }];
        } catch (err) {
          const e = err as { code?: string };
          if (e?.code === 'STEP_UP_REQUIRED') return await stepUpRefusal(session);
          throw err;
        }
      },
      { socialAllowed: 'all' },
    ),
    route(
      'POST',
      '/api/me/share-invites/:id/decline',
      'user',
      async ({ session, params }) => {
        const shareInvite = await dk.declineShareInvite(store, session.user, params.id);
        return [200, { shareInvite }];
      },
      { socialAllowed: 'all' },
    ),
    // Self-service account deletion (R-7=B, PR1-12, A2-13).
    route(
      'DELETE',
      '/api/me',
      'user',
      async ({ session, body, req, reply }) => {
        if (body.confirm !== true) {
          return [400, { error: 'Account deletion requires confirm: true.' }];
        }
        await dk.deleteSelfAccount(store, session.user);
        gateEvents.closeForUser(session.user);
        reply.clearCookie('sid', modules.auth.sessionCookieOpts(req));
        logger('session').info`${session.user} deleted their account`;
        return [200, { deleted: true }];
      },
      { socialAllowed: 'pure-resident' },
    ),

    // Passkeys of the signed-in user (another way to sign in): { passkeys, userHandle } (userHandle: the account's
    // WebAuthn user handle, null before its first passkey). Adding one: POST options { password } (the current
    // password, checked like a sign-in: 5 wrong tries pause it; not asked when the account has none, as when it signs in
    // with single sign-on, or for the first passkey within 2 minutes of signing in), then POST { name, response } with
    // the browser's answer. { auto: true } in both: the browser saving a passkey by itself right after a password sign-in
    // (no prompt, so the device may not check the user; their passkey sign-ins still must): only for the first passkey
    // within 2 minutes of signing in, else 409 (the password is not asked, so a refused try isn't counted).
    route('GET', '/api/me/passkeys', 'user', async ({ session }) => [
      200,
      await passkeysReply(session.user),
    ]),
    route('POST', '/api/me/passkeys/options', 'user', async ({ session, req, body }) => {
      const rp = relyingParty(req);
      if (!rp) return [400, { error: modules.auth.NO_PASSKEY_SITE }];
      if (body.auto === true) {
        if ((await reauthNeed(session, 'add-passkey')) !== 'ok')
          return [
            409,
            {
              error:
                'A passkey is saved automatically only right after signing in, for the first one',
            },
          ];
        return [200, await dk.autoRegistrationOptions(store, session.user, rp)];
      }
      if (body.approval) {
        if (!approvals.accepts(session.user, body.approval))
          return [
            403,
            {
              error:
                'That approval code is wrong or has expired. Create a new one on the other device.',
            },
          ];
        return [200, await dk.registrationOptions(store, session.user, rp)];
      }
      const refused = await reauthRefusal(session, 'add-passkey', body.password);
      if (refused) return refused;
      return [200, await dk.registrationOptions(store, session.user, rp)];
    }),
    route('POST', '/api/me/passkeys', 'user', async ({ session, req, body }) => {
      const rp = relyingParty(req);
      if (!rp) return [400, { error: modules.auth.NO_PASSKEY_SITE }];
      const add = body.auto === true ? dk.addAutoPasskey : dk.addPasskey;
      const passkey = await add(store, session.user, body.response, body.name, rp);
      approvals.drop(session.user);
      logger('session')
        .info`${session.user} added passkey "${passkey.name}" for ${rp.rpID}${body.auto === true ? ' (saved by the browser after a password sign-in)' : ''}`;
      await securityAlert(session.user, `A passkey ("${passkey.name}") was added`);
      return [201, await passkeysReply(session.user)];
    }),
    // Approving another device (needs a passkey confirmation, see STEP_UP): a one-time code that lets another session of
    // this account add a passkey without confirming with one, for 10 minutes: { code, expiresAt }. That session sends
    // it as { approval } to POST options above (5 wrong codes drop it).
    route('POST', '/api/me/passkeys/approval', 'user', async ({ session }) => {
      const out = approvals.create(session.user);
      logger('session').info`${session.user} created a code to add a passkey on another device`;
      await securityAlert(session.user, 'A code to add a passkey on another device was created');
      return [201, out];
    }),
    // Push-notification passkey approval (2-digit number match + hardware ECDSA P-256 verification on Android).
    route('POST', '/api/me/passkey-approval-requests', 'user', async ({ session, req, body }) => {
      if (await overLimit(`push-approval:${session.user}`, 5)) {
        return [429, { error: 'Too many approval requests. Try again in a few minutes.' }];
      }
      if (!modules.push.fcmEnabled()) {
        return [503, { error: 'Push approval is not available on this server.' }];
      }
      const [fcmTokens, bioKeys] = await Promise.all([
        dk.listFcmTokens(store, session.user),
        dk.listBiometricKeys(store, session.user),
      ]);
      if (!fcmTokens.length || !bioKeys.length) {
        return [
          409,
          {
            error:
              'Push approval requires a registered Android device with notifications and biometric approval enabled.',
          },
        ];
      }
      const deviceLabel = deviceLabelFrom(body.deviceLabel, req.headers['user-agent']);
      const ip = clientIp(req);
      const created = pushApprovals.create(session.user, session.tokenHash, { deviceLabel, ip });
      await modules.push.sendFcmDataToUser(session.user, {
        title: 'Approve passkey request',
        body: `${deviceLabel}${ip ? ` (${ip})` : ''} wants to add a passkey to your account.`,
        url: '/',
        tag: `passkey-approval-${created.id}`,
        data: {
          type: 'passkey_approval',
          requestId: created.id,
          deviceLabel,
          ip,
          choices: JSON.stringify(created.choices),
          expiresAt: created.expiresAt,
        },
      });
      logger('session')
        .info`${session.user} requested push passkey approval (${deviceLabel}, ${ip})`;
      return [
        201,
        { id: created.id, numberMatch: created.numberMatch, expiresAt: created.expiresAt },
      ];
    }),
    route('GET', '/api/me/passkey-approval-requests/pending', 'user', ({ session }) => [
      200,
      { requests: pushApprovals.listPendingForUser(session.user) },
    ]),
    route('GET', '/api/me/passkey-approval-requests/:id', 'user', ({ session, params }) => {
      const result = pushApprovals.getForRequester(session.user, session.tokenHash, params.id);
      if (!result) return [404, { error: 'Approval request not found' }];
      return [200, result];
    }),
    route(
      'POST',
      '/api/me/passkey-approval-requests/:id/respond',
      'user',
      async ({ session, params, body }) => {
        const decision = dk.bodyText(body.decision, 'decision').trim().toLowerCase();
        if (decision !== 'approve' && decision !== 'deny') {
          return [400, { error: 'Decision must be "approve" or "deny"' }];
        }
        if (decision === 'deny') {
          const res = pushApprovals.deny(session.user, params.id);
          if (!res.ok) {
            if (res.status === 'not_found') return [404, { error: 'Approval request not found' }];
            return [
              409,
              {
                error:
                  res.status === 'expired'
                    ? 'Approval request has expired'
                    : 'Approval request was already handled',
                status: res.status,
              },
            ];
          }
          logger('session').info`${session.user} denied push passkey approval request ${params.id}`;
          return [200, { ok: true, status: 'denied' }];
        }
        const pending = pushApprovals.getPending(session.user, params.id);
        if (!pending) {
          return [404, { error: 'Approval request not found, expired, or already handled' }];
        }
        const pickedNumber = dk.bodyInt(body.pickedNumber, 'pickedNumber', {
          message: 'A 2-digit confirmation number is required',
        });
        await dk.verifyBiometricSignature(store, session.user, {
          keyId: body.biometricKeyId,
          challenge: pending.challenge,
          signature: body.signature,
        });
        if (pickedNumber !== pending.numberMatch) {
          pushApprovals.approve(session.user, params.id, pickedNumber, '');
          logger('session')
            .warn`${session.user} chose the wrong number for push passkey approval ${params.id} (marked denied)`;
          return [
            403,
            {
              error: 'The selected number did not match. The request has been denied.',
              status: 'denied',
            },
          ];
        }
        const { code } = approvals.create(session.user);
        const approved = pushApprovals.approve(session.user, params.id, pickedNumber, code);
        if (!approved.ok) {
          approvals.drop(session.user);
          return [
            409,
            {
              error:
                approved.status === 'expired'
                  ? 'Approval request has expired'
                  : 'Approval request was already handled',
              status: approved.status,
            },
          ];
        }
        logger('session')
          .info`${session.user} approved push passkey request ${params.id} with hardware biometric key`;
        await securityAlert(
          session.user,
          'A passkey addition on another device was approved via push notification',
        );
        return [200, { ok: true, status: 'approved' }];
      },
    ),
    route('PUT', '/api/me/passkeys/:id', 'user', async ({ session, params, body }) => {
      await dk.renamePasskey(store, session.user, params.id, body.name);
      return [200, await passkeysReply(session.user)];
    }),
    route('DELETE', '/api/me/passkeys/:id', 'user', async ({ session, params }) => {
      const refused = await reauthRefusal(session, 'remove-passkey');
      if (refused) return refused;
      if (
        !(await dk.signInLeftWithoutPasskey(
          store,
          session.user,
          params.id,
          allSsoProviders(),
          socialProviders(),
        ))
      ) {
        return [
          409,
          {
            error:
              'This is your only way to sign in. Set a password, add another passkey or link another account first.',
          },
        ];
      }
      const name = await dk.removePasskey(store, session.user, params.id);
      logger('session').info`${session.user} removed passkey "${name}"`;
      await securityAlert(session.user, `A passkey ("${name}") was removed`);
      return [200, await passkeysReply(session.user)];
    }),

    // The signed-in account's linked sign-ins: { identities: [{ provider, providerName, subject, email, linkedAt,
    // lastUsedAt }] }; DELETE unlinks one (refused when it is the only way left to sign in).
    route('GET', '/api/me/sso', 'user', async ({ session }) => [
      200,
      { identities: await dk.listIdentities(store, session.user, allSsoProviders()) },
    ]),
    route('DELETE', '/api/me/sso/:provider/:subject', 'user', async ({ session, params }) => {
      await dk.unlinkIdentity(
        store,
        session.user,
        { provider: params.provider, subject: params.subject },
        allSsoProviders(),
      );
      const name = providerOf(params.provider)?.name || params.provider;
      await securityAlert(session.user, `Sign-in with ${name} was unlinked from your account`);
      logger('session').info`${session.user} unlinked a ${name} sign-in`;
      return [200, { identities: await dk.listIdentities(store, session.user, allSsoProviders()) }];
    }),

    // Consumer social sign-in identities for Resident Portal access.
    route(
      'GET',
      '/api/me/social',
      'user',
      async ({ session }) => {
        const providers = socialProviders();
        const enabled = config.socialLogin.enabled && providers.length > 0;
        const [eligibleGates, isResidentOnly, identities] = await Promise.all([
          eligibleSocialResidentGates(session.user),
          dk.isResidentOnlyUser(store, session.user),
          dk.listSocialIdentities(store, session.user, config.socialLogin.providers),
        ]);
        const canLink =
          enabled && eligibleGates.length > 0 && (session.authClass === 'full' || isResidentOnly);
        let lockReason: string | null = null;
        if (!enabled) lockReason = 'Social login is not enabled on this server.';
        else if (!eligibleGates.length)
          lockReason = 'Social login is only available for Resident Portal accounts.';
        else if (session.authClass === 'social_resident' && !isResidentOnly) {
          lockReason =
            'Sign in with your password, passkey, or staff SSO to manage linked social logins on a staff account.';
        }
        return [
          200,
          {
            enabled,
            providers: providers.map(dk.toPublicSocialInfo),
            identities,
            canLink,
            lockReason,
          },
        ];
      },
      { socialAllowed: 'all' },
    ),
    route(
      'POST',
      '/api/me/social/start',
      'user',
      async ({ session, req, reply, body }) => {
        const provider = socialProviderOf(body.provider);
        if (!provider) return [404, { error: 'That social sign-in provider is not available.' }];
        const [eligible, isResidentOnly] = await Promise.all([
          eligibleSocialResidentGates(session.user),
          dk.isResidentOnlyUser(store, session.user),
        ]);
        if (!eligible.length) {
          return [
            403,
            { error: 'Social login can only be linked to accounts with Resident Portal access.' },
          ];
        }
        const bound = hostGatePhone(req);
        if (bound && !eligible.some((g) => g.phoneNumber === bound)) {
          return [403, { error: SOCIAL_GATE_DISABLED }];
        }
        if (session.authClass === 'social_resident') {
          if (!isResidentOnly) return [403, { error: SOCIAL_STAFF_FORBIDDEN }];
          if (Date.now() - session.signedInAt > STEP_UP_MS) {
            return [
              403,
              {
                error:
                  'For your security, sign out and sign in again to link another social login.',
              },
            ];
          }
        } else if (!isResidentOnly) {
          if (!stepUpUntil(session)) return await stepUpRefusal(session);
        } else {
          const refused = await reauthRefusal(session, 'add-passkey', body.password);
          if (refused) return refused;
        }
        const hubOrigin = socialHubOrigin(req);
        const returnHost = requestHost(req);
        if (!hubOrigin || !originForAllowedHost(returnHost))
          return [400, { error: modules.auth.NO_SOCIAL_SITE }];
        const isNative = body.native === true;
        let initBindingHash: Buffer = Buffer.alloc(0);
        if (!isNative) {
          const initBinding = dk.randomSocialToken();
          initBindingHash = dk.hashSocialBinding(initBinding);
          reply.setCookie(
            'dk_social_init',
            initBinding,
            socialCookieOpts(req, { maxAge: 600, sameSite: 'lax' }),
          );
        }
        const ticket = socialFlows.issueInitTicket({
          initBindingHash,
          returnHost,
          hostGatePhone: bound,
          providerId: provider.id,
          mode: 'link',
          linkUsername: session.user,
          linkAuthClass: session.authClass,
          native: isNative,
        });
        return [200, { url: `${hubOrigin}/api/social/begin?t=${encodeURIComponent(ticket)}` }];
      },
      { socialAllowed: 'pure-resident' },
    ),
    route(
      'DELETE',
      '/api/me/social/:provider/:subject',
      'user',
      async ({ session, params }) => {
        const isResidentOnly = await dk.isResidentOnlyUser(store, session.user);
        if (session.authClass === 'social_resident') {
          if (!isResidentOnly) return [403, { error: SOCIAL_STAFF_FORBIDDEN }];
          if (Date.now() - session.signedInAt > STEP_UP_MS) {
            return [
              403,
              { error: 'For your security, sign out and sign in again to unlink a social login.' },
            ];
          }
        } else if (!isResidentOnly) {
          if (!stepUpUntil(session)) return await stepUpRefusal(session);
        }
        const canUnlink = await dk.canUnlinkSocialIdentity(
          store,
          session.user,
          params.provider,
          params.subject,
          allSsoProviders(),
          socialProviders().map((p) => p.id),
        );
        if (!canUnlink) {
          return [
            409,
            {
              error:
                'This is your only way to sign in. Set a password, add a passkey, or link another account first.',
            },
          ];
        }
        const removed = await dk.unlinkSocialIdentity(
          store,
          session.user,
          params.provider,
          params.subject,
        );
        if (!removed) return [404, { error: 'Linked social account not found.' }];
        const name = socialProviderOf(params.provider)?.name || params.provider;
        await securityAlert(
          session.user,
          `Social sign-in with ${name} was unlinked from your account`,
        );
        logger('session').info`${session.user} unlinked social sign-in (${name})`;
        return [
          200,
          {
            identities: await dk.listSocialIdentities(
              store,
              session.user,
              config.socialLogin.providers,
            ),
          },
        ];
      },
      { socialAllowed: 'pure-resident' },
    ),

    // Web Push subscriptions for the signed-in user (installed PWA / browser alerts).
    route(
      'GET',
      '/api/me/push',
      'user',
      async ({ session }) => [
        200,
        {
          publicKey: await modules.push.publicKey(),
          subscriptions: await dk.listPushSubscriptions(store, session.user),
        },
      ],
      { socialAllowed: 'pure-resident' },
    ),
    route(
      'POST',
      '/api/me/push',
      'user',
      async ({ session, body }) => {
        await dk.savePushSubscription(store, session.user, body);
        return [200, { subscriptions: await dk.listPushSubscriptions(store, session.user) }];
      },
      { socialAllowed: 'pure-resident' },
    ),
    route(
      'DELETE',
      '/api/me/push/:id',
      'user',
      async ({ session, params }) => {
        await dk.deletePushSubscription(store, session.user, params.id);
        return [200, { subscriptions: await dk.listPushSubscriptions(store, session.user) }];
      },
      { socialAllowed: 'pure-resident' },
    ),
    route(
      'POST',
      '/api/me/push/test',
      'user',
      async ({ session }) => {
        if (await overLimit(`push-test:${session.user}`, 5)) {
          return [429, { error: 'Too many test notifications sent. Try again in a few minutes.' }];
        }
        return [200, await modules.push.sendTestPush(session.user)];
      },
      { socialAllowed: 'pure-resident' },
    ),

    // Android Firebase Cloud Messaging (FCM) device tokens for the signed-in user.
    route(
      'GET',
      '/api/me/fcm',
      'user',
      async ({ session }) => [200, await fcmReply(session.user)],
      { socialAllowed: 'pure-resident' },
    ),
    route(
      'POST',
      '/api/me/fcm',
      'user',
      async ({ session, body }) => {
        await dk.saveFcmToken(store, session.user, body, session.tokenHash || null);
        return [200, await fcmReply(session.user)];
      },
      { socialAllowed: 'pure-resident' },
    ),
    route(
      'POST',
      '/api/me/fcm/unregister',
      'user',
      async ({ session, body }) => {
        await dk.deleteFcmToken(store, session.user, dk.bodyText(body.token ?? body.id, 'token'));
        return [200, await fcmReply(session.user)];
      },
      { socialAllowed: 'pure-resident' },
    ),
    route(
      'DELETE',
      '/api/me/fcm/:id',
      'user',
      async ({ session, params }) => {
        await dk.deleteFcmToken(store, session.user, params.id);
        return [200, await fcmReply(session.user)];
      },
      { socialAllowed: 'pure-resident' },
    ),
    route(
      'POST',
      '/api/me/fcm/test',
      'user',
      async ({ session }) => {
        if (await overLimit(`push-test:${session.user}`, 5)) {
          return [429, { error: 'Too many test notifications sent. Try again in a few minutes.' }];
        }
        return [200, await modules.push.sendTestFcm(session.user)];
      },
      { socialAllowed: 'pure-resident' },
    ),

    // Device-bound Android Keystore ECDSA P-256 public keys for hardware-backed biometric step-up.
    route('GET', '/api/me/biometric-keys', 'user', async ({ session }) => [
      200,
      {
        keys: await dk.listBiometricKeys(store, session.user),
      },
    ]),
    route('POST', '/api/me/biometric-keys', 'user', async ({ session, body }) => {
      const refused = await reauthRefusal(session, 'add-passkey', body.password);
      if (refused) return refused;
      const key = await dk.registerBiometricKey(store, session.user, {
        keyId: body.keyId,
        publicKeySpki: body.publicKeySpki,
        label: body.label,
        sessionHash: session.tokenHash || null,
      });
      logger('session').info`${session.user} registered hardware biometric key (${key.label})`;
      await securityAlert(session.user, `A biometric key ("${key.label}") was added`);
      return [201, { key, keys: await dk.listBiometricKeys(store, session.user) }];
    }),
    route('DELETE', '/api/me/biometric-keys/:id', 'user', async ({ session, params }) => {
      if (!strongUntil(session)) return stepUpRefusal(session, '', { requireStrong: true });
      const removed = await dk.deleteBiometricKey(store, session.user, params.id);
      if (removed) {
        logger('session').info`${session.user} removed hardware biometric key ${params.id}`;
        await securityAlert(session.user, 'A biometric key was removed');
      }
      return [200, { keys: await dk.listBiometricKeys(store, session.user) }];
    }),

    // Connected AI / MCP clients (list and revoke delegated MCP sessions).
    route(
      'GET',
      '/api/me/ai-clients',
      'user',
      async ({ session }) => [200, await aiClientsReply(session.user)],
      { socialAllowed: 'pure-resident' },
    ),
    route(
      'DELETE',
      '/api/me/ai-clients/:id',
      'user',
      async ({ session, params }) => {
        const revoked = await dk.revokeMcpSession(store, session.user, params.id);
        if (revoked) logger('session').info`${session.user} revoked AI client session ${params.id}`;
        return [200, await aiClientsReply(session.user)];
      },
      { socialAllowed: 'pure-resident' },
    ),

    // Active sign-in sessions across web, native, and Wear OS devices (list and revoke by 16-hex prefix ID).
    route(
      'GET',
      '/api/me/sessions',
      'user',
      async ({ session }) => [200, await activeSessionsReply(session.user, session.tokenHash)],
      { socialAllowed: 'pure-resident' },
    ),
    route(
      'DELETE',
      '/api/me/sessions/:id',
      'user',
      async ({ session, params }) => {
        const revoked = await revokeUserSession(store, session.user, params.id);
        if (!revoked) return [404, { error: 'Session not found' }];
        logger('session').info`${session.user} revoked session ${params.id}`;
        return [200, { ok: true, ...(await activeSessionsReply(session.user, session.tokenHash)) }];
      },
      { socialAllowed: 'pure-resident' },
    ),
  ];
}
