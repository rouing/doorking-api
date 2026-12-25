/**
 * @module web/routes/portal
 *
 * Resident Self-Service Portal & "Buzz Me In" routes (`/api/portal/gates/:phone/*`) plus admin review endpoints for
 * login audit logs, suspicious activity reports, and resident self-service change requests.
 */
import * as dk from '../../index.ts';
import type {
  PortalMeReply,
  PortalStatusReply,
  ResidentRequest,
  ResidentRow,
  SnapshotMinute,
} from '../../src/types.ts';
import type { Modules } from '../modules.ts';
import { G, type Route, route, webOnly } from '../routing.ts';
import type { Gate, Reply } from '../context.ts';
import { logger } from '../../src/logging.ts';
import { bridgeGatePrecheck, scanBridgeFilesForTrigger } from './bridges.ts';

const P = '/api/portal/gates/:phone';
const BUZZ_COOLDOWN_MS = 30000;

/**
 * Portal and admin-portal routes.
 *
 * @param modules - Composed server modules.
 * @returns Registered route definitions for the resident portal and admin review queues.
 */
export function portalRoutes(modules: Modules): Route[] {
  const {
    capsOf,
    config,
    effectiveRelayLabels,
    gateEvents,
    isSocialResidentGateEligible,
    logged,
    permittedRelaysForUser,
    prefsOf,
    serial,
    siteNameOf,
    store,
  } = modules.context;
  const { openSseStream, overLimit, stepUpRefusal, strongUntil } = modules.auth;
  const {
    editOpts,
    editResidentInCache,
    gateData,
    logChange,
    sendInstructionsPdf,
    withHistory,
    workingFiles,
  } = modules.editing;
  const { gateAlert, notifyResidentCodeChanged, notifyResidentRequestReviewed } = modules.mail;
  const { sendMedia } = modules.snapshots;
  const {
    accountBusy,
    lockKeyOf,
    jobStatusFor,
    prepareGateSend,
    pulseRelay,
    sameConnection,
    startSend,
    withAccount,
  } = modules.jobs;
  const { emitWebhook } = modules.webhooks;

  // Per-resident Buzz Me In cooldown tracker (key: `${phone}:${username}` -> last buzz ms).
  const lastBuzzAt = new Map<string, number>();

  function pruneBuzzCooldowns(now = Date.now()): void {
    for (const [k, at] of lastBuzzAt) if (at + BUZZ_COOLDOWN_MS <= now) lastBuzzAt.delete(k);
  }

  function restoreBuzzCooldown(key: string, prevBuzz: number): void {
    if (prevBuzz) {
      lastBuzzAt.set(key, prevBuzz);
      return;
    }
    lastBuzzAt.delete(key);
  }

  /** Fast portal access check (no binary rebuild) for high-frequency endpoints like /status and /requests. */
  async function verifyPortalAccess(gate: Gate, username: string) {
    const prefs = await prefsOf(gate.phoneNumber);
    const portal = dk.normalizeResidentPortalPrefs(prefs.residentPortal, gate.systemFamily);
    const isAdmin = gate.role === 'admin';
    if (!portal.enabled && !isAdmin)
      throw dk.httpError('The Resident Portal is currently turned off for this gate.', 403);
    const owned = await dk.ownedPortalUnits(store, gate.phoneNumber, username);
    if (!owned.length && !isAdmin)
      throw dk.httpError('Your Resident Portal access for this gate is disabled.', 403);
    return { prefs, portal, isAdmin, owned };
  }

  /** Resolves one owned unit's credentials via indexed single-unit queries (no full working copy). */
  async function resolveOwnedUnit(gate: Gate, username: string, requestedCode?: string) {
    const { prefs, portal, isAdmin, owned } = await verifyPortalAccess(gate, username);
    const adminUnit = {
      directoryCode: 'ADMIN',
      name: username,
      entryCode: '',
      cards: [] as string[],
    };
    if (!owned.length) return { prefs, portal, isAdmin, unit: adminUnit };
    const wantKey = requestedCode ? dk.noteKey(requestedCode) : '';
    if (wantKey && !owned.includes(wantKey)) {
      throw dk.httpError('You do not have access to that directory code.', 403);
    }
    for (const codeKey of wantKey ? [wantKey] : owned) {
      const found = await dk.getResidentCredentials(store, gate.phoneNumber, codeKey);
      if (found) return { prefs, portal, isAdmin, unit: found };
    }
    if (isAdmin) return { prefs, portal, isAdmin, unit: adminUnit };
    throw dk.httpError('Your unit was not found in the gate directory.', 404);
  }

  /** Builds a resident-scoped status payload including per-user Buzz Me In cooldown seconds. */
  function portalStatusFor(gate: Gate, username: string): PortalStatusReply {
    const status = jobStatusFor(gate);
    const last = lastBuzzAt.get(`${gate.phoneNumber}:${username}`) || 0;
    const cooldownSeconds = Math.max(0, Math.ceil((last + BUZZ_COOLDOWN_MS - Date.now()) / 1000));
    return { ...status, cooldownSeconds, liveRelaysSupported: capsOf(gate).liveRelays };
  }

  function rerollRefusalMessage(row: Pick<ResidentRow, 'type' | 'deviceOnly' | 'devType'>): string {
    if (row.type === 'Device' || row.deviceOnly) {
      return 'Entry code rerolling is not supported for device-only slots.';
    }
    return `Entry code rerolling is not supported for slots holding a ${row.devType} device (only access codes can be rerolled).`;
  }

  function grantAccessDigitFromWorking(
    systemFamily: Gate['systemFamily'],
    working: { state: { settings?: Record<string, string> } } | null,
  ): string {
    const raw = working?.state.settings?.relay0ToneMomentary;
    if (raw && /^[0-9]$/.test(raw)) return raw;
    return dk.getFamilyAdapter(systemFamily).directory.grantAccessDigit();
  }

  /** Loads the gate's normalized portal prefs and resolves the resident's owned unit from SQL working state (no binary rebuild). */
  async function resolveResidentContext(gate: Gate, username: string, requestedCode?: string) {
    const { prefs, portal, isAdmin, owned } = await verifyPortalAccess(gate, username);
    const working = await dk.loadWorkingState(store, gate.phoneNumber);
    const grantAccessDigit = grantAccessDigitFromWorking(gate.systemFamily, working);
    const ownedSet = new Set(owned);
    const cardsByCode = new Map<string, string[]>();
    for (const c of working?.state.cards || []) {
      if (!c.directoryCode) continue;
      const k = dk.noteKey(c.directoryCode);
      if (ownedSet.has(k)) cardsByCode.set(k, [...(cardsByCode.get(k) || []), c.cardNumber]);
    }
    const residentByKey = new Map<
      string,
      NonNullable<typeof working>['state']['residents'][number]
    >();
    for (const r of working?.state.residents || []) {
      const k = dk.noteKey(r.directoryCode);
      if (ownedSet.has(k) && !residentByKey.has(k)) residentByKey.set(k, r);
    }
    const ownedRows: ResidentRow[] = [];
    for (const codeKey of owned) {
      const r = residentByKey.get(codeKey);
      if (!r) continue;
      ownedRows.push({
        directoryCode: r.directoryCode,
        type: r.type,
        name: r.name,
        hidden: r.hidden,
        areaCode: r.areaCode,
        areaCodeIndex: 0,
        phone: r.phone,
        entryCode: r.entryCode,
        securityLevel: r.securityLevel ?? 1,
        floor: r.floor ?? 0,
        elevatorRef: r.elevatorRef ?? 0,
        cards:
          cardsByCode.get(dk.noteKey(r.directoryCode)) ||
          (r.devType === 'card' && r.deviceNumber ? [r.deviceNumber] : []),
        note: '',
        entryOffset: 0,
        recordOffset: 0,
        ...(r.slotIndex !== undefined && { slotIndex: r.slotIndex }),
        ...(r.dirCodeByte !== undefined && { dirCodeByte: r.dirCodeByte }),
        ...(r.deviceOnly !== undefined && { deviceOnly: r.deviceOnly }),
        ...(r.devType !== undefined && { devType: r.devType }),
        ...(r.deviceNumber !== undefined && { deviceNumber: r.deviceNumber }),
        ...(r.timeZones !== undefined && { timeZones: r.timeZones }),
        ...(r.relayMode !== undefined && { relayMode: r.relayMode }),
      });
    }
    if (!ownedRows.length) {
      if (!isAdmin) throw dk.httpError('Your unit was not found in the gate directory.', 404);
      const adminUnit: ResidentRow = {
        directoryCode: 'ADMIN',
        type: 'Resident',
        name: username,
        hidden: true,
        areaCode: '',
        areaCodeIndex: 0,
        phone: '',
        entryCode: '',
        securityLevel: 1,
        floor: 0,
        elevatorRef: 0,
        cards: [],
        note: '',
        entryOffset: 0,
        recordOffset: 0,
      };
      return { prefs, portal, list: { grantAccessDigit }, ownedRows: [adminUnit], unit: adminUnit };
    }
    const wantKey = requestedCode ? dk.noteKey(requestedCode) : '';
    const unit = wantKey
      ? ownedRows.find((r) => dk.noteKey(r.directoryCode) === wantKey)
      : ownedRows[0];
    if (!unit) throw dk.httpError('You do not have access to that directory code.', 403);
    return { prefs, portal, list: { grantAccessDigit }, ownedRows, unit };
  }

  /** Auto-sends a portal working-copy edit when enabled and idle; otherwise emails gate admins with next scheduled send ETA. */
  async function maybeAutoSendOrAlert(
    gate: Gate,
    autoSend: boolean,
    alertTitle: string,
    alertBody: string,
    category: dk.AlertCategory = 'residentChanges',
  ): Promise<{ syncing: boolean; nextSend: string | null }> {
    const caps = capsOf(gate);
    const canAutoSend = caps.serverInitiated && caps.writesEnabled;
    const nextSend = canAutoSend
      ? await dk.nextScheduledSend(store, gate.phoneNumber, {
          enable1812Writes: config.dks.enable1812Writes,
        })
      : null;
    let syncing = false;
    let bridgeOffline = false;
    let bridgeUnsafe = false;
    if (canAutoSend && autoSend && gate.connType === 'serial_bridge') {
      const bridgeBlocked = await bridgeGatePrecheck(modules, gate.bridgeDevice, {
        allowStartupGrace: true,
      });
      if (bridgeBlocked) bridgeOffline = true;
    }
    if (canAutoSend && autoSend && !bridgeOffline && !accountBusy(gate)) {
      try {
        // The gate is claimed before the send is prepared and until its job is registered; a gate record read before a
        // Gate login save is not sent with, and the admins are emailed instead.
        await withAccount(
          gate,
          async () => {
            if (!(await sameConnection(gate, { boardProfile: true }))) {
              logger('gate')
                .warn`Gate ${gate.phoneNumber}: auto-send skipped: the gate's connection or board profile changed during the request`;
              return;
            }
            const prepared = await prepareGateSend(gate);
            if (gate.connType === 'serial_bridge' && scanBridgeFilesForTrigger(prepared.files)) {
              bridgeUnsafe = true;
              return;
            }
            void startSend(gate, prepared, { residentSelfService: true });
            syncing = true;
          },
          { send: true },
        );
      } catch (err) {
        logger('gate').warn`Gate ${gate.phoneNumber}: auto-send skipped: ${(err as Error).message}`;
      }
    }
    if (!syncing) {
      const suffix = !caps.serverInitiated
        ? ' Connect via Web Serial from a desktop browser to send changes to the gate.'
        : !caps.writesEnabled
          ? ' Flash writes are currently disabled for this 1812 gate until hardware verification is complete.'
          : bridgeUnsafe
            ? " The change could not be sent over the bridge: the directory contains a byte sequence that the gate's radio link cannot carry."
            : bridgeOffline
              ? " The gate's bridge device is offline. Send to gate once it is back online."
              : nextSend
                ? ` Next scheduled send: ${new Date(nextSend).toLocaleString('en-US')}.`
                : ' Please review and click Send to gate.';
      await gateAlert(gate.phoneNumber, alertTitle, `${alertBody}${suffix}`, category);
    }
    return { syncing, nextSend };
  }

  /** Attaches current working-copy resident display names to directory-code-keyed review items. */
  async function withResidentNames<T extends { directoryCode: string }>(
    phone: string,
    itemsPromise: Promise<T[]>,
  ) {
    const [items, working] = await Promise.all([itemsPromise, dk.loadWorkingState(store, phone)]);
    const names = new Map(
      (working?.state.residents || []).map((r) => [dk.noteKey(r.directoryCode), r.name]),
    );
    return items.map((item) => ({
      ...item,
      residentName: names.get(dk.noteKey(item.directoryCode)) || '',
    }));
  }

  /** Fast single-minute ownership check for portal snapshot downloads without loading the full working copy or 2,000 rows. */
  async function unitOwnsMinute(
    phone: string,
    unit: { directoryCode: string; entryCode: string; cards: string[] },
    minute: string,
  ): Promise<boolean> {
    const startMs = dk.minuteStart(minute);
    if (startMs === null) return false;
    if (
      await dk.hasPortalEventInWindow(store, phone, unit.directoryCode, startMs, startMs + 60_000)
    )
      return true;
    const records = await dk.readTransactionsForMinute(store, phone, minute);
    if (!records.length) return false;
    const unitKey = dk.noteKey(unit.directoryCode);
    const unitCards = new Set(unit.cards.map((c) => String(Number(c))));
    const unitEntry = unit.entryCode ? Number(unit.entryCode) : null;
    const txCodec = dk.getFamilyAdapter(await dk.getGateFamily(store, phone)).transactions;
    for (const rec of records) {
      const ev = txCodec.decodeEvent(rec);
      if (ev.lookup === 'directory' && ev.number && dk.noteKey(ev.number) === unitKey) return true;
      if (ev.lookup === 'card' && ev.number && unitCards.has(String(Number(ev.number))))
        return true;
      if (
        ev.lookup === 'entryCode' &&
        unitEntry !== null &&
        ev.number &&
        Number(ev.number) === unitEntry
      )
        return true;
    }
    return false;
  }

  /** Filters gate transactions + portal opens strictly to this resident's own unit. */
  async function ownActivityRows(gate: Gate, unit: ResidentRow, limit = 60) {
    const [data, reports] = await Promise.all([
      gateData(gate.phoneNumber, { limit: 2000 }),
      dk.listSuspiciousReports(store, gate.phoneNumber, {
        codes: [unit.directoryCode],
        limit: 200,
      }),
    ]);
    const unitKey = dk.noteKey(unit.directoryCode);
    const unitCards = new Set(unit.cards.map((c) => String(Number(c))));
    const reportedKeys = new Set(reports.map((r) => `${r.txSource}:${r.txKey}`));
    const matched = (data.transactions?.rows || [])
      .filter((row) => {
        if (row.directoryCode && dk.noteKey(row.directoryCode) === unitKey) return true;
        if (row.lookup === 'card' && row.number && unitCards.has(String(Number(row.number))))
          return true;
        if (
          row.lookup === 'entryCode' &&
          unit.entryCode &&
          row.number &&
          Number(row.number) === Number(unit.entryCode)
        )
          return true;
        return false;
      })
      .slice(0, limit)
      .map((row) => {
        const source = row.source || 'gate';
        const txKey =
          row.txKey ||
          (row.raw ? `${row.ts}:${row.raw}` : `${row.ts}:${row.eventType}:${row.number || ''}`);
        return { ...row, source, txKey, reported: reportedKeys.has(`${source}:${txKey}`) };
      });
    return matched;
  }

  return [
    // Resident's own unit overview, portal capabilities, reroll quota, and scheduled-send ETA.
    webOnly(
      route('GET', `${P}/me`, 'gate-resident', async ({ session, gate, req }) => {
        const code = String((req.query as Record<string, string | undefined>).code || '');
        const { prefs, portal, list, ownedRows, unit } = await resolveResidentContext(
          gate,
          session.user,
          code,
        );
        const devices = prefs.deviceAssociation || dk.DEFAULT_DEVICE_ASSOCIATION;
        const [labels, usedToday, pendingSend, nextSend, portalRec, siteName, userRec, logoMeta] =
          await Promise.all([
            effectiveRelayLabels(gate, { prefs }),
            dk.countRerollsToday(store, gate.phoneNumber, unit.directoryCode),
            dk.hasPendingReroll(store, gate.phoneNumber, unit.directoryCode),
            dk.nextScheduledSend(store, gate.phoneNumber, {
              enable1812Writes: config.dks.enable1812Writes,
            }),
            dk.getResidentPortal(store, gate.phoneNumber, unit.directoryCode),
            siteNameOf(gate.phoneNumber),
            dk.getUser(store, session.user),
            dk.getGateLogoMeta(store, gate.phoneNumber),
          ]);
        const isAdmin = gate.role === 'admin';
        const allowedRelays = await permittedRelaysForUser(gate, gate.role, session.user, {
          prefs,
          requireBuzzEnabled: false,
          owned: ownedRows.map((r) => dk.noteKey(r.directoryCode)),
        });
        const hiddenRelays = userRec?.hiddenRelays?.[gate.phoneNumber] || [];
        const hiddenSet = new Set(hiddenRelays);
        const allBuzzRelayLabels = allowedRelays.map((relay) => ({
          relay,
          name: labels[String(relay)] || `Relay ${relay}`,
        }));
        const visibleBuzzRelayLabels = allBuzzRelayLabels.filter(
          (item) => !hiddenSet.has(item.relay),
        );
        const logoUrl = logoMeta?.logoUrl ?? null;
        const logoDarkUrl = logoMeta?.logoDarkUrl ?? null;
        const bannerUrl = logoMeta?.bannerUrl ?? null;
        const bannerDarkUrl = logoMeta?.bannerDarkUrl ?? null;
        const logoMode = logoMeta?.logoMode ?? 'with_name';
        const capabilities = capsOf(gate);
        const reply: PortalMeReply = {
          gate: {
            phoneNumber: gate.phoneNumber,
            siteName: siteName || `Gate ${gate.phoneNumber}`,
            adminPhone: prefs.adminPhone || '',
            grantAccessDigit: list.grantAccessDigit || '9',
            logoUrl,
            logoDarkUrl,
            bannerUrl,
            bannerDarkUrl,
            logoMode,
            connType: gate.connType,
            systemFamily: gate.systemFamily,
            boardInfo: gate.boardInfo ?? null,
            capabilities,
          },
          logoUrl,
          logoDarkUrl,
          bannerUrl,
          bannerDarkUrl,
          logoMode,
          units: ownedRows.map((r) => ({ directoryCode: r.directoryCode, name: r.name })),
          unit: {
            directoryCode: unit.directoryCode,
            name: unit.name,
            phone: unit.areaCode ? `${unit.areaCode}${unit.phone}` : unit.phone,
            entryCode: unit.entryCode,
            hidden: unit.hidden,
            cards: unit.cards.map((c) => ({
              number: String(Number(c)),
              device: dk.deviceNameFor(devices, c) || 'Card',
            })),
            email: portalRec?.email || '',
          },
          portal: {
            ...portal,
            buzzEnabled: capabilities.liveRelays && (portal.buzzEnabled || isAdmin),
            buzzRelays: allowedRelays,
            buzzRelayLabels: visibleBuzzRelayLabels,
            allBuzzRelayLabels,
            hiddenRelays,
          },
          reroll: {
            usedToday,
            maxPerDay: portal.maxRerollsPerDay,
            remainingToday: Math.max(0, portal.maxRerollsPerDay - usedToday),
            pendingSend,
            nextScheduledSend: nextSend,
          },
        };
        return [200, reply];
      }),
    ),

    // Live gate availability + % progress (polled while gate is pushing/pulling so relays show unavailable).
    webOnly(
      route('GET', `${P}/status`, 'gate-resident', async ({ session, gate }) => {
        await verifyPortalAccess(gate, session.user);
        return [200, portalStatusFor(gate, session.user)];
      }),
    ),

    // Foreground real-time SSE stream of resident portal status (availability, % progress, cooldown).
    webOnly(
      route('GET', `${P}/events`, 'gate-resident', async ({ session, gate, req, reply }) => {
        await verifyPortalAccess(gate, session.user);
        let lastSerialized = '';
        const pushStatus = (
          writeEvent: (name: string, payload: unknown) => void,
          force = false,
        ) => {
          const status = portalStatusFor(gate, session.user);
          const serialized = JSON.stringify(status);
          if (!force && serialized === lastSerialized) return;
          lastSerialized = serialized;
          writeEvent('status', status);
        };
        return openSseStream({
          req,
          reply,
          gate,
          session,
          account: lockKeyOf(gate),
          onStart: (writeEvent) => pushStatus(writeEvent, true),
          onEvent: (ev, writeEvent) => {
            if (ev.type === 'job' || ev.type === 'status' || ev.type === 'relay')
              pushStatus(writeEvent);
          },
          verifyAccess: async () => {
            try {
              if (session.authClass === 'social_resident') {
                if (!(await isSocialResidentGateEligible(session.user, gate.phoneNumber)))
                  return false;
              }
              await verifyPortalAccess(gate, session.user);
              return true;
            } catch (err) {
              const status =
                err && typeof err === 'object' && 'status' in err ? Number(err.status) : 0;
              if (status === 401 || status === 403 || status === 404) return false;
              throw err;
            }
          },
        });
      }),
    ),

    // "Buzz Me In": momentary fail-safe pulse with Portal Open synthetic event + relay_timers safety net.
    webOnly(
      route(
        'POST',
        `${P}/buzz`,
        'gate-resident',
        async ({ session, gate, body }): Promise<Reply> => {
          const caps = capsOf(gate);
          if (!caps.liveRelays) return dk.liveRelaysReply(gate, caps);
          const { prefs, portal, isAdmin, unit } = await resolveOwnedUnit(
            gate,
            session.user,
            dk.bodyText(body.code, 'code') || undefined,
          );
          if (!portal.buzzEnabled && !isAdmin)
            return [403, { error: 'Remote gate opening is not enabled for this community.' }];
          if (portal.requirePasskeyForBuzz && !strongUntil(session))
            return stepUpRefusal(session, '', { requireStrong: true });
          const allowedRelays = await permittedRelaysForUser(gate, gate.role, session.user, {
            prefs,
            requireBuzzEnabled: false,
            owned: [dk.noteKey(unit.directoryCode)],
          });
          const relay = dk.optionalBodyInt(body.relay, 'relay', allowedRelays[0] ?? 0);
          if (!allowedRelays.includes(relay))
            return [403, { error: 'That entrance is not enabled for resident opening.' }];
          if (session.mcpGrant) {
            const grantedForGate = session.mcpGrant.relays[gate.phoneNumber] || [];
            if (!grantedForGate.includes(relay)) {
              return [
                403,
                {
                  error: `This AI client (${session.mcpGrant.clientName}) was not granted permission to open that relay.`,
                },
              ];
            }
          }
          const status = jobStatusFor(gate);
          if (!status.available) {
            if (status.busyReason === 'offline') {
              return [503, { error: dk.BRIDGE_OFFLINE_RESIDENT }];
            }
            return [
              409,
              {
                error: `The gate is currently ${status.busyReason || 'busy'}${status.percent !== null ? ` (${status.percent}%)` : ''}. Try again once it finishes.`,
                status,
              },
            ];
          }
          const now = Date.now();
          pruneBuzzCooldowns(now);
          const key = `${gate.phoneNumber}:${session.user}`;
          const prevBuzz = lastBuzzAt.get(key) || 0;
          const waitSec = Math.ceil((prevBuzz + BUZZ_COOLDOWN_MS - now) / 1000);
          if (waitSec > 0)
            return [
              429,
              { error: `Please wait ${waitSec} seconds before opening the gate again.` },
            ];
          lastBuzzAt.set(key, now);
          const labels = await effectiveRelayLabels(gate, { prefs });
          const relayName = labels[String(relay)] || `Relay ${relay}`;
          try {
            const res = await pulseRelay(gate, relay, portal.pulseSeconds);
            if (res.alreadyOpen) restoreBuzzCooldown(key, prevBuzz);
            const cooldownSeconds = res.alreadyOpen ? 0 : Math.ceil(BUZZ_COOLDOWN_MS / 1000);
            if (!res.alreadyOpen)
              gateEvents.emit(gate.phoneNumber, { type: 'status', status: jobStatusFor(gate) });
            const ev = await dk.recordPortalEvent(store, {
              phone: gate.phoneNumber,
              directoryCode: unit.directoryCode,
              username: session.user,
              relay,
              result: 'done',
            });
            await dk.addEvent(store, gate.phoneNumber, {
              user: session.user,
              action: 'relay',
              result: 'done',
              summary: res.alreadyOpen
                ? `Portal Open (${relayName}) by unit ${unit.directoryCode} (already open)`
                : `Portal Open (${relayName}) by unit ${unit.directoryCode}`,
            });
            emitWebhook(gate.phoneNumber, 'relay.changed', {
              actor: session.user,
              source: 'portal',
              directoryCode: unit.directoryCode,
              relay,
              alreadyOpen: res.alreadyOpen,
            });
            logger('gate')
              .info`Gate ${gate.phoneNumber}: Portal Open (${relayName}) by ${session.user} (unit ${unit.directoryCode})`;
            return [200, { ok: true, alreadyOpen: res.alreadyOpen, cooldownSeconds, event: ev }];
          } catch (err) {
            restoreBuzzCooldown(key, prevBuzz);
            const failure = dk.gateCallFailure(err);
            const msg = dk.isDirectConnType(gate.connType)
              ? dk.residentGateFailure(failure.status, failure.error, gate.connType)
              : failure.error;
            if (failure.status === 409) {
              return [409, { error: msg, status: jobStatusFor(gate) }];
            }
            const onAuditErr = logged('gate', `Gate ${gate.phoneNumber}: failed buzz audit write`);
            await dk
              .recordPortalEvent(store, {
                phone: gate.phoneNumber,
                directoryCode: unit.directoryCode,
                username: session.user,
                relay,
                result: 'failed',
                error: msg,
              })
              .catch(onAuditErr);
            await dk
              .addEvent(store, gate.phoneNumber, {
                user: session.user,
                action: 'relay',
                result: 'failed',
                error: msg,
                summary: `Portal Open (${relayName}) by unit ${unit.directoryCode}`,
              })
              .catch(onAuditErr);
            return [failure.status, { error: msg }];
          }
        },
      ),
    ),

    // "Reroll my gate code": serialized inside `withHistory` so concurrent double-taps cannot bypass the daily cap
    // or collide on generated codes; the auto-send claims the gate (`withAccount`) before it prepares and starts the send.
    webOnly(
      route(
        'POST',
        `${P}/reroll-code`,
        'gate-resident',
        async ({ session, gate, body }): Promise<Reply> => {
          const { portal, unit } = await resolveResidentContext(
            gate,
            session.user,
            dk.bodyText(body.code, 'code') || undefined,
          );
          if (portal.maxRerollsPerDay <= 0)
            return [403, { error: 'Entry code rerolling is turned off for this gate.' }];
          const adapter = dk.getFamilyAdapter(gate.systemFamily);
          if (adapter.directory.deviceSlotHolds(unit)) {
            return [409, { error: rerollRefusalMessage(unit) }];
          }
          const opts = await editOpts(gate);
          let nextCode = '';
          let remainingToday = 0;
          const editReply = await withHistory(
            session,
            gate,
            {
              summary: `Resident ${session.user} (unit ${unit.directoryCode}) rerolled entry code`,
            },
            async (ctx) => {
              const usedToday = await dk.countRerollsToday(
                ctx.tx,
                gate.phoneNumber,
                unit.directoryCode,
              );
              if (usedToday >= portal.maxRerollsPerDay) {
                return [
                  429,
                  {
                    error: `You have reached the limit of ${portal.maxRerollsPerDay} gate code change${portal.maxRerollsPerDay === 1 ? '' : 's'} per 24 hours. Contact management if you need another change.`,
                  },
                ];
              }
              const beforeFiles = ctx.beforeFiles ?? null;
              const latestRows =
                beforeFiles && ctx.beforeMode !== undefined
                  ? adapter.directory.parseDirectory(beforeFiles, ctx.beforeMode).rows
                  : [];
              const latestUnit =
                latestRows.find(
                  (r) => dk.noteKey(r.directoryCode) === dk.noteKey(unit.directoryCode),
                ) || unit;
              if (adapter.directory.deviceSlotHolds(latestUnit)) {
                return [409, { error: rerollRefusalMessage(latestUnit) }];
              }
              const taken = [
                ...latestRows.map((r) => r.entryCode).filter(Boolean),
                ...latestRows.map((r) => r.directoryCode).filter(Boolean),
              ];
              if (latestUnit.entryCode) taken.push(latestUnit.entryCode);
              if (latestUnit.directoryCode) taken.push(latestUnit.directoryCode);
              nextCode = adapter.directory.generateEntryCode(taken, beforeFiles ?? undefined);
              const out = await editResidentInCache(
                gate.phoneNumber,
                unit.directoryCode,
                { entryCode: nextCode },
                opts,
                ctx,
              );
              if (out[0] < 300) {
                await dk.recordCodeReroll(ctx.tx, {
                  phone: gate.phoneNumber,
                  directoryCode: unit.directoryCode,
                  username: session.user,
                  oldCode: latestUnit.entryCode,
                  newCode: nextCode,
                });
                remainingToday = Math.max(0, portal.maxRerollsPerDay - (usedToday + 1));
              }
              return out;
            },
          );
          if (editReply[0] >= 300) return editReply;
          const { syncing, nextSend } = await maybeAutoSendOrAlert(
            gate,
            portal.autoSendReroll,
            `Resident rerolled entry code (Unit ${unit.directoryCode})`,
            `${unit.name || session.user} (directory code ${unit.directoryCode}) generated a new entry code in the working copy.`,
          );
          await notifyResidentCodeChanged(gate.phoneNumber, unit.directoryCode, {
            synced: false,
            nextScheduledSend: syncing ? null : nextSend,
          });
          return [
            200,
            {
              entryCode: nextCode,
              syncedToGate: syncing ? 'sending' : false,
              nextScheduledSend: nextSend,
              remainingToday,
            },
          ];
        },
      ),
    ),

    // Toggle resident unit's own visibility in the gate entry-panel directory (hidden: true/false).
    webOnly(
      route(
        'POST',
        `${P}/visibility`,
        'gate-resident',
        async ({ session, gate, body }): Promise<Reply> => {
          if (!capsOf(gate).supportsHiddenDirectory) {
            return [409, { error: dk.profileUnsupportedMessage(gate, 'supportsHiddenDirectory') }];
          }
          if (typeof body.hidden !== 'boolean') return [400, { error: 'hidden must be a boolean' }];
          const hidden = body.hidden;
          const { portal, unit } = await resolveResidentContext(
            gate,
            session.user,
            dk.bodyText(body.code, 'code') || undefined,
          );
          const opts = await editOpts(gate);
          const actionWord = hidden ? 'hid' : 'showed';
          const editReply = await withHistory(
            session,
            gate,
            {
              summary: `Resident ${session.user} (unit ${unit.directoryCode}) ${actionWord} directory listing`,
            },
            (ctx) =>
              editResidentInCache(gate.phoneNumber, unit.directoryCode, { hidden }, opts, ctx),
          );
          if (editReply[0] >= 300) return editReply;
          const { syncing, nextSend } = await maybeAutoSendOrAlert(
            gate,
            portal.autoSendVisibility,
            `Resident updated directory visibility (Unit ${unit.directoryCode})`,
            `${unit.name || session.user} (directory code ${unit.directoryCode}) set their unit to ${hidden ? 'hidden from' : 'shown in'} the entry-panel directory in the working copy.`,
          );
          return [
            200,
            {
              ok: true,
              hidden: Boolean(body.hidden),
              syncedToGate: syncing ? 'sending' : false,
              nextScheduledSend: nextSend,
            },
          ];
        },
      ),
    ),

    // Resident's own transaction history (merged with Portal Open events + saved snapshot filenames when enabled).
    webOnly(
      route('GET', `${P}/activity`, 'gate-resident', async ({ session, gate, req }) => {
        if (session.mcpGrant && !session.mcpGrant.allowActivity) {
          return [
            403,
            {
              error: `This AI client (${session.mcpGrant.clientName}) was not granted permission to view gate activity.`,
            },
          ];
        }
        const code = String((req.query as Record<string, string | undefined>).code || '');
        const { portal, unit } = await resolveResidentContext(gate, session.user, code);
        const [rows, snapshots] = await Promise.all([
          ownActivityRows(gate, unit, 80),
          portal.showSnapshots
            ? dk.listSnapshots(store, gate.phoneNumber)
            : Promise.resolve<Record<string, SnapshotMinute>>({}),
        ]);
        const enriched = portal.showSnapshots
          ? rows.map((row) => {
              const snap = snapshots[row.minute];
              const files = snap && snap.status !== 'removed' ? snap.files : [];
              return files.length ? { ...row, snapshotFiles: files } : row;
            })
          : rows;
        return [200, { rows: enriched, showSnapshots: portal.showSnapshots }];
      }),
    ),

    // Own-unit snapshot image/video download: verify ownership BEFORE probing the filesystem so
    // unauthorized minutes always return 403 instead of leaking neighbor gate times via 403 vs 404.
    webOnly(
      route(
        'GET',
        `${P}/snapshots/:minute/:file`,
        'gate-resident',
        async ({ session, gate, params, req, reply }) => {
          const code = String((req.query as Record<string, string | undefined>).code || '');
          const { portal, unit } = await resolveOwnedUnit(gate, session.user, code);
          if (!portal.showSnapshots)
            return [403, { error: 'Snapshots are not enabled for residents on this gate.' }];
          if (!(await unitOwnsMinute(gate.phoneNumber, unit, params.minute))) {
            return [403, { error: 'That snapshot does not belong to your unit.' }];
          }
          const file = dk.snapshotFile(gate.dir, params.minute, params.file);
          if (!file) return [404, { error: 'Snapshot not found' }];
          return sendMedia(reply, file);
        },
      ),
    ),

    // "Report as suspicious" on one of the resident's own transactions -> alerts gate admins.
    webOnly(
      route('POST', `${P}/activity/report`, 'gate-resident', async ({ session, gate, body }) => {
        const { unit } = await resolveResidentContext(
          gate,
          session.user,
          dk.bodyText(body.code, 'code') || undefined,
        );
        const txSource = body.txSource === 'portal' ? 'portal' : 'gate';
        const txKey = dk.bodyText(body.txKey, 'txKey').trim();
        const rows = await ownActivityRows(gate, unit, 200);
        const match = rows.find((r) => (r.source || 'gate') === txSource && r.txKey === txKey);
        if (!match) return [404, { error: "Transaction not found in your unit's activity." }];
        const txSummary = `${match.eventType} (${match.access}) · ${match.date} ${match.time}${match.number ? ` · #${match.number}` : ''}`;
        const { report, created } = await dk.reportSuspiciousActivity(store, {
          phone: gate.phoneNumber,
          directoryCode: unit.directoryCode,
          username: session.user,
          txSource,
          txKey,
          txTs: new Date(match.ts).toISOString(),
          txSummary,
          note: dk.bodyText(body.note, 'note'),
        });
        if (created) {
          await gateAlert(
            gate.phoneNumber,
            `Suspicious activity reported (Unit ${unit.directoryCode})`,
            `${unit.name || session.user} flagged: ${txSummary}.${report.note ? `\nResident note: ${report.note}` : ''}`,
            'suspiciousReports',
          );
          emitWebhook(gate.phoneNumber, 'suspicious.reported', {
            directoryCode: unit.directoryCode,
            username: session.user,
            report,
          });
        }
        return [created ? 201 : 200, { report, created }];
      }),
    ),

    // Self-service change requests (phone, directory visibility, lost remote, other).
    webOnly(
      route('GET', `${P}/requests`, 'gate-resident', async ({ session, gate }) => {
        await verifyPortalAccess(gate, session.user);
        return [
          200,
          {
            requests: await dk.listResidentRequests(store, gate.phoneNumber, {
              username: session.user,
            }),
          },
        ];
      }),
    ),
    webOnly(
      route('POST', `${P}/requests`, 'gate-resident', async ({ session, gate, body }) => {
        if (await overLimit(`portal-req:${gate.phoneNumber}:${session.user}`, 10)) {
          return [
            429,
            { error: 'Too many change requests submitted. Try again in a few minutes.' },
          ];
        }
        const { portal, unit } = await resolveResidentContext(
          gate,
          session.user,
          dk.bodyText(body.code, 'code') || undefined,
        );
        if (!portal.allowRequests)
          return [403, { error: 'Change requests are not enabled on this gate.' }];
        const payload =
          body.kind === 'phone'
            ? dk
                .getFamilyAdapter(gate.systemFamily)
                .directory.validatePortalPhonePayload(unit, body.payload)
            : body.payload;
        const request = await dk.createResidentRequest(store, {
          phone: gate.phoneNumber,
          directoryCode: unit.directoryCode,
          username: session.user,
          kind: body.kind,
          payload,
          note: body.note,
        });
        await gateAlert(
          gate.phoneNumber,
          `Resident request from Unit ${unit.directoryCode}`,
          `${unit.name || session.user} submitted a "${request.kind}" request.${request.note ? `\nNote: ${request.note}` : ''}`,
          'residentRequests',
        );
        return [201, { request }];
      }),
    ),

    // Pre-filled ResidentInstructions.pdf locked to the resident's own unit.
    webOnly(
      route(
        'POST',
        `${P}/instructions.pdf`,
        'gate-resident',
        async ({ session, gate, body, reply }) => {
          const { prefs, list, unit } = await resolveResidentContext(
            gate,
            session.user,
            dk.bodyText(body.code, 'code') || undefined,
          );
          return sendInstructionsPdf(reply, {
            residentName: unit.name,
            directoryCode: unit.directoryCode,
            entryCode: unit.entryCode,
            adminPhone: prefs.adminPhone || '',
            grantAccessDigit: list.grantAccessDigit || '9',
          });
        },
      ),
    ),

    // --- Admin / Staff review endpoints ---

    // Admin login audit log for this gate's users (staff + residents + unmatched failures).
    webOnly(
      route('GET', `${G}/login-audit`, 'gate-admin', async ({ gate, req }) => {
        const query = req.query as Record<string, string | undefined>;
        const entries = await dk.listLoginAudit(store, gate.phoneNumber, {
          limit: dk.queryInt(query.limit, 'limit', { fallback: 100 }),
          outcome: query.outcome === 'failed' ? 'failed' : '',
        });
        return [200, { entries }];
      }),
    ),

    // Suspicious activity reports filed by residents.
    webOnly(
      route('GET', `${G}/suspicious-reports`, 'gate', async ({ gate }) => [
        200,
        {
          reports: await withResidentNames(
            gate.phoneNumber,
            dk.listSuspiciousReports(store, gate.phoneNumber),
          ),
        },
      ]),
    ),
    webOnly(
      route(
        'POST',
        `${G}/suspicious-reports/:id/resolve`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const report = await dk.resolveSuspiciousReport(
            store,
            gate.phoneNumber,
            dk.paramInt(params.id, 'id', { min: 1 }),
            session.user,
            dk.bodyText(body.reviewNote, 'reviewNote'),
          );
          return [200, { report }];
        },
      ),
    ),

    // Resident change requests queue + Approve (optionally auto-applying phone/hidden to working copy) / Reject.
    webOnly(
      route('GET', `${G}/resident-requests`, 'gate', async ({ gate }) => [
        200,
        {
          requests: await withResidentNames(
            gate.phoneNumber,
            dk.listResidentRequests(store, gate.phoneNumber),
          ),
        },
      ]),
    ),
    webOnly(
      route(
        'POST',
        `${G}/resident-requests/:id/review`,
        'gate-editor',
        async ({ session, gate, params, body }) => {
          const decision =
            body.decision === 'approved'
              ? 'approved'
              : body.decision === 'rejected'
                ? 'rejected'
                : '';
          if (!decision) return [400, { error: 'decision must be approved or rejected' }];
          const reviewNote = dk.bodyText(body.reviewNote, 'reviewNote').trim();
          const requestId = dk.paramInt(params.id, 'id', { min: 1 });
          const opts = await editOpts(gate);
          const result = await serial(gate.phoneNumber, () =>
            dk.transaction(store, async (tx): Promise<Reply | { request: ResidentRequest }> => {
              const pending = await dk.getPendingResidentRequest(tx, gate.phoneNumber, requestId);
              if (decision === 'approved' && body.apply !== false && pending.kind === 'phone') {
                const adapter = dk.getFamilyAdapter(gate.systemFamily);
                const phoneUpdate = adapter.directory.phoneFields(
                  dk.toText(pending.payload.phone),
                  { keepLeadingOne: true },
                );
                if (phoneUpdate) {
                  const before = await workingFiles(gate.phoneNumber, gate.systemFamily, tx);
                  const ctx = {
                    beforeFiles: before?.files ?? null,
                    beforeMode: before?.mode ?? null,
                    afterFiles: undefined as dk.BoardFiles | undefined,
                    afterMode: undefined as dk.AreaCodeMode | null | undefined,
                    tx,
                  };
                  const editReply = await editResidentInCache(
                    gate.phoneNumber,
                    pending.directoryCode,
                    phoneUpdate,
                    opts,
                    ctx,
                  );
                  if (editReply[0] >= 300) return editReply;
                  const after = ctx.afterFiles
                    ? { files: ctx.afterFiles, mode: ctx.afterMode ?? null }
                    : undefined;
                  await logChange(
                    session,
                    gate,
                    { summary: `Approved resident phone update for unit ${pending.directoryCode}` },
                    before,
                    null,
                    after,
                    tx,
                  );
                }
              }
              const request = await dk.reviewResidentRequest(
                tx,
                gate.phoneNumber,
                requestId,
                decision,
                session.user,
                reviewNote,
              );
              return { request };
            }),
          );
          if (Array.isArray(result)) return result as Reply;
          const { request } = result as { request: ResidentRequest };
          await notifyResidentRequestReviewed(
            request.username,
            gate.phoneNumber,
            decision,
            request.kind,
            reviewNote,
          );
          return [200, { request }];
        },
      ),
    ),
  ];
}
