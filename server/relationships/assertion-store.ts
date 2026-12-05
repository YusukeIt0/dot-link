import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { openArchive, sealArchive } from '../history/archive-crypto.ts';
import type { ArchiveKeyProvider } from '../history/archive-key.ts';

const ownerId = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.uuid();
const cleanText = (max: number) => z.string().trim().max(max).regex(/^[^\p{Cc}]*$/u);
const label = cleanText(120).min(1);
const description = cleanText(500);
const maxEntries = 128;
const maxSnapshotBytes = 1024 * 1024;
const header = z.object({format: z.literal(1), owner: ownerId.nullable(), revision: uuid, forgotAt: z.number().int().nonnegative(),
  snapshot: z.object({id: uuid, key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/)}).strict().nullable()}).strict()
  .refine(value => value.owner !== null || (value.snapshot === null && value.forgotAt === 0));
type Header = z.infer<typeof header>;
const item = z.object({id: uuid, version: uuid, label, description, target: z.unknown(),
  confirmedAt: z.number().int().nonnegative()}).strict();
export interface AssertionEntry<T> {
  id: string; version: string; label: string; description: string; target: T; confirmedAt: number;
}
export type AssertionChange<T> =
  | {action: 'save'; label: string; description: string; target: T}
  | {action: 'correct'; id: string; version: string; label: string; description: string; target: T}
  | {action: 'forget' | 'retire'; id: string; version: string};
export type AssertionView<T> = {revision: string; forgotAt: number; entries: AssertionEntry<T>[]};
interface Options<T> {
  namespace: string;
  validate: (value: unknown) => T;
  ownerStatus: (owner: string) => 'authorized' | 'unavailable' | 'revoked';
  now?: () => number;
}
type Material = {wrapped: string; key: Buffer};
type Row = {wrapped: string; sealed: Uint8Array};
const changed = () => new Error('ASSERTION_ACCESS_CHANGED');
const unavailable = () => new Error('ASSERTION_STORE_UNAVAILABLE');
const invalid = () => new Error('INVALID_ASSERTION');
const blank = (revision: string): Header => ({format: 1, owner: null, snapshot: null, revision, forgotAt: 0});

function encrypt(key: Buffer, aad: string, value: unknown, max: number) {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  try {
    if (bytes.length > max) throw invalid();
    return sealArchive(key, aad, bytes);
  } finally { bytes.fill(0); }
}

function decrypt(key: Buffer, aad: string, value: Uint8Array) {
  const plain = openArchive(key, aad, value);
  try { return JSON.parse(plain.toString('utf8')) as unknown; }
  finally { plain.fill(0); }
}

/** One source's opted-in owner assertions. The authenticated authority holds
 * only the current snapshot key. Restoring retired data files cannot revive
 * their contents. A full restore of the authority and its keys is separate. */
export class AssertionStore<T> {
  private readonly dir: string;
  private readonly aad: string;
  private readonly db: DatabaseSync;
  private readonly provider: ArchiveKeyProvider;
  private readonly options: Options<T>;
  private readonly firstRevision = randomUUID();
  private material?: Material;
  private closed = false;
  private inTransaction = false;

