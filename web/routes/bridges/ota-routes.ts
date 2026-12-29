/**
 * @module web/routes/bridges/ota-routes
 *
 * Bridge firmware OTA start/status/abort, binary download, GitHub import, and release management routes.
 */
import fs from 'node:fs';
import type { FastifyReply, FastifyRequest } from 'fastify';
import * as dk from '../../../index.ts';
import type { Body } from '../../context.ts';
import type { Modules } from '../../modules.ts';
import { G, route, webOnly, type Route } from '../../routing.ts';
import { requireAnyGateAdmin, type BridgeRouteHelpers } from './shared.ts';

function parseOtaUploadRequest(req: FastifyRequest, body: Body) {
  let binary: Buffer;
  let version: unknown;
  let boardVariant: unknown;
  let sha256: string | null | undefined;
  let notes: string | null | undefined;
  let pqSig: unknown;

  if (Buffer.isBuffer(body.rawBinary)) {
    if (req.headers['x-dks-ota-release-id'] !== undefined) {
      throw new dk.BridgeOtaValidationError(
        'Release IDs are server-generated and cannot be supplied by callers.',
        'BRIDGE_OTA_INVALID_RELEASE_ID',
        'id',
      );
    }
    binary = body.rawBinary;
    version = req.headers['x-dks-ota-version'];
    boardVariant = req.headers['x-dks-ota-variant'];
    sha256 =
      typeof req.headers['x-dks-ota-sha256'] === 'string'
        ? req.headers['x-dks-ota-sha256']
        : undefined;
    notes =
      typeof req.headers['x-dks-ota-notes'] === 'string'
        ? req.headers['x-dks-ota-notes']
        : undefined;
    if (
      typeof req.headers['x-dks-ota-pq-sig'] === 'string' &&
      req.headers['x-dks-ota-pq-sig'].trim()
    ) {
      try {
        pqSig = JSON.parse(req.headers['x-dks-ota-pq-sig']);
      } catch {
        throw new dk.BridgeOtaValidationError(
          'x-dks-ota-pq-sig must be valid JSON.',
          'BRIDGE_OTA_INVALID_PQ_SIG',
          'pqSig',
        );
      }
    }
  } else {
    if (body.id !== undefined) {
      throw new dk.BridgeOtaValidationError(
        'Release IDs are server-generated and cannot be supplied by callers.',
        'BRIDGE_OTA_INVALID_RELEASE_ID',
        'id',
      );
    }
    if (typeof body.binaryBase64 !== 'string' || !body.binaryBase64.trim()) {
      throw new dk.BridgeOtaValidationError(
        'binaryBase64 must be a non-empty base64 string.',
        'BRIDGE_OTA_INVALID_BINARY',
        'binaryBase64',
      );
    }
    binary = Buffer.from(body.binaryBase64.trim(), 'base64');
    version = body.version;
    boardVariant = body.boardVariant;
    sha256 = typeof body.sha256 === 'string' ? body.sha256 : undefined;
    notes = typeof body.notes === 'string' ? body.notes : undefined;
    pqSig = body.pqSig;
  }
  return { binary, version, boardVariant, sha256, notes, pqSig };
}

async function sendOtaArtifact(
  reply: FastifyReply,
  release: dk.BridgeOtaRelease,
  extraHeaders: Record<string, string>,
): Promise<[404, { error: string }] | FastifyReply> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- release.filePath comes from verified DB OTA release row
  const stat = await fs.promises.stat(release.filePath).catch(() => null);
  if (!stat || !stat.isFile()) {
    return [404, { error: 'OTA release artifact not found.' }];
  }
  reply
    .code(200)
    .header('Content-Type', 'application/octet-stream')
    .header('Content-Length', String(stat.size))
    .header('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extraHeaders)) {
    reply.header(k, v);
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- release.filePath comes from verified DB OTA release row
  return reply.send(fs.createReadStream(release.filePath));
}

