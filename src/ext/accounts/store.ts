/**
 * Per-account storage (ADR-010, F-15, R-12).
 *
 * Layout under a configurable root:
 *   <root>/accounts.json                 index only: no secrets
 *   <root>/accounts/<id>/credentials.json AES-GCM blob (the fork's format), 0600
 *   <root>/accounts/<id>/device.json     { deviceId }, 0600
 *   <root>/accounts/<id>/state.json      counters/state, 0600
 *   <root>/accounts/<id>/.lock           advisory lock
 *
 * Every write: temp file in the same directory, fsync, rename, fsync the
 * directory. Files 0600, directories 0700. A per-account lock file guards
 * concurrent writers across processes.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomBytes, randomUUID as uuid } from "node:crypto";
import type { AccountIndex, AccountIndexEntry, AccountState, StoredCredential } from "./types.js";

const INDEX_FILE = "accounts.json";
const TMP_SUFFIX = ".tmp";

// ---------------------------------------------------------------------------
// cryptographic helpers (same scheme as the fork's src/auth/store.ts)
// ---------------------------------------------------------------------------

function keyFromSeed(seed: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(seed, "utf-8").digest());
}

function defaultSeed(): string {
  return `${process.env.HOME ?? process.env.USERPROFILE ?? "home"}-${process.platform}-${process.arch}`;
}

function seed(): string {
  return process.env.ZCODE_PROXY_CREDENTIAL_SECRET ?? defaultSeed();
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  const ab = new ArrayBuffer(raw.byteLength);
  new Uint8Array(ab).set(raw);
  return crypto.subtle.importKey("raw", ab, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptJson(value: unknown, seedOverride?: string): Promise<string> {
  const key = await importAesKey(keyFromSeed(seedOverride ?? seed()));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(value)));
  const combined = new Uint8Array(iv.length + cipher.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(cipher), iv.length);
  return Buffer.from(combined).toString("base64");
}

export async function decryptJson<T>(blob: string, seedOverride?: string): Promise<T> {
  const key = await importAesKey(keyFromSeed(seedOverride ?? seed()));
  const combined = Buffer.from(blob, "base64");
  const iv = combined.subarray(0, 12);
  const data = combined.subarray(12);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}

// ---------------------------------------------------------------------------
// atomic file IO
// ---------------------------------------------------------------------------

function ensureDir(path: string, mode = 0o700): void {
  mkdirSync(path, { recursive: true, mode });
}

/** Atomic write: temp file (same dir) -> fsync -> rename -> fsync dir. */
export function atomicWriteFile(path: string, contents: string | Buffer, mode = 0o600): void {
  ensureDir(dirname(path));
  const tmp = `${path}${TMP_SUFFIX}-${process.pid}-${randomBytes(6).toString("hex")}`;
  const fd = openSync(tmp, "w", mode);
  try {
    writeSync(fd, typeof contents === "string" ? Buffer.from(contents, "utf8") : contents);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  // fsync the directory so the rename is durable.
  const dirFd = openSync(dirname(path), "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

export function readJsonFile<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Advisory lock. O_EXCL create; stale locks older than `staleMs` are broken.
 * Returns a release function.
 */
export function acquireLock(path: string, staleMs = 30_000): () => void {
  ensureDir(dirname(path));
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => {
        try { unlinkSync(path); } catch { /* already gone */ }
      };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw e;
      // Stale lock? Check mtime.
      try {
        const st = statSync(path);
        if (Date.now() - st.mtimeMs > staleMs) {
          unlinkSync(path);
          continue;
        }
      } catch {
        continue; // raced away
      }
      if (Date.now() > deadline) throw new Error(`account store: lock busy at ${path}`);
      // Busy-wait briefly; callers in this process are expected to serialize anyway.
      const until = Date.now() + 25;
      while (Date.now() < until) { /* spin */ }
    }
  }
}

// ---------------------------------------------------------------------------
// account store
// ---------------------------------------------------------------------------

/**
 * Read one session file: the fork's `{ encrypted }` blob (decrypted with the
 * store seed) or a plain credential object. Throws a short, secret-free reason.
 */
/**
 * Write a session file (`sessions/<name>.json`) in the fork's encrypted
 * envelope shape — the same format the startup scanner reads. 0600.
 */
export async function saveSessionFile(path: string, credential: StoredCredential, seedOverride?: string): Promise<void> {
  const encrypted = await encryptJson(credential, seedOverride);
  atomicWriteFile(path, JSON.stringify({ encrypted }, null, 2));
}

export async function readSessionFile(path: string, seedOverride?: string): Promise<StoredCredential> {
  const { readFileSync } = await import("node:fs");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error("not valid JSON");
  }
  if (typeof raw["encrypted"] === "string") {
    try {
      return await decryptJson<StoredCredential>(raw["encrypted"], seedOverride);
    } catch {
      throw new Error("encrypted blob does not decrypt with this credential secret");
    }
  }
  if (typeof raw["accessToken"] === "string" || typeof raw["jwt"] === "string" || typeof raw["apiKey"] === "string") {
    return raw as StoredCredential;
  }
  throw new Error("no accessToken, jwt or encrypted blob");
}