  constructor(directory: string, keyProvider: ArchiveKeyProvider, options: Options<T>) {
    if (!/^[a-z][a-zA-Z0-9._-]{0,63}$/.test(options.namespace)) throw invalid();
    this.options = options;
    this.provider = keyProvider;
    this.aad = 'dot-link:owner-assertions:v1:' + options.namespace;
    this.dir = join(directory, options.namespace);
    mkdirSync(this.dir, {recursive: true, mode: 0o700});
    if (!lstatSync(this.dir).isDirectory()) throw unavailable();
    chmodSync(this.dir, 0o700);
    const path = join(this.dir, 'authority.sqlite');
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      const info = lstatSync(path + suffix, {throwIfNoEntry: false});
      if (info && (!info.isFile() || info.nlink !== 1)) throw unavailable();
    }
    const fd = openSync(path, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR, 0o600);
    closeSync(fd);
    chmodSync(path, 0o600);
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;' +
        'CREATE TABLE IF NOT EXISTS authority (id INTEGER PRIMARY KEY CHECK(id=1), wrapped TEXT NOT NULL, sealed BLOB NOT NULL) STRICT');
    } catch (error) { this.db.close(); throw error; }
  }

  private transaction<R>(action: () => R, begin = 'BEGIN IMMEDIATE'): R {
    // A proposed link to an existing assertion rechecks that assertion inside
    // its own final write. Its read must see the same protected snapshot.
    if (this.inTransaction && begin === 'BEGIN') return action();
    this.db.exec(begin);
    this.inTransaction = true;
    try { const value = action(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
    finally { this.inTransaction = false; }
  }

  private row() {
    if (this.closed) throw unavailable();
    return this.db.prepare('SELECT wrapped, sealed FROM authority WHERE id=1').get() as Row | undefined;
  }

  private async unlock() {
    const row = this.row();
    if (!row || this.material?.wrapped === row.wrapped) return;
    const key = await this.provider.open(row.wrapped);
    try {
      if (key.length !== 32 || this.row()?.wrapped !== row.wrapped) throw unavailable();
      this.decode(row, key);
      this.material?.key.fill(0);
      this.material = {key: Buffer.from(key), wrapped: row.wrapped};
    } finally { key.fill(0); }
  }

  private decode(row: Row, key: Buffer) {
    if (row.sealed.length > 2048) throw unavailable();
    return header.parse(decrypt(key, this.aad + ':authority', row.sealed));
  }

  private current(): Header {
    const row = this.row();
    if (!row) return blank(this.firstRevision);
    if (!this.material || this.material.wrapped !== row.wrapped) throw unavailable();
    return this.decode(row, this.material.key);
  }

  private authorized(owner: string) {
    return ownerId.safeParse(owner).success && this.options.ownerStatus(owner) === 'authorized';
  }

  private check(owner: string, state: Header) {
    if (!this.authorized(owner) || (state.owner && state.owner !== owner)) throw changed();
  }

  private file(id: string) { return join(this.dir, 'snapshot-' + id + '.bin'); }

  private read(state: Header): AssertionEntry<T>[] {
    if (!state.snapshot) return [];
    const {id, key} = state.snapshot;
    const fd = openSync(this.file(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.from(key, 'base64');
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > maxSnapshotBytes + 29) throw unavailable();
      const raw = decrypt(bytes, this.aad + ':snapshot:' + id, readFileSync(fd));
      const values = z.array(item).min(1).max(maxEntries).parse(raw);
      if (new Set(values.map(entry => entry.id)).size !== values.length) throw unavailable();
      return values.map(entry => ({...entry, target: this.options.validate(entry.target)}));
    } finally { bytes.fill(0); closeSync(fd); }
  }

  private persist(value: Header, material: Material) {
    const sealed = encrypt(material.key, this.aad + ':authority', value, 1500);
    const result = this.db.prepare('INSERT INTO authority VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET sealed=excluded.sealed WHERE wrapped=excluded.wrapped')
      .run(material.wrapped, sealed);
    if (result.changes !== 1) throw changed();
  }

  private snapshot(values: AssertionEntry<T>[]): NonNullable<Header['snapshot']> {
    const id = randomUUID(), key = randomBytes(32);
    try {
      const sealed = encrypt(key, this.aad + ':snapshot:' + id, values, maxSnapshotBytes);
      const fd = openSync(this.file(id), 'wx', 0o600);
      try { writeFileSync(fd, sealed); fsyncSync(fd); } finally { closeSync(fd); }
      // Make the immutable file durable before committing the pointer to it.
      const directory = openSync(this.dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(directory); } finally { closeSync(directory); }
      return {id, key: key.toString('base64')};
    } finally { key.fill(0); }
  }

  /** Called with the authority writer lock. Readers keep their SQLite read
   * transaction until they finish decrypting the matching snapshot. */
  private collect(state: Header) {
    for (const name of readdirSync(this.dir)) {
      if (/^snapshot-[a-f0-9-]{36}\.bin$/.test(name) && name !== 'snapshot-' + state.snapshot?.id + '.bin')
        unlinkSync(join(this.dir, name));
    }
  }

  async maintain() {
    await this.unlock();
    this.transaction(() => {
      const state = this.current();
      if (state.owner && this.options.ownerStatus(state.owner) === 'revoked') {
        this.persist(blank(randomUUID()), this.material!);
      }
    });
    // The retired key has already been removed even if cleanup is interrupted.
    this.transaction(() => this.collect(this.current()));
  }

  async revoke(owner: string) {
    await this.unlock();
    this.transaction(() => {
      if (this.current().owner === owner) this.persist(blank(randomUUID()), this.material!);
    });
    this.transaction(() => this.collect(this.current()));
  }

  activeOwner(): string | undefined {
    try { const owner = this.current().owner; if (owner && this.authorized(owner)) return owner; }
    catch { /* Missing or inaccessible authority cannot start a read. */ }
  }

  /** Read the already-unlocked owner snapshot without doing maintenance. */
  view(owner: string): AssertionView<T> {
    return this.transaction(() => {
      const state = this.current();
      this.check(owner, state);
      const entries = this.read(state);
      this.check(owner, state);
      return {revision: state.revision, forgotAt: state.forgotAt, entries};
    }, 'BEGIN');
  }

  entries(owner: string) { return this.view(owner).entries; }

  async state(owner: string) {
    if (!this.authorized(owner)) throw changed();
    await this.maintain();
    return this.view(owner);
  }

  async change(owner: string, revision: string, update: AssertionChange<T>, stillAllowed: () => boolean = () => true) {
    if (!this.authorized(owner) || !stillAllowed()) throw changed();
    await this.unlock();
    const before = this.current();
    this.check(owner, before);
    if (before.revision !== revision || !stillAllowed()) throw changed();
    let prepared: Material | undefined;
    if (!this.row()) {
      if (update.action !== 'save') throw changed();
      prepared = await this.provider.create();
    }
    try {
      const result = this.transaction(() => {
        const material = this.row() ? this.material : prepared;
        if (!material || material.key.length !== 32) throw changed();
        const state = this.current();
        this.check(owner, state);
        if (state.revision !== revision || !stillAllowed()) throw changed();
        const entries = this.read(state);
        const index = update.action === 'save' ? entries.length :
          entries.findIndex(entry => entry.id === update.id && entry.version === update.version);
        if (index < 0) throw changed();
        if (update.action === 'save' || update.action === 'correct') {
          if (index === maxEntries) throw new Error('ASSERTION_LIMIT');
          const target = this.options.validate(update.target);
          const encoded = JSON.stringify(target);
          if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > 4096) throw invalid();
          entries[index] = {id: update.action === 'correct' ? update.id : randomUUID(), version: randomUUID(),
            label: label.parse(update.label), description: description.parse(update.description), target,
            confirmedAt: (this.options.now ?? Date.now)()};
        } else entries.splice(index, 1);
        const next = {...blank(randomUUID()), owner,
          forgotAt: update.action === 'forget' ? Math.max(state.forgotAt, (this.options.now ?? Date.now)()) : state.forgotAt};
        if (entries.length) next.snapshot = this.snapshot(entries);
        this.check(owner, state);
        if (!stillAllowed()) throw changed();
        this.persist(next, material);
        return {revision: next.revision, forgotAt: next.forgotAt, entries};
      });
      if (prepared) {
        this.material?.key.fill(0);
        this.material = {wrapped: prepared.wrapped, key: Buffer.from(prepared.key)};
      }
      return result;
    } finally {
      prepared?.key.fill(0);
      try { this.transaction(() => this.collect(this.current())); }
      catch { /* The next maintenance pass retries after a committed change or rollback. */ }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.material?.key.fill(0);
    this.material = undefined;
    this.db.close();
  }
}