export function bridgeOtaRoutes(modules: Modules, helpers: BridgeRouteHelpers): Route[] {
  const { bridgeLinks, store } = modules.context;
  const { bridges } = modules;
  const { ensureEnabled, requireActiveOwnedBridge } = helpers;

  const isCallerServerAdmin = async (username: string): Promise<boolean> => {
    const user = await dk.getUser(store, username);
    return user?.isServerAdmin === true;
  };

  return [
    // AC-36: start bridge OTA update (RC-24, RC-26, SB-31, SB-34)
    webOnly(
      route(
        'POST',
        `${G}/bridges/:id/ota/start`,
        'gate-admin',
        async ({ session, gate, params, body }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          const live = bridgeLinks.statusOf(owned.id);
          if (!live) throw dk.bridgeAdminFailure('offline');
          if (!live.features.includes('ota')) throw dk.bridgeAdminFailure('unsupported');

          const releaseId = dk.validateReleaseId(body.releaseId);
          const release = await dk.getOtaRelease(store, releaseId, {
            gatePhone: gate.phoneNumber,
          });
          if (!release) throw dk.httpError('OTA release not found.', 404);

          const deviceVariant = live.boardVariant ?? owned.board_variant;
          dk.assertOtaVariantMatch(deviceVariant, release.boardVariant);
          if (
            live.boardVariant &&
            owned.board_variant &&
            live.boardVariant !== owned.board_variant
          ) {
            throw new dk.BridgeOtaVariantMismatchError(owned.board_variant, release.boardVariant);
          }

          // DM-04/A-6: issue token and markStarting inside withBridgeLock so lock errors never leave stale "starting" state.
          await modules.jobs.withBridgeLock(owned.id, async () => {
            const otaToken = bridges.otaTokens.issue(owned.id, release.id, gate.phoneNumber);
            const payload = dk.buildOtaStartPayload(release, otaToken);
            bridges.otaTracker.markStarting(owned.id, release);
            try {
              await bridgeLinks.adminCall(
                owned.id,
                'ota_start',
                payload as unknown as Record<string, unknown>,
              );
            } catch (err) {
              bridges.otaTokens.revokeForDevice(owned.id);
              bridges.otaTracker.reset(owned.id);
              throw err;
            }
          });

          await dk.writeBridgeAudit(store, {
            deviceId: owned.id,
            gatePhone: gate.phoneNumber,
            actor: session.user,
            action: 'ota_started',
            detail: {
              releaseId: release.id,
              version: release.version,
              boardVariant: release.boardVariant,
            },
          });
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Started firmware OTA ${release.version} (${release.boardVariant}) on bridge "${owned.name}"`,
          });

          return [
            202,
            {
              releaseId: release.id,
              version: release.version,
              boardVariant: release.boardVariant,
              status: 'starting',
            },
          ];
        },
      ),
    ),

    // AC-37: poll bridge OTA progress
    webOnly(
      route(
        'GET',
        `${G}/bridges/:id/ota/status`,
        'gate-admin',
        async ({ session, gate, params }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminRead(session.user);
          let ota = bridges.otaTracker.get(owned.id);
          if (ota && ota.releaseId && (!ota.version || !ota.boardVariant)) {
            const rel = await dk
              .getOtaRelease(store, ota.releaseId, { gatePhone: gate.phoneNumber })
              .catch(() => null);
            if (rel) {
              ota = bridges.otaTracker.enrichRelease(owned.id, rel) ?? {
                ...ota,
                version: rel.version,
                boardVariant: rel.boardVariant,
              };
            }
          }
          return [200, { ota }];
        },
      ),
    ),

    // AC-37: abort bridge OTA update (RC-25)
    webOnly(
      route(
        'POST',
        `${G}/bridges/:id/ota/abort`,
        'gate-admin',
        async ({ session, gate, params }) => {
          const owned = await requireActiveOwnedBridge(gate.phoneNumber, params.id);
          await bridges.consumeAdminWrite(session.user, owned.id);
          const live = bridgeLinks.statusOf(owned.id);
          const current = bridges.otaTracker.get(owned.id);
          let aborted = true;
          if (live) {
            if (!live.features.includes('ota')) throw dk.bridgeAdminFailure('unsupported');
            try {
              const result = await modules.jobs.withBridgeLock(owned.id, () =>
                bridgeLinks.adminCall(
                  owned.id,
                  'ota_abort',
                  current?.releaseId ? { releaseId: current.releaseId } : {},
                ),
              );
              aborted = result.aborted;
            } catch (err) {
              // If the bridge already has no active OTA (e.g. it rebooted after a stall),
              // still clear the server's stale otaTracker state so future OTAs aren't blocked.
              const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
              if (code !== 'OTA_NOT_ACTIVE') throw err;
              aborted = false;
            }
          } else if (
            !current ||
            (current.state !== 'starting' &&
              current.state !== 'downloading' &&
              current.state !== 'verifying')
          ) {
            throw dk.bridgeAdminFailure('offline');
          }
          bridges.otaTokens.revokeForDevice(owned.id);
          bridges.otaTracker.markAborted(owned.id, current?.releaseId ?? null);

          await dk.writeBridgeAudit(store, {
            deviceId: owned.id,
            gatePhone: gate.phoneNumber,
            actor: session.user,
            action: 'ota_aborted',
            detail: { ...(current?.releaseId && { releaseId: current.releaseId }) },
          });
          await dk.addEvent(store, gate.phoneNumber, {
            user: session.user,
            action: 'bridge',
            summary: `Aborted firmware OTA on bridge "${owned.name}"`,
          });

          return [200, { aborted }];
        },
      ),
    ),

    // AC-34: bridge firmware OTA binary download (single-use otaToken, no redirects, Content-Length)
    route('GET', '/api/bridge/v1/ota/:releaseId', 'public', async ({ params, req, reply }) => {
      ensureEnabled();
      const releaseId = dk.validateReleaseId(params.releaseId);
      const auth = req.headers.authorization;
      const bearer = typeof auth === 'string' ? /^Bearer\s+(\S+)$/i.exec(auth) : null;
      const token = bearer?.[1] ?? '';

      const consumed = bridges.otaTokens.consume(token, releaseId);
      if (!consumed) {
        return [401, { error: 'Invalid or expired OTA token.' }];
      }

      const deviceRow = await dk.getBridgeDevice(store, consumed.deviceId);
      const deviceGatePhone = deviceRow?.gate_phone
        ? dk.phoneDigits(deviceRow.gate_phone) || null
        : null;
      if (!deviceRow || deviceRow.revoked_at !== null || deviceGatePhone !== consumed.gatePhone) {
        return [401, { error: 'Invalid or expired OTA token.' }];
      }

      const release = await dk.getOtaRelease(store, releaseId, {
        gatePhone: consumed.gatePhone,
      });
      if (!release) {
        return [404, { error: 'OTA release not found.' }];
      }

      return sendOtaArtifact(reply, release, {
        'X-DKS-OTA-SHA256': release.sha256,
      });
    }),

    // GitHub OTA release check (gate admin on at least one gate; ?refresh=1 bypasses 5-min cache)
    webOnly(
      route('GET', '/api/bridge/ota-releases/github-latest', 'user', async ({ session, req }) => {
        ensureEnabled();
        if ((await requireAnyGateAdmin(store, session.user)).length === 0) {
          return [403, { error: 'Gate admin access is required to manage bridge OTA releases.' }];
        }
        const url = new URL(req.url, 'http://localhost');
        const refresh = url.searchParams.get('refresh') === '1';
        const latest = await dk.fetchGithubLatestBridgeRelease(store, { refresh });
        return [200, latest];
      }),
    ),

    // GitHub OTA release one-click pull (gate admin on at least one gate + STEP_UP; body { tag?, boardVariant? })
    webOnly(
      route('POST', '/api/bridge/ota-releases/github-import', 'user', async ({ session, body }) => {
        ensureEnabled();
        if ((await requireAnyGateAdmin(store, session.user)).length === 0) {
          return [403, { error: 'Gate admin access is required to manage bridge OTA releases.' }];
        }
        const tag = typeof body.tag === 'string' && body.tag.trim() ? body.tag.trim() : undefined;
        const boardVariant =
          body.boardVariant !== undefined && body.boardVariant !== null && body.boardVariant !== ''
            ? body.boardVariant
            : undefined;
        const result = await dk.importGithubBridgeRelease(store, session.user, {
          tag,
          boardVariant,
          mediaDir: modules.context.ROOT,
        });
        return [
          200,
          {
            ...result,
            imported: result.imported.map(dk.publicOtaRelease),
            skipped: result.skipped.map(dk.publicOtaRelease),
          },
        ];
      }),
    ),

    // GitHub merged firmware binary proxy for browser USB flasher (gate admin on at least one gate; optional ?tag=)
    webOnly(
      route(
        'GET',
        '/api/bridge/ota-releases/github-merged/:variant',
        'user',
        async ({ session, params, req, reply }) => {
          ensureEnabled();
          if ((await requireAnyGateAdmin(store, session.user)).length === 0) {
            return [403, { error: 'Gate admin access is required to manage bridge OTA releases.' }];
          }
          const url = new URL(req.url, 'http://localhost');
          const tagRaw = url.searchParams.get('tag');
          const tag = tagRaw && tagRaw.trim() ? tagRaw.trim() : undefined;
          const res = await dk.fetchGithubMergedBridgeBinary({
            variant: params.variant as dk.BridgeBoardVariant,
            tag,
          });
          reply
            .code(200)
            .header('Content-Type', 'application/octet-stream')
            .header('Content-Length', String(res.bytes.length))
            .header(
              'Content-Disposition',
              `attachment; filename="dks-bridge-${res.variant}-merged.bin"`,
            )
            .header('X-Bridge-Version', res.version)
            .header('X-Bridge-Variant', res.variant)
            .header('X-Bridge-Sha256', res.sha256)
            .header('Cache-Control', 'no-store')
            .header(
              'Access-Control-Expose-Headers',
              'X-Bridge-Version, X-Bridge-Variant, X-Bridge-Sha256, Content-Disposition',
            );
          return reply.send(res.bytes);
        },
      ),
    ),

    // GitHub app-only firmware binary proxy for browser USB-C App-Only (0x30000) & BLE OTA (?variant=...&version=...)
    webOnly(
      route('GET', `${G}/bridges/github-ota/app-bin`, 'gate-admin', async ({ req, reply }) => {
        ensureEnabled();
        const url = new URL(req.url, 'http://localhost');
        const variant = dk.parseBoardVariant(url.searchParams.get('variant'));
        const versionRaw = url.searchParams.get('version');
        const version = versionRaw && versionRaw.trim() ? versionRaw.trim() : undefined;
        const res = await dk.fetchGithubAppBridgeBinary(variant, version);
        const safeVer = res.version.replace(/[^A-Za-z0-9._-]/g, '_');
        reply
          .code(200)
          .header('Content-Type', 'application/octet-stream')
          .header('Content-Length', String(res.bytes.length))
          .header(
            'Content-Disposition',
            `attachment; filename="dks-bridge-${res.boardVariant}-v${safeVer}.bin"`,
          )
          .header('X-Bridge-Version', res.version)
          .header('X-Bridge-Variant', res.boardVariant)
          .header('X-Bridge-Sha256', res.sha256)
          .header('Cache-Control', 'no-store')
          .header(
            'Access-Control-Expose-Headers',
            'X-Bridge-Version, X-Bridge-Variant, X-Bridge-Sha256, Content-Disposition',
          );
        return reply.send(res.bytes);
      }),
    ),

    // Download an already-imported server OTA release .bin to the browser for BLE / USB-C local OTA
    webOnly(
      route(
        'GET',
        `${G}/bridges/ota/releases/:releaseId/bin`,
        'gate-admin',
        async ({ gate, params, reply }) => {
          ensureEnabled();
          const releaseId = dk.validateReleaseId(params.releaseId);
          const release = await dk.getOtaRelease(store, releaseId, {
            gatePhone: gate.phoneNumber,
          });
          if (!release) {
            return [404, { error: 'OTA release not found.' }];
          }
          const safeVer = release.version.replace(/[^A-Za-z0-9._-]/g, '_');
          return sendOtaArtifact(reply, release, {
            'Content-Disposition': `attachment; filename="dks-bridge-${release.boardVariant}-v${safeVer}.bin"`,
            'X-Bridge-Version': release.version,
            'X-Bridge-Variant': release.boardVariant,
            'X-Bridge-Sha256': release.sha256,
            'Access-Control-Expose-Headers':
              'X-Bridge-Version, X-Bridge-Variant, X-Bridge-Sha256, Content-Disposition',
          });
        },
      ),
    ),

    // AC-35: list bridge OTA releases (scoped to non-quarantined global + caller's admin gates' custom releases)
    webOnly(
      route('GET', '/api/admin/bridge-ota/releases', 'user', async ({ session, req }) => {
        ensureEnabled();
        const isServerAdmin = await isCallerServerAdmin(session.user);
        const adminGates = await requireAnyGateAdmin(store, session.user);
        if (!isServerAdmin && adminGates.length === 0) {
          return [403, { error: 'Gate admin access is required to manage bridge OTA releases.' }];
        }
        const q = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<
          string,
          unknown
        >;
        const gatePhone = typeof q.gatePhone === 'string' ? q.gatePhone : null;
        const releases = await dk.listOtaReleases(store, {
          boardVariant: q.boardVariant,
          gatePhone,
          isServerAdmin,
          adminGatePhones: adminGates.map((g) => g.phoneNumber),
        });
        return [200, { releases: releases.map(dk.publicOtaRelease) }];
      }),
    ),

    // AC-35: upload a global bridge OTA release (server admin only; server-generated IDs)
    webOnly(
      route(
        'POST',
        '/api/admin/bridge-ota/releases',
        'user',
        async ({ session, body, req }) => {
          ensureEnabled();
          if (!(await isCallerServerAdmin(session.user))) {
            return [
              403,
              {
                error: 'Only a server administrator can upload global bridge OTA releases.',
                code: 'SERVER_ADMIN_REQUIRED',
              },
            ];
          }
          const upload = parseOtaUploadRequest(req, body);
          const release = await dk.createOtaRelease(store, {
            boardVariant: upload.boardVariant,
            version: upload.version,
            binary: upload.binary,
            sha256: upload.sha256,
            pqSig: upload.pqSig,
            notes: upload.notes,
            gatePhone: null,
            source: 'custom',
            uploadedBy: session.user,
            mediaDir: modules.context.ROOT,
          });
          return [201, { release: dk.publicOtaRelease(release) }];
        },
        { bodyLimit: 6 * 1024 * 1024 },
      ),
    ),

    // Gate-scoped custom bridge OTA upload (gate-admin; scoped strictly to this gate)
    webOnly(
      route(
        'POST',
        `${G}/bridges/ota/releases`,
        'gate-admin',
        async ({ session, gate, body, req }) => {
          ensureEnabled();
          const upload = parseOtaUploadRequest(req, body);
          const release = await dk.createOtaRelease(store, {
            boardVariant: upload.boardVariant,
            version: upload.version,
            binary: upload.binary,
            sha256: upload.sha256,
            pqSig: upload.pqSig,
            notes: upload.notes,
            gatePhone: gate.phoneNumber,
            source: 'custom',
            uploadedBy: session.user,
            mediaDir: modules.context.ROOT,
          });
          return [201, { release: dk.publicOtaRelease(release) }];
        },
        { bodyLimit: 6 * 1024 * 1024 },
      ),
    ),

    // Delete global or caller-owned OTA release (A2-10)
    webOnly(
      route('DELETE', '/api/admin/bridge-ota/releases/:id', 'user', async ({ session, params }) => {
        ensureEnabled();
        const isServerAdmin = await isCallerServerAdmin(session.user);
        if (!isServerAdmin) {
          return [
            403,
            {
              error: 'Only a server administrator can delete global bridge OTA releases.',
              code: 'SERVER_ADMIN_REQUIRED',
            },
          ];
        }
        const releaseId = dk.validateReleaseId(params.id);
        const deleted = await dk.deleteOtaRelease(store, releaseId, {
          gatePhone: null,
          isServerAdmin: true,
        });
        if (!deleted) return [404, { error: 'OTA release not found.' }];
        return [200, { deleted: true }];
      }),
    ),

    // Delete gate-scoped custom OTA release (A2-10)
    webOnly(
      route(
        'DELETE',
        `${G}/bridges/ota/releases/:id`,
        'gate-admin',
        async ({ session, gate, params }) => {
          ensureEnabled();
          const isServerAdmin = await isCallerServerAdmin(session.user);
          const releaseId = dk.validateReleaseId(params.id);
          const deleted = await dk.deleteOtaRelease(store, releaseId, {
            gatePhone: gate.phoneNumber,
            isServerAdmin,
          });
          if (!deleted) return [404, { error: 'OTA release not found.' }];
          return [200, { deleted: true }];
        },
      ),
    ),
  ];
}
