import crypto from 'node:crypto';
import https from 'node:https';
import { WebSocket } from 'ws';
import {
  ADMIN_NO_SESSION_OPS,
  AT_BUDGET_BASE_MS,
  AT_BUDGET_MAX_MS,
  BLE_CHAN_SEC2_CMD,
  BLE_CHAN_SEC2_SESSION,
  BOARD_FOR_VARIANT,
  BRIDGE_WS_PATH,
  MAX_UINT32,
  OTA_IMAGE_HEADER_BYTES,
  OTA_MAX_IMAGE_BYTES,
  SEC2_IDLE_TIMEOUT_S,
  SEC2_MAX_FAILURES,
  buildConsoleAuthStart,
  buildConsoleGateAssign,
  buildCredit,
  buildHello,
  buildSessionAck,
  buildStatus,
  checkSimOtaAppDesc,
  computeClaimCodeHash,
  decodeBleSec2Frame,
  decodeStrictBase64,
  generateClaimCode,
  generateDeviceKeyPair,
  getAtCommandDurationMs,
  getCloseBackoffSeconds,
  getHttpBackoffSeconds,
  isValidAdminId,
  isValidAtCommand,
  isValidConsoleAuthId,
  isValidHostname,
  isValidIpv4,
  isValidOtaReleaseId,
  isValidPqSig,
  isValidPrintableAscii,
  isValidSha256Hex,
  isValidUint32,
  parseBridgeHost,
  parseWssUrl,
  sec2BackoffSeconds,
  sec2Decrypt,
  sec2Encrypt,
  signAuthPayload,
  srpServerStart,
  srpServerStep2,
  validateConsoleAuthChallenge,
  validateConsoleAuthResult,
  validateConsoleGateAssignResult,
  validateSessionMsg,
} from './protocol.mjs';

export class SimDevice {
  constructor(options = {}) {
    const dialTarget = options.url === undefined ? null : parseWssUrl(options.url);
    if (options.url !== undefined && !dialTarget) {
      throw new Error(`Invalid simulator URL: ${options.url}`);
    }
    this.serverHost =
      options.serverHost ??
      (dialTarget
        ? `${dialTarget.host}${dialTarget.hasPort ? ':443' : ''}`
        : 'bridge.example.test');
    this.connectHost = options.connectHost ?? null;
    this.connectPort = options.connectPort ?? null;
    this.ca = options.ca ?? undefined;
    this.rejectUnauthorized = options.rejectUnauthorized ?? true;

    this.firmware = options.firmware ?? '0.1.0-sim';
    this.boardVariant = options.boardVariant ?? 'p4-eth';
    this.chipRev = options.chipRev ?? '3.0';
    this.keySource = options.keySource ?? 'nvs_sw';
    this.link = options.link ?? (this._isWirelessVariant() ? 'wifi' : 'ethernet');
    this.serialReady = options.serialReady ?? true;
    this.linked = options.linked ?? false;
    this.localUserGen = options.localUserGen ?? 0;
    this.features = options.features ?? this._defaultFeatures(this.boardVariant, this.keySource);

    this.keys = options.keys ?? generateDeviceKeyPair();
    this.deviceId = this.keys.deviceId;
    this.claimCode = options.claimCode ?? (this.linked ? null : generateClaimCode());

    this.ws = null;
    this.activeSessionId = null;
    this.sessionWritten = 0;
    this.receivedBinary = [];
    this.welcomed = false;
    this.authSent = false;
    this.challengeCount = 0;
    this.lastCloseCode = null;
    this.lastHttpStatus = null;
    this.lastBackoffS = null;
    this.lastError = null;
    this.serverStates = [];
    this.serverState = null;
    this._waiters = new Map();

    // Remote administration state (RC-1..RC-13)
    this.idf = options.idf ?? 'v6.1.1';
    this.flashEncryptionEnabled = options.flashEncryptionEnabled ?? false;
    this.nvsEncrypted = options.nvsEncrypted ?? false;
    this.uptimeS = options.uptimeS ?? 42;
    this.resetReason = options.resetReason ?? 'poweron';
    this.crash = options.crash ?? null;
    this.configured = options.configured ?? true;
    this.lastChange = options.lastChange ?? 'none';
    this.clockFloorSet = options.clockFloorSet ?? true;
    this.lastServerTimeAt = options.lastServerTimeAt ?? 0;
    this.radioState = options.radioState ?? 'ok';
    this.radioProfileVerified = options.radioProfileVerified ?? true;
    this.lastRadioResult = options.lastRadioResult ?? 'ok';
    this.radioFailureMode = options.radioFailureMode ?? null;
    this.adminDelayMs = options.adminDelayMs ?? 0;
    this.adminInFlight = false;
    this.rctInProgress = false;
    this.restartPending = false;
    this.config = {
      hostname: options.hostname ?? `dks-bridge-${this.deviceId.slice(-4)}`,
      ethUseStatic: options.ethUseStatic ?? false,
      ethIp: options.ethIp ?? '192.0.2.10',
      ethNetmask: options.ethNetmask ?? '255.255.255.0',
      ethGateway: options.ethGateway ?? '192.0.2.1',
      ethDns: options.ethDns ?? '192.0.2.1',
      wifiSsid: options.wifiSsid ?? 'SimNet',
      wifiPassSet: options.wifiPassSet ?? false,
    };
    this.logBaseSeq = options.logBaseSeq ?? 0;
    this.logText = options.logText ?? 'boot: dks-bridge ready\nws: connected\n';

    // Security 2 & local auth state (Wave F10: RC-22, RC-23, PC-16..PC-20)
    this.localAuthGrant = null;
    this.localUser = options.localUser ?? null;
    this._nextSec2SessionId = 1;
    this.sec2Transports = {
      lan: { failures: 0, lockedUntilMs: 0, session: null },
      ble: { failures: 0, lockedUntilMs: 0, session: null },
    };

    // Console sign-in state (Wave F11: DC-24, CC-11, CC-12)
    this._nextConsoleAuthId = 1;
    this.consoleAuth = null;

    // Network OTA state (Wave F12: DC-25, RC-24..RC-26)
    this.otaRollbackPending = options.otaRollbackPending ?? false;
    this.ota = {
      state: 'idle',
      releaseId: null,
      version: null,
      percent: 0,
      bytesWritten: 0,
      totalBytes: 0,
      lastResult: null,
      aborted: false,
      req: null,
      espOtaBeginCalled: false,
    };
  }

