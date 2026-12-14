import { WebSocket } from 'ws';
import {
  ADMIN_NO_SESSION_OPS,
  BRIDGE_WS_PATH,
  MAX_TEXT_FRAME_BYTES,
  buildCredit,
  buildHello,
  buildSessionAck,
  computeClaimCodeHash,
  generateClaimCode,
  generateDeviceKeyPair,
  getCloseBackoffSeconds,
  getHttpBackoffSeconds,
  isValidAdminId,
  isValidAtCommand,
  isValidHostname,
  isValidIpv4,
  isValidUint32,
  isValidWssUrl,
  parseWssUrl,
  signAuthPayload,
  validateSessionMsg,
} from './protocol.mjs';

export class SimDevice {
  constructor(options = {}) {
    this.url = options.url ?? 'wss://bridge.example.test/api/bridge/v1';
    this.connectHost = options.connectHost ?? null;
    this.connectPort = options.connectPort ?? null;
    this.ca = options.ca ?? undefined;
    this.rejectUnauthorized = options.rejectUnauthorized ?? true;

    this.firmware = options.firmware ?? '0.1.0-sim';
    this.boardVariant = options.boardVariant ?? 'p4-eth';
    this.chipRev = options.chipRev ?? '3.0';
    this.keySource = options.keySource ?? 'nvs_sw';
    this.link =
      options.link ?? (this.boardVariant === 'p4-wifi6' ? 'wifi' : 'ethernet');
    this.serialReady = options.serialReady ?? true;
    this.linked = options.linked ?? false;
    this.localUserGen = options.localUserGen ?? 0;
    this.features =
      options.features ?? this._defaultFeatures(this.boardVariant, this.keySource);

    this.keys = options.keys ?? generateDeviceKeyPair();
    this.deviceId = this.keys.deviceId;
    this.claimCode =
      options.claimCode ?? (this.linked ? null : generateClaimCode());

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
  }

  _defaultFeatures(boardVariant, keySource) {
    const f = [];
    if (boardVariant === 'p4-wifi6') {
      f.push('wifi', 'ble');
    }
    if (keySource === 'ecdsa_efuse') {
      f.push('hw_ecdsa');
    }
    f.push('local_setup_page', 'admin');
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
    const parsed = parseWssUrl(this.url);
    if (!parsed) {
      throw new Error(`Invalid DC-1 serverUrl: ${this.url}`);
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

    const dialHost = this.connectHost ?? parsed.host;
    const dialPort = this.connectPort ?? parsed.port;
    const dialUrl = `wss://${dialHost}:${dialPort}${BRIDGE_WS_PATH}`;

    return new Promise((resolve, reject) => {
      let settled = false;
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
          if (typeof msg.serverTime === 'string') {
            const ms = Date.parse(msg.serverTime);
            if (Number.isFinite(ms)) {
              this.lastServerTimeAt = Math.floor(ms / 1000);
            }
          } else if (typeof msg.serverTime === 'number' && Number.isFinite(msg.serverTime)) {
            this.lastServerTimeAt = Math.floor(msg.serverTime);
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
          if (typeof msg.serverTime === 'string') {
            const ms = Date.parse(msg.serverTime);
            if (Number.isFinite(ms)) {
              this.lastServerTimeAt = Math.floor(ms / 1000);
            }
          } else if (typeof msg.serverTime === 'number' && Number.isFinite(msg.serverTime)) {
            this.lastServerTimeAt = Math.floor(msg.serverTime);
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
    if (this.boardVariant === 'p4-wifi6') {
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
        url: this.url,
        state: this.serverState,
      },
      serial: {
        ready: this.serialReady,
        baud: 19200,
        usbVid: '1a86',
        usbPid: '55d3',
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
      serverUrl: this.url,
      configured: this.configured,
    };
    if (this.boardVariant === 'p4-wifi6') {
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
    if (msg.serverUrl !== undefined) {
      if (!isValidWssUrl(msg.serverUrl)) {
        return { ok: false, error: 'invalid_field', field: 'serverUrl' };
      }
      if (msg.serverUrl !== this.url) {
        changed = true;
      }
    }

    if (!changed) {
      return { ok: true, restarting: false };
    }

    if (msg.hostname !== undefined) this.config.hostname = msg.hostname;
    if (msg.ethUseStatic !== undefined) this.config.ethUseStatic = msg.ethUseStatic;
    if (msg.ethIp !== undefined) this.config.ethIp = msg.ethIp;
    if (msg.ethNetmask !== undefined) this.config.ethNetmask = msg.ethNetmask;
    if (msg.ethGateway !== undefined) this.config.ethGateway = msg.ethGateway;
    if (msg.ethDns !== undefined) this.config.ethDns = msg.ethDns;
    if (msg.serverUrl !== undefined) this.url = msg.serverUrl;
    this.lastChange = 'committed';
    return { ok: true, restarting: true, trialSeconds: 300 };
  }

  _opRadioAt(msg) {
    if (!this.radioProfileVerified) {
      return { ok: false, error: 'radio_profile_unverified', radio: this.radioState };
    }
    if (!Array.isArray(msg.commands) || msg.commands.length === 0 || msg.commands.length > 8) {
      return { ok: false, error: 'invalid_field', field: 'commands' };
    }
    for (let i = 0; i < msg.commands.length; i += 1) {
      if (!isValidAtCommand(msg.commands[i])) {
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

  async disconnect(code = 1000) {
    if (!this.ws) return;
    if (
      this.ws.readyState === WebSocket.OPEN ||
      this.ws.readyState === WebSocket.CONNECTING
    ) {
      await new Promise((resolve) => {
        this.ws.once('close', resolve);
        this.ws.close(code);
      });
    }
    this.ws = null;
  }
}
