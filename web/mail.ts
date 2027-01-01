/**
 * @module web/mail
 *
 * Account emails and gate alerts, sent through the outbox (src/email.ts).
 */
import * as dk from '../index.ts';
import type { ContextModule } from './context.ts';
import type { PushModule } from './push.ts';
import { logger, logMessages } from '../src/logging.ts';

/**
 * Create mail.
 *
 * @param deps - Injected module dependencies.
 * @returns Operation result.
 */
export function createMail(
  deps: ContextModule &
    Partial<Pick<PushModule, 'pushGateAlert' | 'pushUserNotice'>> & {
      verifiedDomainOf?: (phone: string) => string | null;
    },
) {
  const {
    APP,
    config,
    gateEmailOptions,
    mailer,
    prefsOf,
    pushGateAlert,
    pushUserNotice,
    siteNameOf,
    store,
    verifiedDomainOf,
  } = deps;
  const appUrlForGate = (phone: string): string => {
    const domain = verifiedDomainOf?.(phone);
    return domain ? `https://${domain}` : APP;
  };
  /**
   * Returns `true` when outbound email can be delivered for `phone` (either via the global platform mailer or via a
   * per-gate BYO SMTP configuration). Account-wide flows pass `null`/`undefined` and strictly require the global mailer.
   *
   * @param [phone] - Optional gate phone number.
   * @returns Promise resolving to whether outbound delivery is available.
   */
  async function canSendForGate(phone?: string | null): Promise<boolean> {
    if (mailer) return true;
    if (!phone) return false;
    return dk.hasGateSmtp(store, phone);
  }
  /**
   * One outbox batch at a time. A call while a batch runs (its rows already selected) asks for one more batch straight
   * after it, so the new email does not wait for the 30-second timer; a failed batch is not repeated for its own sake.
   * `sending` is cleared in the same step that sees no further request, so no call can fall between the two.
   */
  let sending: Promise<unknown> | null = null;
  let sendAgain = false;
  const logEmail = logMessages('email');
  function sendEmails(): void {
    if (sending) {
      sendAgain = true;
      return;
    }
    sending = (async () => {
      try {
        do {
          sendAgain = false;
          try {
            if (!mailer && !(await dk.hasAnyGateSmtp(store))) continue;
            await dk.sendQueued(store, mailer, config.email.from, logEmail, gateEmailOptions);
          } catch (err) {
            logger('email').error`Outbox failed: ${(err as Error).message}`;
          }
        } while (sendAgain);
      } finally {
        sending = null;
      }
    })();
  }
  /**
   * Queues a message to an address (nothing when email is off). A failure to queue is written to the server log.
   *
   * @param to - Recipient email address.
   * @param msg - Error or email message.
   * @param kind - Item or operation kind.
   * @param [opts] - Optional gate phone and alert category for outbox attribution.
   * @returns Promise resolving to `true` when queued.
   */
  async function mailTo(
    to: string,
    msg: { subject: string; text: string; html?: string },
    kind: string,
    opts?: { gatePhone?: string | null; category?: string | null },
  ): Promise<boolean> {
    try {
      return await mailOrFail(to, msg, kind, opts);
    } catch {
      return false;
    }
  }
  /**
   * The same, but a failure to queue is also thrown (502): for links the user is told were sent (invitations, email
   * confirmations).
   *
   * @param to - Recipient email address.
   * @param msg - Error or email message.
   * @param kind - Item or operation kind.
   * @param [opts] - Optional gate phone and alert category for outbox attribution.
   * @throws HTTP 502 error on invalid input or conflict.
   */
  async function mailOrFail(
    to: string,
    msg: { subject: string; text: string; html?: string },
    kind: string,
    opts?: { gatePhone?: string | null; category?: string | null },
  ): Promise<boolean> {
    const gatePhone = opts?.gatePhone ?? null;
    if (!to || !(await canSendForGate(gatePhone))) return false;
    try {
      await dk.queueEmail(store, { to, ...msg, kind, gatePhone, category: opts?.category ?? null });
      sendEmails();
      return true;
    } catch (err) {
      const why = (err as Error).message;
      logger('email').warn`Not queued (${kind}): ${why}`;
      throw dk.httpError(`The email couldn't be sent (${why}). Try again later.`, 502);
    }
  }
  /**
   * A security alert to the user's confirmed email (always sent; it can't be turned off).
   *
   * @param username - Local account username.
   * @param what - Transfer kind (`residents`, `transactions`, `send`, or `snapshots`).
   */
  async function securityAlert(username: string, what: string): Promise<void> {
    const user = await dk.getUser(store, username);
    if (user && user.email)
      await mailTo(user.email, dk.messages.security(APP, user.username, what), 'security');
  }
  /**
   * A gate-access email to the user (only to a confirmed email, and only if they haven't turned these off).
   *
   * @param username - Local account username.
   * @param msg - Error or email message.
   * @param [gatePhone] - Optional gate phone for gate-scoped outbox attribution.
   */
  async function accessEmail(
    username: string,
    msg: (user: dk.User) => { subject: string; text: string; html?: string },
    gatePhone?: string | null,
  ): Promise<void> {
    const user = await dk.getUser(store, username);
    if (user && user.email && user.notifyAccess)
      await mailTo(user.email, msg(user), 'access', { gatePhone });
  }
  const gateName = async (phone: string) => (await siteNameOf(phone)) || `the gate ${phone}`;
  const brandNameOf = async (phone: string): Promise<string | undefined> =>
    (await siteNameOf(phone)) || undefined;
  /**
   * A gate alert to the gate's admins (filtered by category email/push prefs) and matching per-gate extra email recipients.
   *
   * @param phone - Gate system phone number (digits or formatted).
   * @param what - Short summary / title of the alert.
   * @param detail - Detailed message text.
   * @param [category] - Alert category (defaults to `'gateFailures'`).
   */
  async function gateAlert(
    phone: string,
    what: string,
    detail: string,
    category: dk.AlertCategory = 'gateFailures',
  ): Promise<{ emailed: number; pushed: number }> {
    const name = await gateName(phone);
    let emailed = 0;
    if (await canSendForGate(phone)) {
      const [admins, prefs] = await Promise.all([
        dk.alertRecipients(store, phone, category),
        prefsOf(phone),
      ]);
      const alertSettings = dk.normalizeGateAlertSettings(prefs.alerts);
      const seen = new Set<string>();
      const recipients: { email: string; displayName: string }[] = [];
      for (const admin of admins) {
        const key = admin.email.trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        recipients.push({ email: admin.email, displayName: admin.username });
      }
      for (const extra of alertSettings.extraRecipients) {
        if (!extra.categories.includes(category)) continue;
        const key = extra.email.trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        recipients.push({ email: extra.email, displayName: extra.label || extra.email });
      }
      const brandName = await brandNameOf(phone);
      const gateAppUrl = appUrlForGate(phone);
      for (const recipient of recipients) {
        if (
          await mailTo(
            recipient.email,
            dk.messages.gateAlert(gateAppUrl, recipient.displayName, name, what, detail, {
              brandName,
            }),
            'alert',
            { gatePhone: phone, category },
          )
        ) {
          emailed++;
        }
      }
    }
    const pushed = pushGateAlert
      ? await pushGateAlert(phone, `${name}: ${what}`, detail, category)
      : 0;
    return { emailed, pushed };
  }
  /**
   * Sends a new invitation link to the invited user's email (from `by`, for gate `phone`).
   *
   * @param username - Local account username.
   * @param by - Username of the user performing the action.
   * @param phone - Gate system phone number (digits or formatted).
   */
  async function sendInvite(username: string, by: string, phone: string): Promise<void> {
    const user = await dk.getUser(store, username);
    if (!user || !user.pendingEmail) return;
    const token = await dk.createToken(
      store,
      'invite',
      user.username,
      dk.encodeInviteData({ email: user.pendingEmail, phone, kind: 'staff' }),
    );
    const [name, brandName] = await Promise.all([gateName(phone), brandNameOf(phone)]);
    await mailOrFail(
      user.pendingEmail,
      dk.messages.invite(appUrlForGate(phone), user.username, by, name, token, { brandName }),
      'invite',
      { gatePhone: phone },
    );
  }
  /**
   * Sends a tailored Resident Portal invitation link explaining email sign-in and iOS/Android PWA install steps.
   *
   * @param username - Newly created resident username.
   * @param phone - Gate system phone number.
   * @param directoryCode - Resident directory code.
   */
  async function sendResidentInvite(
    username: string,
    phone: string,
    directoryCode: string,
  ): Promise<void> {
    const user = await dk.getUser(store, username);
    if (!user || !user.pendingEmail) return;
    const token = await dk.createToken(
      store,
      'invite',
      user.username,
      dk.encodeInviteData({ email: user.pendingEmail, phone, kind: 'resident' }),
    );
    const [name, brandName] = await Promise.all([gateName(phone), brandNameOf(phone)]);
    await mailOrFail(
      user.pendingEmail,
      dk.messages.residentInvite(
        appUrlForGate(phone),
        user.pendingEmail,
        name,
        directoryCode,
        token,
        { brandName },
      ),
      'invite',
      { gatePhone: phone },
    );
  }
  /**
   * Sends a non-throwing post-signup welcome email with app download links and quick-start instructions.
   *
   * @param username - Newly activated local account username.
   * @param [opts] - Optional gate phone and whether the user is a Resident Portal account.
   */
  async function sendWelcome(
    username: string,
    opts?: { phone?: string; isResident?: boolean },
  ): Promise<void> {
    const requestedPhone = opts?.phone ? dk.phoneDigits(opts.phone) : '';
    if (!(await canSendForGate(requestedPhone || null))) return;
    try {
      const user = await dk.getUser(store, username);
      if (!user || !user.email) return;
      const gateRecord = requestedPhone ? await dk.getGate(store, requestedPhone) : null;
      const gate = gateRecord ? await gateName(gateRecord.phoneNumber) : 'DoorKing Gate Manager';
      const brandName = gateRecord ? await brandNameOf(gateRecord.phoneNumber) : undefined;
      const gateAppUrl = gateRecord ? appUrlForGate(gateRecord.phoneNumber) : APP;
      const publicApps: dk.AppLinks = {
        androidPlayUrl: config.apps.androidPlayUrl,
        androidDownloadUrl: config.android.apkPath ? '/download' : '',
        windowsStoreUrl: config.apps.windowsStoreUrl,
        windowsDownloadUrl: config.apps.windowsDownloadUrl,
      };
      await mailTo(
        user.email,
        dk.messages.welcome(gateAppUrl, user.username, gate, publicApps, {
          isResident: opts?.isResident,
          brandName,
        }),
        'welcome',
        { gatePhone: gateRecord?.phoneNumber ?? null },
      );
    } catch (err) {
      logger('email').warn`Welcome email skipped for ${username}: ${(err as Error).message}`;
    }
  }
  /**
   * Sends the confirmation link for the user's pending email.
   *
   * @param username - Local account username.
   */
  async function sendVerification(username: string): Promise<void> {
    const user = await dk.getUser(store, username);
    if (!user || !user.pendingEmail || !mailer) return;
    await mailOrFail(
      user.pendingEmail,
      dk.messages.verify(
        APP,
        user.username,
        await dk.createToken(store, 'verify', user.username, user.pendingEmail),
      ),
      'verify',
    );
  }
  /**
   * Notifies a resident with an enabled portal account when their gate entry code changes (Push never includes the
   * raw 4-digit code; directs them to open the app).
   *
   * @param phone - Gate system phone number.
   * @param directoryCode - Resident directory code.
   * @param options - Whether the code is already live on the gate or waiting for a Send.
   */
  async function notifyResidentCodeChanged(
    phone: string,
    directoryCode: string,
    {
      synced,
      nextScheduledSend,
      verifiedEntryCode,
    }: { synced: boolean; nextScheduledSend?: string | null; verifiedEntryCode?: string },
  ): Promise<void> {
    const matchesVerified = async (): Promise<boolean> => {
      if (!synced || verifiedEntryCode === undefined) return true;
      const currentCode = await dk
        .getResidentWorkingEntryCode(store, phone, directoryCode)
        .catch(() => null);
      return currentCode !== null && currentCode === verifiedEntryCode;
    };
    if (!(await matchesVerified())) return;
    const target = await dk.residentNotifyTarget(store, phone, directoryCode);
    if (!target) return;
    const name = await gateName(phone);
    const timing = synced
      ? 'Your new gate entry code is now active on the gate. Open the app to view it.'
      : nextScheduledSend
        ? `Your new gate entry code is queued and will be sent to the gate automatically around ${new Date(nextScheduledSend).toLocaleString('en-US')}. Open the app to view it.`
        : 'Your new gate entry code has been saved and will take effect after an administrator sends changes to the gate. Open the app to view it.';
    if (pushUserNotice && (await matchesVerified())) {
      await pushUserNotice(
        target.username,
        `${name}: Gate code updated`,
        timing,
        `code-${dk.phoneDigits(phone)}-${directoryCode}`,
      );
    }
    if (target.email && (await canSendForGate(phone)) && (await matchesVerified())) {
      const gateAppUrl = appUrlForGate(phone);
      await mailTo(
        target.email,
        {
          subject: `${name}: Your gate entry code was updated`,
          text: `Hi ${target.username},\n\n${timing}\n\nOpen DoorKing Gate Manager: ${gateAppUrl || '/'}\n`,
        },
        'access',
        { gatePhone: phone },
      );
    }
  }

  /**
   * Sends a recipient-accepted gate share or Resident Portal invitation notification to an existing account.
   */
  async function sendShareInviteEmail(
    targetUsername: string,
    byLabel: string,
    phone: string,
    role: dk.GateRole,
    portalCode: string | null = null,
  ): Promise<void> {
    const user = await dk.getUser(store, targetUsername);
    if (!user || !user.email || !(await canSendForGate(phone))) return;
    const name = await gateName(phone);
    const gateAppUrl = appUrlForGate(phone);
    const scope = portalCode
      ? `Resident Portal access (Directory Code ${portalCode})`
      : `${role} access`;
    await mailTo(
      user.email,
      {
        subject: `${name}: Invitation to accept ${scope}`,
        text: `Hi ${user.username},\n\n${byLabel} invited you to accept ${scope} for ${name}. Sign in and review your pending invitations at ${gateAppUrl || '/'}.\n\nThis invitation expires in 7 days.\n`,
      },
      'share_invite',
      { gatePhone: phone },
    );
  }

  /**
   * Notifies a resident when an administrator approves or rejects their change request.
   *
   * @param username - Resident username.
   * @param phone - Gate system phone number.
   * @param decision - `'approved'` or `'rejected'`.
   * @param summary - Short description of the request.
   * @param reviewNote - Optional admin note.
   */
  async function notifyResidentRequestReviewed(
    username: string,
    phone: string,
    decision: 'approved' | 'rejected',
    summary: string,
    reviewNote = '',
  ): Promise<void> {
    const name = await gateName(phone);
    const body = `Your request (${summary}) was ${decision}.${reviewNote ? ` Note: ${reviewNote}` : ''}`;
    if (pushUserNotice)
      await pushUserNotice(
        username,
        `${name}: Request ${decision}`,
        body,
        `req-${dk.phoneDigits(phone)}`,
      );
    const user = await dk.getUser(store, username);
    if (user?.email && (await canSendForGate(phone))) {
      const gateAppUrl = appUrlForGate(phone);
      await mailTo(
        user.email,
        {
          subject: `${name}: Request ${decision}`,
          text: `Hi ${user.username},\n\n${body}\n\n${gateAppUrl || '/'}\n`,
        },
        'access',
        { gatePhone: phone },
      );
    }
  }

  /**
   * Resolves when no email is being sent (waited for on shutdown, so an email the mail server took is marked sent).
   *
   * @returns Computed result.
   */
  const mailIdle = () => sending ?? Promise.resolve();
  return {
    appUrlForGate,
    canSendForGate,
    mailIdle,
    sendEmails,
    mailTo,
    mailOrFail,
    securityAlert,
    accessEmail,
    gateName,
    gateAlert,
    sendInvite,
    sendResidentInvite,
    sendWelcome,
    sendVerification,
    notifyResidentCodeChanged,
    sendShareInviteEmail,
    notifyResidentRequestReviewed,
  };
}

export type MailModule = ReturnType<typeof createMail>;