export interface AccountStoreOptions {
  /** Store root (ADR-010). */
  root: string;
  /** Seed override for tests; defaults to ZCODE_PROXY_CREDENTIAL_SECRET or the machine seed. */
  seed?: string;
  /** Clock for deterministic tests. */
  now?(): number;
}

export interface CreatedAccount {
  id: string;
  label: string;
  deviceId: string;
}

/**
 * A gateway account name: plain lowercase letters, digits and underscores.
 * It becomes a directory name under the sessions/accounts root, so anything
 * else is rejected (no dots, dashes, spaces, path separators or unicode).
 */
export function validAccountName(label: string): boolean {
  return /^[a-z0-9_]{1,64}$/.test(label);
}

export class AccountStore {
  readonly root: string;
  private readonly seedOverride: string | undefined;
  private readonly now: () => number;

  constructor(opts: AccountStoreOptions) {
    this.root = opts.root;
    this.seedOverride = opts.seed;
    this.now = opts.now ?? Date.now;
    ensureDir(this.root);
    ensureDir(join(this.root, "accounts"));
  }

  private index(): AccountIndex {
    return readJsonFile<AccountIndex>(join(this.root, INDEX_FILE)) ?? { version: 1, accounts: [] };
  }

  private writeIndex(index: AccountIndex): void {
    atomicWriteFile(join(this.root, INDEX_FILE), JSON.stringify(index, null, 2));
  }

  private accountDir(id: string): string {
    if (!/^[a-z0-9]{8,32}$/.test(id)) throw new Error(`account store: invalid id "${id}"`);
    return join(this.root, "accounts", id);
  }

  list(): AccountIndexEntry[] {
    return this.index().accounts;
  }

  get(id: string): AccountIndexEntry | undefined {
    return this.index().accounts.find((a) => a.id === id);
  }

  /**
   * Create an account with a random id (never derived from an email) and a
   * stable device id generated once (ADR-004). The id is 12 hex chars.
   * `label` must satisfy `validAccountName` and be unique.
   */
  create(label: string, opts: { priority?: number } = {}): CreatedAccount {
    if (!validAccountName(label)) {
      throw new Error(
        `account store: invalid name "${label}" — use lowercase a-z, 0-9 and _ only (1-64 chars)`,
      );
    }
    if (this.list().some((a) => a.label === label)) {
      throw new Error(`account store: an account named "${label}" already exists`);
    }
    const id = randomBytes(6).toString("hex");
    if (this.get(id)) throw new Error("account store: id collision");
    const deviceId = uuid();
    const dir = this.accountDir(id);
    ensureDir(dir);
    atomicWriteFile(join(dir, "device.json"), JSON.stringify({ deviceId }));
    atomicWriteFile(join(dir, "state.json"), JSON.stringify(this.defaultState()));
    const index = this.index();
    index.accounts.push({
      id,
      label,
      enabled: true,
      solo: false,
      createdAt: this.now(),
      deviceId,
      ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
    });
    this.writeIndex(index);
    return { id, label, deviceId };
  }

  /**
   * Import an existing single-store credential (the fork's hex/base64 blob) as
   * a new account, non-destructively: the caller keeps the original file. The
   * device id is taken from the caller (usually the fork's `identity.deviceMid`)
   * so the account's identity stays stable.
   */
  async importLegacy(label: string, legacyBlobPath: string, deviceId?: string): Promise<CreatedAccount> {
    if (!existsSync(legacyBlobPath)) throw new Error(`account store: no legacy store at ${legacyBlobPath}`);
    const raw = JSON.parse(readFileSync(legacyBlobPath, "utf8")) as { encrypted?: string };
    if (!raw.encrypted) throw new Error("account store: legacy store has no encrypted credential");
    const id = randomBytes(6).toString("hex");
    const dir = this.accountDir(id);
    ensureDir(dir);
    // Verify the blob decrypts under the current seed BEFORE writing it as ours.
    // Throws when the blob does not decrypt under the current seed.
    await decryptJson<StoredCredential>(raw.encrypted, this.seedOverride);
    atomicWriteFile(join(dir, "credentials.json"), JSON.stringify({ encrypted: raw.encrypted }));
    const dev = deviceId ?? uuid();
    atomicWriteFile(join(dir, "device.json"), JSON.stringify({ deviceId: dev }));
    atomicWriteFile(join(dir, "state.json"), JSON.stringify(this.defaultState()));
    const index = this.index();
    index.accounts.push({ id, label, enabled: true, solo: false, createdAt: this.now(), deviceId: dev });
    this.writeIndex(index);
    return { id, label, deviceId: dev };
  }

  deviceId(id: string): string {
    const dev = readJsonFile<{ deviceId: string }>(join(this.accountDir(id), "device.json"));
    if (!dev?.deviceId) throw new Error(`account store: account ${id} has no device id`);
    return dev.deviceId;
  }

