/**
 * Persistent-storage detection.
 *
 * The failure this exists to catch is uniquely nasty because it looks like
 * success: if a container writes to a path that is not on a mounted volume, every
 * write *succeeds*. The job reports a clean run, the ledger is written, and then
 * the next deploy starts from an empty directory and republishes the entire
 * catalogue.
 *
 * The first version of this check was itself broken in a way worth recording. It
 * treated `DATA_DIR` as evidence of a volume:
 *
 *   const mounted = !!env.RAILWAY_VOLUME_MOUNT_PATH || !!env.DATA_DIR;
 *
 * But the Dockerfile sets `DATA_DIR` unconditionally as a fallback, so `mounted`
 * was always true and the warning could never fire. A deployment with no volume
 * reported healthy storage. Env vars describe *intent*; only two things describe
 * reality — whether the platform says it mounted something, and whether data
 * written on a previous boot is still there.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Environment shape, written out rather than using `NodeJS.ProcessEnv`.
 *
 * That namespace is a global contributed by @types/node, so referencing it makes
 * this module unusable anywhere those types are not loaded — and it buys nothing
 * over the structural type it resolves to. Spelling it out also lets callers pass
 * a plain object in tests without constructing a fake process.
 */
export type EnvLike = Record<string, string | undefined>;

export type StorageSource =
  | 'railway-volume'
  | 'explicit-data-dir'
  | 'default';

export interface BootRecord {
  /** How many times the process has started with this directory intact. */
  boots: number;
  /** ISO timestamp of the first boot that saw this directory empty. */
  firstBootAt: string;
  lastBootAt: string;
}

export type PersistenceVerdict =
  /** Data from an earlier boot survived. Proof, not inference. */
  | 'confirmed'
  /** First boot, or the marker was missing. Nothing proven either way yet. */
  | 'unverified'
  /** The marker existed before and is now gone — storage is ephemeral. */
  | 'ephemeral'
  /** The directory could not be written to at all. */
  | 'unwritable';

export interface StorageReport {
  dataDir: string;
  source: StorageSource;
  /** True when the platform reported a real mount. */
  platformMounted: boolean;
  /** True when we are demonstrably running on Railway. */
  onRailway: boolean;
  writable: boolean;
  persistence: PersistenceVerdict;
  boot: BootRecord | null;
  warnings: string[];
}

const MARKER = '.forge-boot.json';

/**
 * Are we on Railway?
 *
 * Any `RAILWAY_*` variable proves it. This matters because "no volume mounted" is
 * only alarming when the platform *could* have mounted one — locally, writing to
 * `./data` is correct and should not produce a warning.
 */
export function onRailway(env: EnvLike = process.env): boolean {
  return Object.keys(env).some((k) => k.startsWith('RAILWAY_'));
}

/** Resolves the state directory and records where the value came from. */
export function resolveDataDir(
  env: EnvLike = process.env,
): { dataDir: string; source: StorageSource } {
  if (env.RAILWAY_VOLUME_MOUNT_PATH) {
    return { dataDir: env.RAILWAY_VOLUME_MOUNT_PATH, source: 'railway-volume' };
  }
  if (env.DATA_DIR) return { dataDir: env.DATA_DIR, source: 'explicit-data-dir' };
  return { dataDir: 'data', source: 'default' };
}

/**
 * Reads, increments and rewrites the boot marker.
 *
 * This is the only check that proves anything. A marker written on boot 1 and
 * still readable on boot 2 means storage genuinely persisted across a container
 * restart; a marker that has reset to boot 1 after a redeploy means it did not.
 * No amount of environment inspection can establish that.
 */
function touchBootMarker(dataDir: string): {
  boot: BootRecord | null;
  persistence: PersistenceVerdict;
  writable: boolean;
} {
  const path = join(dataDir, MARKER);

  try {
    mkdirSync(dataDir, { recursive: true });
  } catch {
    return { boot: null, persistence: 'unwritable', writable: false };
  }

  let previous: BootRecord | null = null;
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as BootRecord;
      if (typeof parsed.boots === 'number' && parsed.firstBootAt) previous = parsed;
    } catch {
      // Corrupt marker. Treated as absent rather than fatal — it is a
      // diagnostic, and refusing to start over it would be absurd.
    }
  }

  const now = new Date().toISOString();
  const record: BootRecord = previous
    ? { boots: previous.boots + 1, firstBootAt: previous.firstBootAt, lastBootAt: now }
    : { boots: 1, firstBootAt: now, lastBootAt: now };

  try {
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    return { boot: record, persistence: 'unwritable', writable: false };
  }

  return {
    boot: record,
    // A second boot seeing the first boot's marker is proof of persistence.
    persistence: record.boots > 1 ? 'confirmed' : 'unverified',
    writable: true,
  };
}

/**
 * Inspects storage and returns an honest verdict.
 *
 * `expectPersistence` should be true for long-running or scheduled deployments and
 * false for a local one-off, so the warnings stay relevant to the situation.
 */
export function inspectStorage(
  options: { expectPersistence?: boolean; env?: EnvLike } = {},
): StorageReport {
  const env = options.env ?? process.env;
  const { dataDir, source } = resolveDataDir(env);
  const railway = onRailway(env);
  const expectPersistence = options.expectPersistence ?? railway;

  const { boot, persistence, writable } = touchBootMarker(dataDir);
  const warnings: string[] = [];

  if (!writable) {
    warnings.push(
      `Cannot write to ${dataDir}. On Railway this usually means the volume is ` +
      `mounted with an owner the container cannot write as. Nothing will be saved.`,
    );
  }

  // The important case: the platform could have mounted a volume and did not.
  if (railway && source !== 'railway-volume') {
    warnings.push(
      `No Railway volume is attached. RAILWAY_VOLUME_MOUNT_PATH is not set, so state ` +
      `is being written to ${dataDir} on the container filesystem. Writes will appear ` +
      `to succeed and then vanish on the next deploy, and every SKU will republish. ` +
      `Fix: Service -> Settings -> Volumes -> mount at ${dataDir}.`,
    );
  }

  if (expectPersistence && persistence === 'unverified' && writable) {
    warnings.push(
      `Storage persistence is unproven — this is the first boot to write to ${dataDir}. ` +
      `Redeploy once and check this again: if it still reports the first boot, the ` +
      `directory is not persisting.`,
    );
  }

  if (persistence === 'ephemeral') {
    warnings.push(
      `Storage is ephemeral: a marker written by an earlier boot is gone. Attach a ` +
      `volume before publishing anything live.`,
    );
  }

  return {
    dataDir,
    source,
    platformMounted: source === 'railway-volume',
    onRailway: railway,
    writable,
    persistence,
    boot,
    warnings,
  };
}

/** Human label for the status page. */
export function describeSource(source: StorageSource): string {
  switch (source) {
    case 'railway-volume': return 'RAILWAY_VOLUME_MOUNT_PATH (volume attached)';
    case 'explicit-data-dir': return 'DATA_DIR (no volume detected)';
    case 'default': return 'default ./data (no volume)';
  }
}