  _isWirelessVariant(boardVariant = this.boardVariant) {
    return boardVariant === 'p4-wifi6' || boardVariant === 'p4-nano';
  }

  _defaultFeatures(boardVariant, keySource) {
    const f = [];
    if (this._isWirelessVariant(boardVariant)) {
      f.push('wifi', 'ble');
    }
    if (keySource === 'ecdsa_efuse') {
      f.push('hw_ecdsa');
    }
    f.push('local_setup_page', 'admin', 'local_auth', 'console_auth', 'ota', 'serverHost');
    return f;
  }

  getClaimCodeHash() {
    if (this.linked || !this.claimCode) return undefined;
    return computeClaimCodeHash(this.deviceId, this.claimCode);
  }

  setLinked(linked) {
    this.linked = Boolean(linked);
    if (this.linked) {
      this.claimCode = null;
    } else if (!this.claimCode) {
      this.claimCode = generateClaimCode();
    }
  }

  _resolveWaiter(event, val) {
    const list = this._waiters.get(event);
    if (list && list.length > 0) {
      const fn = list.shift();
      fn(val);
    }
  }

  waitFor(event, timeoutMs = 5000) {
    if (event === 'welcome' && this.welcomed) return Promise.resolve(true);
    if (event === 'close' && this.lastCloseCode !== null) {
      return Promise.resolve(this.lastCloseCode);
    }
    if (event === 'unexpected-response' && this.lastHttpStatus !== null) {
      return Promise.resolve(this.lastHttpStatus);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`SimDevice timed out waiting for ${event}`));
      }, timeoutMs);
      const list = this._waiters.get(event) ?? [];
      list.push((val) => {
        clearTimeout(timer);
        resolve(val);
      });
      this._waiters.set(event, list);
    });
  }

  connect() {
    const parsed = parseBridgeHost(this.serverHost);
    if (!parsed) {
      throw new Error(`Invalid DC-1 serverHost: ${this.serverHost}`);
    }

    this.welcomed = false;
    this.authSent = false;
    this.challengeCount = 0;
    this.lastCloseCode = null;
    this.lastHttpStatus = null;
    this.lastBackoffS = null;
    this.lastError = null;
    this.activeSessionId = null;
    this.sessionWritten = 0;
    this.receivedBinary = [];
    this.serverState = null;
    this.adminInFlight = false;
    this.rctInProgress = false;
    this.restartPending = false;
    this.localAuthGrant = null;
    this.consoleAuth = null;

    const dialHost = this.connectHost ?? parsed.host;
    const dialPort = this.connectPort ?? parsed.port;
    const dialUrl = `wss://${dialHost}:${dialPort}${BRIDGE_WS_PATH}`;

    return new Promise((resolve, reject) => {
      let settled = false;
      let pendingServerTime = null;
      const ws = new WebSocket(dialUrl, {
        ca: this.ca,
        rejectUnauthorized: this.rejectUnauthorized,
        servername: parsed.signedHost,
        followRedirects: false,
        headers: {
          Authorization: `DKS-Bridge ${this.deviceId}`,
          'User-Agent': `dks-bridge/${this.firmware}`,
        },
      });
      this.ws = ws;

      const sendJson = (obj) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(obj));
        }
      };

      ws.on('open', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.on('unexpected-response', (_req, res) => {
        this.lastHttpStatus = res.statusCode;
        this.lastBackoffS = getHttpBackoffSeconds(res.statusCode);
        res.resume();
        this._resolveWaiter('unexpected-response', res.statusCode);
        ws.terminate();
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.on('error', (err) => {
        this.lastError = err;
        this._resolveWaiter('error', err);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      ws.on('close', (code) => {
        this.lastCloseCode = code;
        if (this.lastHttpStatus === null) {
          this.lastBackoffS = getCloseBackoffSeconds(code);
        }
        this.activeSessionId = null;
        this.consoleAuth = null;
        this._resolveWaiter('close', code);
      });

      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          if (this.activeSessionId === null) return;
          const buf = Buffer.from(data);
          this.receivedBinary.push(buf);
          this.sessionWritten += buf.length;
          sendJson(buildCredit(this.activeSessionId, this.sessionWritten));
          this._resolveWaiter('binary', buf);
          return;
        }

        let msg;
        try {
          msg = JSON.parse(data.toString('utf8'));
        } catch {
          return;
        }

        if (msg.type === 'challenge') {
          if (this.challengeCount > 0) return;
          this.challengeCount += 1;
          if (
            typeof msg.serverTime === 'string' &&
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(msg.serverTime)
          ) {
            const ms = Date.parse(msg.serverTime);
            if (Number.isFinite(ms)) {
              pendingServerTime = Math.floor(ms / 1000);
            }
          }
          const signature = signAuthPayload({
            privateKey: this.keys.privateKey,
            host: parsed.signedHost,
            deviceId: this.deviceId,
            nonce: msg.nonce,
          });
          sendJson({
            type: 'auth',
            v: 1,
            deviceId: this.deviceId,
            publicKey: this.keys.publicKeySpkiBase64,
            signature,
          });
          this.authSent = true;
          return;
        }

        if (msg.type === 'welcome') {
          if (!this.authSent) return;
          this.welcomed = true;
          this.serverState = msg.state;
          this.serverStates.push(msg.state);
          if (pendingServerTime !== null) {
            this.lastServerTimeAt = pendingServerTime;
            pendingServerTime = null;
          }
          const hello = buildHello({
            firmware: this.firmware,
            boardVariant: this.boardVariant,
            chipRev: this.chipRev,
            keySource: this.keySource,
            link: this.link,
            serialReady: this.serialReady,
            linked: this.linked,
            localUserGen: this.localUserGen,
            claimCodeHash: this.getClaimCodeHash(),
            features: this.features,
          });
          sendJson(hello);
          this._resolveWaiter('welcome', msg);
          return;
        }

        if (!this.welcomed) return;

        if (msg.type === 'state') {
          this.serverState = msg.state;
          this.serverStates.push(msg.state);
          this._resolveWaiter('state', msg.state);
          return;
        }

        if (msg.type === 'admin') {
          this._handleAdmin(msg, sendJson);
          return;
        }

        if (msg.type === 'console_auth_challenge') {
          if (
            !this.consoleAuth ||
            this.consoleAuth.id !== msg.id ||
            this.consoleAuth.state !== 'awaiting_challenge' ||
            !validateConsoleAuthChallenge(msg)
          ) {
            return;
          }
          this.consoleAuth.code = msg.code;
          this.consoleAuth.url = msg.url;
          this.consoleAuth.expiresInS = msg.expiresInS;
          this.consoleAuth.state = 'awaiting_result';
          this._resolveWaiter('console_auth_challenge', msg);
          return;
        }

        if (msg.type === 'console_auth_result') {
          if (
            !this.consoleAuth ||
            this.consoleAuth.id !== msg.id ||
            this.consoleAuth.state !== 'awaiting_result' ||
            !validateConsoleAuthResult(msg)
          ) {
            return;
          }
          this.consoleAuth.result = msg;
          this.consoleAuth.user = msg.user ?? null;
          this.consoleAuth.gates = msg.gates ?? [];
          this.consoleAuth.state = msg.status === 'approved' ? 'approved' : 'done';
          this._resolveWaiter('console_auth_result', msg);
          return;
        }

        if (msg.type === 'console_gate_assign_result') {
          if (
            !this.consoleAuth ||
            this.consoleAuth.id !== msg.id ||
            this.consoleAuth.state !== 'assigning' ||
            !validateConsoleGateAssignResult(msg)
          ) {
            return;
          }
          this.consoleAuth.assignResult = msg;
          this.consoleAuth.state = 'done';
          this._resolveWaiter('console_gate_assign_result', msg);
          return;
        }

        if (msg.type === 'session') {
          if (!validateSessionMsg(msg)) return;
          if (msg.state === 'open') {
            this.activeSessionId = msg.id;
            this.sessionWritten = 0;
            sendJson(buildSessionAck(msg.id, 'open'));
            this._resolveWaiter('session_open', msg.id);
          } else if (msg.state === 'closed') {
            this.activeSessionId = null;
            sendJson(buildSessionAck(msg.id, 'closed'));
            this._resolveWaiter('session_closed', msg.id);
          }
        }
      });
    });
  }

  _handleAdmin(msg, sendJson) {
    if (!isValidAdminId(msg.id)) {
      return;
    }
    const id = msg.id;
    const reply = (payload) => {
      const out = { type: 'admin_result', id, ...payload };
      sendJson(out);
    };

    if (typeof msg.op !== 'string' || msg.op.length === 0) {
      reply({ ok: false, error: 'invalid_request' });
      return;
    }

    // RC-2: must be in unassigned or assigned state
    if (this.serverState !== 'unassigned' && this.serverState !== 'assigned') {
      reply({ ok: false, error: 'not_registered' });
      return;
    }

    // RC-3: one admin request in flight at a time
    if (this.adminInFlight) {
      reply({ ok: false, error: 'busy' });
      return;
    }

    const op = msg.op;
    const knownOps = new Set([
      'status_get',
      'config_get',
      'config_set',
      'radio_at',
      'radio_recover',
      'restart',
      'logs_get',
      'local_auth_grant',
      'local_user_set',
      'ota_start',
      'ota_status',
      'ota_abort',
    ]);
    if (!knownOps.has(op)) {
      reply({ ok: false, error: 'unknown_op' });
      return;
    }

    // RC-3: no-session ops refused with session_open when session active
    if (ADMIN_NO_SESSION_OPS.has(op) && this.activeSessionId !== null) {
      reply({ ok: false, error: 'session_open' });
      return;
    }

    // RC-3: RCT or pending restart blocks config_set / restart / radio ops
    if (
      (this.rctInProgress || this.restartPending) &&
      (op === 'config_set' || op === 'restart' || op === 'radio_at' || op === 'radio_recover')
    ) {
      reply({ ok: false, error: 'busy' });
      return;
    }

    this.adminInFlight = true;
    const finish = (payload) => {
      this.adminInFlight = false;
      reply(payload);
    };

    const run = () => {
      try {
        switch (op) {
          case 'status_get':
            finish(this._opStatusGet());
            break;
          case 'config_get':
            finish(this._opConfigGet());
            break;
          case 'config_set':
            finish(this._opConfigSet(msg));
            break;
          case 'radio_at':
            finish(this._opRadioAt(msg));
            break;
          case 'radio_recover':
            finish(this._opRadioRecover());
            break;
          case 'restart':
            this.restartPending = true;
            finish({ ok: true, restarting: true });
            break;
          case 'logs_get':
            finish(this._opLogsGet(msg));
            break;
          case 'local_auth_grant':
            finish(this._opLocalAuthGrant(msg));
            break;
          case 'local_user_set':
            finish(this._opLocalUserSet(msg));
            break;
          case 'ota_start':
            finish(this._opOtaStart(msg));
            break;
          case 'ota_status':
            finish(this._opOtaStatus());
            break;
          case 'ota_abort':
            finish(this._opOtaAbort(msg));
            break;
          default:
            finish({ ok: false, error: 'unknown_op' });
            break;
        }
      } catch {
        finish({ ok: false, error: 'internal_error' });
      }
    };

    if (this.adminDelayMs > 0) {
      setTimeout(run, this.adminDelayMs);
    } else {
      run();
    }
  }

  _opStatusGet() {
    const network = {
      link: this.link,
      ethLinkUp: true,
      ipv4Mode: this.config.ethUseStatic ? 'static' : 'dhcp',
      ipv4: this.config.ethIp,
      gateway: this.config.ethGateway,
      dns: this.config.ethDns,
    };
    if (this._isWirelessVariant()) {
      network.wifiSsid = this.config.wifiSsid;
      network.wifiRssi = -55;
    }
    return {
      ok: true,
      firmware: this.firmware,
      idf: this.idf,
      boardVariant: this.boardVariant,
      chipRev: this.chipRev,
      keySource: this.keySource,
      features: [...this.features],
      flashEncryptionEnabled: this.flashEncryptionEnabled,
      nvsEncrypted: this.nvsEncrypted,
      uptimeS: this.uptimeS,
      resetReason: this.resetReason,
      crash: this.crash,
      heap: {
        internalFree: 200000,
        internalMinFree: 180000,
        psramFree: 32000000,
      },
      stacks: {
        main: 4096,
        admin: 5120,
        ws_bridge: 4096,
      },
      network,
      server: {
        host: this.serverHost,
        state: this.serverState,
      },
      serial: {
        ready: this.serialReady,
        baud: 19200,
        usbVid: this.serialReady ? '1a86' : null,
        usbPid: this.serialReady ? '55d3' : null,
        rxBytes: 0,
        txBytes: 0,
        dropped: 0,
      },
      radio: {
        state: this.radioState,
        profileVerified: this.radioProfileVerified,
        lastResult: this.lastRadioResult,
      },
      config: {
        configured: this.configured,
        linked: this.linked,
        localUserGen: this.localUserGen,
        lastChange: this.lastChange,
      },
      clock: {
        floorSet: this.clockFloorSet,
        lastServerTimeAt: this.lastServerTimeAt,
      },
    };
  }

  _opConfigGet() {
    const res = {
      ok: true,
      hostname: this.config.hostname,
      ethUseStatic: this.config.ethUseStatic,
      ethIp: this.config.ethIp,
      ethNetmask: this.config.ethNetmask,
      ethGateway: this.config.ethGateway,
      ethDns: this.config.ethDns,
      serverHost: this.serverHost,
      configured: this.configured,
    };
    if (this._isWirelessVariant()) {
      res.wifiSsid = this.config.wifiSsid;
      res.wifiPassSet = this.config.wifiPassSet;
    }
    return res;
  }

  _opConfigSet(msg) {
    let changed = false;
    if (msg.hostname !== undefined) {
      if (!isValidHostname(msg.hostname)) {
        return { ok: false, error: 'invalid_field', field: 'hostname' };
      }
      if (msg.hostname !== this.config.hostname) {
        changed = true;
      }
    }
    if (msg.ethUseStatic !== undefined) {
      if (typeof msg.ethUseStatic !== 'boolean') {
        return { ok: false, error: 'invalid_field', field: 'ethUseStatic' };
      }
      if (msg.ethUseStatic !== this.config.ethUseStatic) {
        changed = true;
      }
    }
    for (const ipField of ['ethIp', 'ethNetmask', 'ethGateway', 'ethDns']) {
      if (msg[ipField] !== undefined) {
        if (!isValidIpv4(msg[ipField])) {
          return { ok: false, error: 'invalid_field', field: ipField };
        }
        if (msg[ipField] !== this.config[ipField]) {
          changed = true;
        }
      }
    }
    if (msg.serverHost !== undefined) {
      if (!parseBridgeHost(msg.serverHost)) {
        return { ok: false, error: 'invalid_field', field: 'serverHost' };
      }
      if (msg.serverHost !== this.serverHost) {
        changed = true;
      }
    }

    if (!changed) {
      return { ok: true, applied: true, restarting: false, trial: false };
    }

    if (msg.hostname !== undefined) this.config.hostname = msg.hostname;
    if (msg.ethUseStatic !== undefined) this.config.ethUseStatic = msg.ethUseStatic;
    if (msg.ethIp !== undefined) this.config.ethIp = msg.ethIp;
    if (msg.ethNetmask !== undefined) this.config.ethNetmask = msg.ethNetmask;
    if (msg.ethGateway !== undefined) this.config.ethGateway = msg.ethGateway;
    if (msg.ethDns !== undefined) this.config.ethDns = msg.ethDns;
    if (msg.serverHost !== undefined) this.serverHost = msg.serverHost;
    this.lastChange = 'committed';
    return { ok: true, restarting: true, trial: true, trialSeconds: 300 };
  }

  _opRadioAt(msg) {
    if (!this.radioProfileVerified) {
      return { ok: false, error: 'radio_profile_unverified', radio: this.radioState };
    }
    if (!Array.isArray(msg.commands) || msg.commands.length === 0 || msg.commands.length > 8) {
      return { ok: false, error: 'invalid_field', field: 'commands' };
    }
    let totalMs = AT_BUDGET_BASE_MS;
    for (let i = 0; i < msg.commands.length; i += 1) {
      if (!isValidAtCommand(msg.commands[i])) {
        return { ok: false, error: 'radio_command_rejected', index: i };
      }
      totalMs += getAtCommandDurationMs(msg.commands[i]);
      if (totalMs > AT_BUDGET_MAX_MS) {
        return { ok: false, error: 'radio_command_rejected', index: i };
      }
    }
    if (this.radioFailureMode === 'no_entry_reply') {
      this.radioState = 'unknown';
      this.lastRadioResult = 'radio_no_entry_reply';
      return { ok: false, error: 'radio_no_entry_reply', radio: this.radioState };
    }
    if (this.radioFailureMode === 'no_reply') {
      this.radioState = 'unknown';
      this.lastRadioResult = 'radio_no_reply';
      return {
        ok: false,
        error: 'radio_no_reply',
        radio: this.radioState,
        exitConfirmed: false,
        results: [],
      };
    }
    const results = msg.commands.map((command) => ({
      command: command.trim().toUpperCase(),
      reply: 'OK',
      ok: true,
    }));
    this.radioState = 'ok';
    this.lastRadioResult = 'ok';
    return {
      ok: true,
      entered: true,
      results,
      exitConfirmed: true,
      radio: this.radioState,
    };
  }

  _opRadioRecover() {
    if (!this.radioProfileVerified) {
      return { ok: false, error: 'radio_profile_unverified', radio: this.radioState };
    }
    if (this.radioFailureMode === 'no_entry_reply') {
      this.radioState = 'unknown';
      this.lastRadioResult = 'radio_no_entry_reply';
      return { ok: false, error: 'radio_no_entry_reply', radio: this.radioState };
    }
    this.radioState = 'ok';
    this.lastRadioResult = 'ok';
    return {
      ok: true,
      entered: true,
      exitConfirmed: true,
      radio: this.radioState,
    };
  }

  _opLogsGet(msg) {
    const since = msg.since === undefined ? 0 : msg.since;
    const max = msg.max === undefined ? 2048 : msg.max;
    if (!isValidUint32(since)) {
      return { ok: false, error: 'invalid_field', field: 'since' };
    }
    if (!Number.isInteger(max) || max < 1 || max > 2048) {
      return { ok: false, error: 'invalid_field', field: 'max' };
    }

    const buf = Buffer.from(this.logText, 'utf8');
    const totalEnd = this.logBaseSeq + buf.length;
    const lost = since < this.logBaseSeq;
    const startSeq = lost ? this.logBaseSeq : Math.min(since, totalEnd);
    const offset = startSeq - this.logBaseSeq;
    const slice = buf.subarray(offset, Math.min(buf.length, offset + max));
    const text = slice.toString('utf8').replace(/\uFFFD/g, '?');
    const next = startSeq + slice.length;
    return {
      ok: true,
      since,
      next,
      lost,
      text,
    };
  }

  _opLocalAuthGrant(msg) {
    if (!isValidPrintableAscii(msg.grantId, 1, 64)) {
      return { ok: false, error: 'invalid_sec2_params' };
    }
    const salt = decodeStrictBase64(msg.saltB64);
    const verifier = decodeStrictBase64(msg.verifierB64);
    if (!salt || salt.length < 16 || salt.length > 32) {
      return { ok: false, error: 'invalid_sec2_params' };
    }
    if (!verifier || verifier.length !== 384) {
      return { ok: false, error: 'invalid_sec2_params' };
    }
    const ttlS = msg.ttlS === undefined ? 300 : msg.ttlS;
    if (!Number.isInteger(ttlS) || ttlS < 30 || ttlS > 600) {
      return { ok: false, error: 'invalid_sec2_params' };
    }
    this.localAuthGrant = {
      grantId: msg.grantId,
      username: msg.username ?? 'dks-grant',
      salt,
      verifier,
      ttlS,
      expiresAtMs: Date.now() + ttlS * 1000,
    };
    return {
      ok: true,
      grantId: msg.grantId,
      expiresInS: ttlS,
    };
  }

  _opLocalUserSet(msg) {
    if (!isValidPrintableAscii(msg.username, 1, 32)) {
      return { ok: false, error: 'invalid_sec2_params' };
    }
    const salt = decodeStrictBase64(msg.saltB64);
    const verifier = decodeStrictBase64(msg.verifierB64);
    if (!salt || salt.length < 16 || salt.length > 32) {
      return { ok: false, error: 'invalid_sec2_params' };
    }
    if (!verifier || verifier.length !== 384) {
      return { ok: false, error: 'invalid_sec2_params' };
    }
    if (!Number.isInteger(msg.generation) || msg.generation < 1 || msg.generation > MAX_UINT32) {
      return { ok: false, error: 'invalid_sec2_params' };
    }
    this.localUser = {
      username: msg.username,
      salt,
      verifier,
      generation: msg.generation,
    };
    this.localUserGen = msg.generation;
    this.setLinked(true);
    return {
      ok: true,
      generation: msg.generation,
      linked: true,
    };
  }

  _opOtaStart(msg) {
    if (this.ota.state === 'downloading' || this.ota.state === 'verifying') {
      return { ok: false, error: 'ota_in_progress' };
    }
    if (this.otaRollbackPending) {
      return { ok: false, error: 'ota_rollback_pending' };
    }
    if (
      typeof msg.boardVariant !== 'string' ||
      msg.boardVariant.length === 0 ||
      !Object.hasOwn(BOARD_FOR_VARIANT, msg.boardVariant)
    ) {
      return { ok: false, error: 'invalid_field', field: 'boardVariant' };
    }
    if (msg.boardVariant !== this.boardVariant) {
      return { ok: false, error: 'ota_variant_mismatch' };
    }
    if (!isValidOtaReleaseId(msg.releaseId)) {
      return { ok: false, error: 'ota_invalid_release' };
    }
    if (!isValidPrintableAscii(msg.version, 1, 64)) {
      return { ok: false, error: 'invalid_field', field: 'version' };
    }
    if (!isValidSha256Hex(msg.sha256)) {
      return { ok: false, error: 'invalid_field', field: 'sha256' };
    }
    if (
      !Number.isInteger(msg.size) ||
      msg.size < OTA_IMAGE_HEADER_BYTES ||
      msg.size > OTA_MAX_IMAGE_BYTES
    ) {
      return { ok: false, error: 'invalid_field', field: 'size' };
    }
    if (!isValidPrintableAscii(msg.otaToken, 1, 256)) {
      return { ok: false, error: 'invalid_field', field: 'otaToken' };
    }
    if (!isValidPqSig(msg.pqSig)) {
      return { ok: false, error: 'invalid_field', field: 'pqSig' };
    }

    this.ota = {
      state: 'downloading',
      releaseId: msg.releaseId,
      version: msg.version,
      percent: 0,
      bytesWritten: 0,
      totalBytes: msg.size,
      lastResult: null,
      aborted: false,
      req: null,
      espOtaBeginCalled: false,
    };

    queueMicrotask(() => this._runOtaDownload(msg));
    return {
      ok: true,
      accepted: true,
      releaseId: msg.releaseId,
    };
  }

  _opOtaStatus() {
    const res = {
      ok: true,
      state: this.ota.state,
      percent: this.ota.percent,
      bytesWritten: this.ota.bytesWritten,
      totalBytes: this.ota.totalBytes,
    };
    if (this.ota.releaseId) res.releaseId = this.ota.releaseId;
    if (this.ota.version) res.version = this.ota.version;
    if (this.ota.lastResult) res.lastResult = this.ota.lastResult;
    return res;
  }

  _opOtaAbort(msg) {
    if (this.ota.state !== 'downloading' && this.ota.state !== 'verifying') {
      return { ok: false, error: 'ota_not_active' };
    }
    if (msg.releaseId !== undefined && msg.releaseId !== this.ota.releaseId) {
      return { ok: false, error: 'ota_not_active' };
    }
    this.ota.aborted = true;
    if (this.ota.req) {
      this.ota.req.destroy();
    }
    return { ok: true, aborted: true };
  }

  _sendWsJson(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  _finishOta(releaseId, ok, extra = {}) {
    this.ota.state = 'idle';
    this.ota.req = null;
    this.ota.lastResult = ok ? 'ok' : (extra.error ?? 'ota_download_failed');
    const msg = {
      type: 'ota_result',
      releaseId,
      ok,
      ...extra,
    };
    this._sendWsJson(msg);
    this._resolveWaiter('ota_result', msg);
  }

  _runOtaDownload(msg) {
    const parsed = parseBridgeHost(this.serverHost);
    if (!parsed) {
      this._finishOta(msg.releaseId, false, { error: 'ota_download_failed' });
      return;
    }

    const dialHost = this.connectHost ?? parsed.host;
    const dialPort = this.connectPort ?? parsed.port;
    const req = https.request(
      {
        host: dialHost,
        port: dialPort,
        path: `${BRIDGE_WS_PATH}/ota/${msg.releaseId}`,
        method: 'GET',
        ca: this.ca,
        rejectUnauthorized: this.rejectUnauthorized,
        servername: parsed.signedHost,
        headers: {
          Host: parsed.host,
          Authorization: `Bearer ${msg.otaToken}`,
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode <= 399) {
          res.resume();
          req.destroy();
          this._finishOta(msg.releaseId, false, { error: 'ota_redirect_refused' });
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          this._finishOta(msg.releaseId, false, { error: 'ota_download_failed' });
          return;
        }

        const hash = crypto.createHash('sha256');
        let headerBuf = Buffer.alloc(0);
        let headerChecked = false;
        let bytesWritten = 0;
        let lastSentPercent = -1;
        let lastProgressAt = Date.now();
        let settled = false;

        const fail = (errorCode) => {
          if (settled) return;
          settled = true;
          res.destroy();
          req.destroy();
          this._finishOta(msg.releaseId, false, { error: errorCode });
        };

        res.on('data', (chunk) => {
          if (settled) return;
          if (this.ota.aborted) {
            fail('ota_aborted');
            return;
          }

          if (!headerChecked) {
            headerBuf = Buffer.concat([headerBuf, chunk]);
            if (headerBuf.length >= OTA_IMAGE_HEADER_BYTES) {
              const check = checkSimOtaAppDesc(headerBuf, this.boardVariant);
              if (!check.ok) {
                fail(check.error);
                return;
              }
              headerChecked = true;
              this.ota.espOtaBeginCalled = true;
            }
          }

          hash.update(chunk);
          bytesWritten += chunk.length;
          if (bytesWritten > msg.size) {
            fail('ota_download_failed');
            return;
          }

          const percent = Math.min(100, Math.floor((bytesWritten * 100) / msg.size));
          this.ota.bytesWritten = bytesWritten;
          this.ota.percent = percent;

          const now = Date.now();
          if (
            lastSentPercent < 0 ||
            percent - lastSentPercent >= 10 ||
            now - lastProgressAt >= 2000
          ) {
            lastSentPercent = percent;
            lastProgressAt = now;
            this._sendWsJson({
              type: 'ota_progress',
              releaseId: msg.releaseId,
              bytesWritten,
              totalBytes: msg.size,
              percent,
            });
          }
        });

        res.on('end', () => {
          if (settled) return;
          if (this.ota.aborted) {
            fail('ota_aborted');
            return;
          }
          if (!headerChecked) {
            const check = checkSimOtaAppDesc(headerBuf, this.boardVariant);
            fail(check.error === 'need_more' ? 'ota_download_failed' : check.error);
            return;
          }
          if (bytesWritten !== msg.size) {
            fail('ota_download_failed');
            return;
          }
          if (hash.digest('hex') !== msg.sha256) {
            fail('ota_sha256_mismatch');
            return;
          }
          settled = true;
          if (lastSentPercent < 100) {
            this._sendWsJson({
              type: 'ota_progress',
              releaseId: msg.releaseId,
              bytesWritten,
              totalBytes: msg.size,
              percent: 100,
            });
          }
          this._finishOta(msg.releaseId, true, { version: msg.version });
        });

        res.on('error', () => {
          if (settled) return;
          fail(this.ota.aborted ? 'ota_aborted' : 'ota_download_failed');
        });
      },
    );

    this.ota.req = req;
    req.on('error', () => {
      if (this.ota.state === 'downloading') {
        this._finishOta(msg.releaseId, false, {
          error: this.ota.aborted ? 'ota_aborted' : 'ota_download_failed',
        });
      }
    });
    req.end();
  }

  sendStatus() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.welcomed) {
      throw new Error('Cannot send status before welcome');
    }
    const msg = buildStatus({
      serialReady: this.serialReady,
      link: this.link,
      wifiRssi: this._isWirelessVariant() && this.link === 'wifi' ? -55 : undefined,
      uptimeS: this.uptimeS,
      radio: this.radioState,
      linked: this.linked,
      localUserGen: this.localUserGen,
    });
    this.ws.send(JSON.stringify(msg));
    return msg;
  }

  getInfoPayload(carrier = 'lan') {
    const info = {
      ok: true,
      deviceId: this.deviceId,
      firmware: this.firmware,
      boardVariant: this.boardVariant,
      chipRev: this.chipRev,
      keySource: this.keySource,
      configured: this.configured,
      linked: this.linked,
      sec2Required: this.linked,
      identifying: false,
      bleReason: this._isWirelessVariant() ? (this.linked ? null : 'unlinked') : null,
      features: [...this.features],
      network: {
        link: this.link,
        ipv4Mode: this.config.ethUseStatic ? 'static' : 'dhcp',
        hostname: this.config.hostname,
      },
      server: {
        host: this.serverHost,
        stage: this.welcomed ? 'connected' : 'no_network',
        state: this.serverState ?? 'unknown',
      },
      serialReady: this.serialReady,
    };
    if (!this.linked && carrier !== 'ble' && this.claimCode) {
      info.claimCode = this.claimCode;
    }
    return info;
  }

  _activeSec2Credential(nowMs = Date.now()) {
    if (this.localAuthGrant && nowMs < this.localAuthGrant.expiresAtMs) {
      return { kind: 'grant', ...this.localAuthGrant };
    }
    if (this.localAuthGrant && nowMs >= this.localAuthGrant.expiresAtMs) {
      this.localAuthGrant = null;
    }
    if (this.localUser) {
      return { kind: 'user', ...this.localUser };
    }
    return null;
  }

  _handleProvJson(carrier, body) {
    if (!body || typeof body !== 'object') {
      return { status: 400, body: { ok: false, error: 'invalid_json' } };
    }
    if (body.op === 'info') {
      return { status: 200, body: this.getInfoPayload(carrier) };
    }
    if (body.op === 'identify') {
      return { status: 200, body: { ok: true, op: 'identify', seconds: body.seconds ?? 5 } };
    }
    if (body.op === 'configure') {
      for (const field of Object.keys(body)) {
        if (
          [
            'op',
            'serverHost',
            'hostname',
            'ethUseStatic',
            'ethIp',
            'ethNetmask',
            'ethGateway',
            'ethDns',
          ].includes(field)
        ) {
          continue;
        }
        if (
          ['wifiSsid', 'wifiPass', 'wifiClear'].includes(field) &&
          this._isWirelessVariant() &&
          carrier !== 'lan_plain'
        ) {
          continue;
        }
        return {
          status: 400,
          body: { ok: false, error: 'field_not_allowed', field },
        };
      }
      if (
        body.serverHost !== undefined &&
        body.serverHost !== '' &&
        !parseBridgeHost(body.serverHost)
      ) {
        return { status: 400, body: { ok: false, error: 'invalid_server_host' } };
      }
      if (body.hostname !== undefined && !isValidHostname(body.hostname)) {
        return { status: 400, body: { ok: false, error: 'invalid_hostname' } };
      }
      if (body.serverHost !== undefined) this.serverHost = body.serverHost;
      if (body.hostname !== undefined) this.config.hostname = body.hostname;
      if (body.wifiSsid !== undefined) this.config.wifiSsid = body.wifiSsid;
      if (body.wifiPass !== undefined) this.config.wifiPassSet = body.wifiPass.length > 0;
      if (body.wifiClear === true) {
        this.config.wifiSsid = '';
        this.config.wifiPassSet = false;
      }
      this.configured = true;
      return {
        status: 200,
        body: { ok: true, op: 'configure', configured: true, restart: true },
      };
    }
    return { status: 400, body: { ok: false, error: 'unknown_op' } };
  }

  handleLanProvCmd(body) {
    if (this.linked) {
      return { status: 401, body: { ok: false, error: 'auth_required' } };
    }
    return this._handleProvJson('lan_plain', body);
  }

  _checkSec2Lockout(transportName, nowMs) {
    const t = this.sec2Transports[transportName];
    if (t.lockedUntilMs > nowMs) {
      return true;
    }
    if (t.failures >= SEC2_MAX_FAILURES && t.lockedUntilMs > 0 && nowMs >= t.lockedUntilMs) {
      t.failures = 0;
      t.lockedUntilMs = 0;
    }
    return false;
  }

  _recordSec2Failure(transportName, nowMs) {
    const t = this.sec2Transports[transportName];
    t.failures += 1;
    const waitS = sec2BackoffSeconds(t.failures);
    t.lockedUntilMs = nowMs + waitS * 1000;
  }

  _resetSec2Failures(transportName) {
    const t = this.sec2Transports[transportName];
    t.failures = 0;
    t.lockedUntilMs = 0;
  }

  _handleSec2SessionMsg(transportName, sessionId, msg, nowMs) {
    const t = this.sec2Transports[transportName];
    if (!msg || typeof msg !== 'object') {
      return { ok: false, status: 400, error: 'sec2_invalid_payload', clearCookie: false };
    }
    if (msg.step === 'cmd0') {
      if (
        transportName === 'lan' &&
        t.session &&
        t.session.authenticated &&
        nowMs - t.session.lastActivityMs < SEC2_IDLE_TIMEOUT_S * 1000 &&
        sessionId !== t.session.id
      ) {
        return { ok: false, status: 409, error: 'busy', clearCookie: false };
      }
      const cred = this._activeSec2Credential(nowMs);
      if (!cred) {
        return { ok: false, status: 401, error: 'sec2_auth_failed', clearCookie: true };
      }
      const srp = srpServerStart({
        username: cred.username,
        salt: cred.salt,
        verifier: cred.verifier,
      });
      const noncePrefix = crypto.randomBytes(8);
      const newId = transportName === 'ble' ? sessionId : (this._nextSec2SessionId += 1);
      t.session = {
        id: newId,
        credKind: cred.kind,
        grantId: cred.grantId ?? null,
        srp,
        noncePrefix,
        clientCounter: 1,
        serverCounter: 1,
        sessionKey: null,
        authenticated: false,
        lastActivityMs: nowMs,
      };
      return {
        ok: true,
        status: 200,
        sessionId: newId,
        resp: {
          step: 'resp0',
          salt: cred.salt,
          B: srp.BBuf,
          noncePrefix,
        },
      };
    }

    if (msg.step === 'cmd1') {
      if (!t.session || t.session.id !== sessionId || t.session.authenticated) {
        return { ok: false, status: 401, error: 'sec2_session_expired', clearCookie: true };
      }
      if (nowMs - t.session.lastActivityMs >= SEC2_IDLE_TIMEOUT_S * 1000) {
        t.session = null;
        return { ok: false, status: 401, error: 'sec2_session_expired', clearCookie: true };
      }
      if (!Buffer.isBuffer(msg.A) || !Buffer.isBuffer(msg.M1)) {
        t.session = null;
        return { ok: false, status: 400, error: 'sec2_invalid_payload', clearCookie: true };
      }
      const step2 = srpServerStep2(t.session.srp, { ABuf: msg.A, M1: msg.M1 });
      if (!step2) {
        t.session = null;
        this._recordSec2Failure(transportName, nowMs);
        return { ok: false, status: 401, error: 'sec2_auth_failed', clearCookie: true };
      }
      t.session.sessionKey = step2.sessionKey;
      t.session.authenticated = true;
      t.session.lastActivityMs = nowMs;
      this._resetSec2Failures(transportName);
      if (t.session.credKind === 'grant') {
        this.localAuthGrant = null;
      }
      return {
        ok: true,
        status: 200,
        sessionId: t.session.id,
        resp: {
          step: 'resp1',
          M2: step2.M2,
        },
      };
    }

    return { ok: false, status: 400, error: 'sec2_invalid_payload', clearCookie: false };
  }

  _handleSec2CmdPayload(transportName, carrierName, sessionId, payload, nowMs) {
    const t = this.sec2Transports[transportName];
    if (!Buffer.isBuffer(payload) || payload.length < 17) {
      return { ok: false, status: 400, error: 'sec2_invalid_payload', clearCookie: false };
    }
    if (!t.session || t.session.id !== sessionId || !t.session.authenticated) {
      return { ok: false, status: 401, error: 'sec2_session_expired', clearCookie: true };
    }
    if (nowMs - t.session.lastActivityMs >= SEC2_IDLE_TIMEOUT_S * 1000) {
      t.session = null;
      return { ok: false, status: 401, error: 'sec2_session_expired', clearCookie: true };
    }

    const plain = sec2Decrypt(
      t.session.sessionKey,
      t.session.noncePrefix,
      t.session.clientCounter,
      payload,
    );
    if (!plain) {
      t.session = null;
      return { ok: false, status: 400, error: 'sec2_invalid_payload', clearCookie: true };
    }
    t.session.clientCounter += 1;
    t.session.lastActivityMs = nowMs;

    let reqJson;
    try {
      reqJson = JSON.parse(plain.toString('utf8'));
    } catch {
      t.session = null;
      return { ok: false, status: 400, error: 'invalid_json', clearCookie: true };
    }

    const res = this._handleProvJson(carrierName, reqJson);
    const encReply = sec2Encrypt(
      t.session.sessionKey,
      t.session.noncePrefix,
      t.session.serverCounter,
      Buffer.from(JSON.stringify(res.body), 'utf8'),
    );
    t.session.serverCounter += 1;
    return { ok: true, status: 200, payload: encReply };
  }

  handleLanSec2Session({ cookieSessionId = null, msg, nowMs = Date.now() }) {
    if (this._checkSec2Lockout('lan', nowMs)) {
      return { status: 429, body: { ok: false, error: 'auth_locked_out' } };
    }
    const r = this._handleSec2SessionMsg('lan', cookieSessionId, msg, nowMs);
    if (!r.ok) {
      return {
        status: r.status,
        body: { ok: false, error: r.error },
        clearCookie: r.clearCookie,
      };
    }
    return {
      status: 200,
      setCookieSessionId: r.sessionId,
      resp: r.resp,
    };
  }

  handleLanSec2Cmd({ cookieSessionId = null, payload, nowMs = Date.now() }) {
    if (this._checkSec2Lockout('lan', nowMs)) {
      return { status: 429, body: { ok: false, error: 'auth_locked_out' } };
    }
    const r = this._handleSec2CmdPayload('lan', 'lan_sec2', cookieSessionId, payload, nowMs);
    if (!r.ok) {
      return {
        status: r.status,
        body: { ok: false, error: r.error },
        clearCookie: r.clearCookie,
      };
    }
    return { status: 200, payload: r.payload };
  }

  closeBleConnection(connHandle) {
    const t = this.sec2Transports.ble;
    if (t.session && t.session.id === connHandle) {
      t.session = null;
    }
  }

  handleBleControlWrite(connHandle, rawData, nowMs = Date.now()) {
    if (!this._isWirelessVariant()) {
      throw new Error('BLE is compiled out on p4-eth');
    }
    const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
    if (!this.linked) {
      let json;
      try {
        json = JSON.parse(buf.toString('utf8'));
      } catch {
        return { ok: false, body: { ok: false, error: 'invalid_json' } };
      }
      return this._handleProvJson('ble_plain', json);
    }

    // When linked === true, plain JSON is rejected with auth_required; framed binary [0x01|0x02][len][payload] is required
    if (buf.length > 0 && buf[0] === 0x7b) {
      return { ok: false, body: { ok: false, error: 'auth_required' } };
    }

    if (this._checkSec2Lockout('ble', nowMs)) {
      return { ok: false, body: { ok: false, error: 'auth_locked_out' } };
    }

    const decoded = decodeBleSec2Frame(buf);
    if (!decoded) {
      return { ok: false, body: { ok: false, error: 'sec2_invalid_payload' } };
    }

    if (decoded.channel === BLE_CHAN_SEC2_SESSION) {
      let msg;
      try {
        const parsed = JSON.parse(decoded.payload.toString('utf8'));
        msg = {
          step: parsed.step,
          A: parsed.A ? Buffer.from(parsed.A, 'base64') : undefined,
          M1: parsed.M1 ? Buffer.from(parsed.M1, 'base64') : undefined,
        };
      } catch {
        return { ok: false, body: { ok: false, error: 'sec2_invalid_payload' } };
      }
      const r = this._handleSec2SessionMsg('ble', connHandle, msg, nowMs);
      if (!r.ok) {
        return { ok: false, body: { ok: false, error: r.error } };
      }
      return { ok: true, channel: BLE_CHAN_SEC2_SESSION, resp: r.resp };
    }

    if (decoded.channel === BLE_CHAN_SEC2_CMD) {
      const r = this._handleSec2CmdPayload('ble', 'ble_sec2', connHandle, decoded.payload, nowMs);
      if (!r.ok) {
        return { ok: false, body: { ok: false, error: r.error } };
      }
      return { ok: true, channel: BLE_CHAN_SEC2_CMD, payload: r.payload };
    }

    return { ok: false, body: { ok: false, error: 'sec2_invalid_payload' } };
  }

  startConsoleAuth(id = this._nextConsoleAuthId++) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.welcomed) {
      return { ok: false, error: 'offline' };
    }
    if (!isValidConsoleAuthId(id)) {
      throw new Error(`Invalid console auth id: ${id}`);
    }
    this.consoleAuth = {
      id,
      state: 'awaiting_challenge',
      code: null,
      url: null,
      expiresInS: null,
      user: null,
      gates: [],
      result: null,
      assignResult: null,
    };
    this.ws.send(JSON.stringify(buildConsoleAuthStart(id)));
    return { ok: true, id };
  }

  sendConsoleGateAssign(gatePhone, id = this.consoleAuth?.id) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.welcomed) {
      throw new Error('Bridge is offline');
    }
    if (!this.consoleAuth || this.consoleAuth.id !== id) {
      throw new Error('No matching active console_auth session');
    }
    this.consoleAuth.state = 'assigning';
    this.ws.send(JSON.stringify(buildConsoleGateAssign(id, gatePhone)));
  }

  cancelConsoleAuth() {
    this.consoleAuth = null;
  }

  async disconnect(code = 1000) {
    this.localAuthGrant = null;
    if (!this.ws) return;
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      await new Promise((resolve) => {
        this.ws.once('close', resolve);
        this.ws.close(code);
      });
    }
    this.ws = null;
  }
}