  async saveCredential(id: string, credential: StoredCredential): Promise<void> {
    const dir = this.accountDir(id);
    const release = acquireLock(join(dir, ".lock"));
    try {
      const encrypted = await encryptJson(credential, this.seedOverride);
      atomicWriteFile(join(dir, "credentials.json"), JSON.stringify({ encrypted }));
      // Mirror a readable, non-secret session descriptor next to the encrypted
      // credential so operators can match `sessions/<name>.json` to the store.
      const entry = this.get(id);
      if (entry) {
        atomicWriteFile(join(dir, "session.json"), JSON.stringify({
          name: entry.label,
          accountId: id,
          deviceId: entry.deviceId,
          provider: credential.provider ?? "zai",
          updatedAt: this.now(),
        }, null, 2), 0o600);
      }
    } finally {
      release();
    }
  }

  /**
   * Scan `dir` for `<name>.json` session files and import each as an account
   * named after the file, skipping names that already exist. The file format
   * is the fork's credential blob or a plain `{ accessToken | jwt }` object;
   * a file that carries neither is skipped with a reason, never deleted.
   * Returns what happened so the caller can log it (no secrets in the report).
   */
  async importSessionsDir(dir: string): Promise<{ imported: string[]; skipped: Array<{ file: string; reason: string }> }> {
    const imported: string[] = [];
    const skipped: Array<{ file: string; reason: string }> = [];
    if (!existsSync(dir)) return { imported, skipped };
    const { readdirSync } = await import("node:fs");
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".json")) continue;
      const label = name.slice(0, -".json".length);
      if (!validAccountName(label)) {
        skipped.push({ file: name, reason: "name must be a-z, 0-9 and _ only" });
        continue;
      }
      if (this.list().some((a) => a.label === label)) {
        skipped.push({ file: name, reason: "account already exists" });
        continue;
      }
      let credential: StoredCredential;
      try {
        credential = await readSessionFile(join(dir, name), this.seedOverride);
      } catch (err) {
        skipped.push({ file: name, reason: (err as Error).message });
        continue;
      }
      const created = this.create(label);
      await this.saveCredential(created.id, credential);
      imported.push(label);
    }
    return { imported, skipped };
  }

  async loadCredential(id: string): Promise<StoredCredential | null> {
    const file = join(this.accountDir(id), "credentials.json");
    const raw = readJsonFile<{ encrypted?: string }>(file);
    if (!raw?.encrypted) return null;
    try {
      return await decryptJson<StoredCredential>(raw.encrypted, this.seedOverride);
    } catch {
      return null;
    }
  }

  state(id: string): AccountState {
    return readJsonFile<AccountState>(join(this.accountDir(id), "state.json")) ?? this.defaultState();
  }

  saveState(id: string, state: AccountState): void {
    atomicWriteFile(join(this.accountDir(id), "state.json"), JSON.stringify(state));
  }

  /** Set (or clear) an account's own SOCKS5 egress. */
  setSocks5(id: string, socks5: string | undefined): void {
    const index = this.index();
    const entry = index.accounts.find((a) => a.id === id);
    if (!entry) throw new Error(`account store: no account ${id}`);
    if (socks5) entry.socks5 = socks5;
    else delete entry.socks5;
    this.writeIndex(index);
  }

  /** Change an account's dispatch preference (higher wins when credit is unknown). */
  setPriority(id: string, priority: number): void {
    const index = this.index();
    const entry = index.accounts.find((a) => a.id === id);
    if (!entry) throw new Error(`account store: no account ${id}`);
    entry.priority = priority;
    this.writeIndex(index);
  }

  setEnabled(id: string, enabled: boolean): void {
    const index = this.index();
    const entry = index.accounts.find((a) => a.id === id);
    if (!entry) throw new Error(`account store: no account ${id}`);
    entry.enabled = enabled;
    this.writeIndex(index);
  }

  setSolo(id: string | null): void {
    const index = this.index();
    for (const a of index.accounts) a.solo = a.id === id;
    this.writeIndex(index);
  }

  rename(id: string, label: string): void {
    const index = this.index();
    const entry = index.accounts.find((a) => a.id === id);
    if (!entry) throw new Error(`account store: no account ${id}`);
    entry.label = label;
    this.writeIndex(index);
  }

  /**
   * Remove an account and wipe its directory. The files are overwritten with
   * random bytes before unlink where possible (best effort on SSDs).
   */
  remove(id: string): void {
    const dir = this.accountDir(id);
    if (existsSync(dir)) {
      for (const name of ["credentials.json", "device.json", "state.json"]) {
        const p = join(dir, name);
        if (existsSync(p)) {
          try {
            atomicWriteFile(p, randomBytes(256));
          } catch { /* ignore */ }
          try { unlinkSync(p); } catch { /* ignore */ }
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
    const index = this.index();
    index.accounts = index.accounts.filter((a) => a.id !== id);
    this.writeIndex(index);
  }

  private defaultState(): AccountState {
    return { state: "active", reason: "new", changedAt: this.now(), failures: 0, totalRequests: 0 };
  }
}
