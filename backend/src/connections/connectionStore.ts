import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type SavedConnectionDialect = 'postgres' | 'sqlserver';

/** One saved connection's editable values (port stays a string, as in the form). */
export interface SavedConnectionValue {
  dialect: SavedConnectionDialect;
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
  schema: string;
}

/** One connection saved for reuse, as stored on disk and shared with the UI. */
export interface SavedConnection {
  name: string;
  value: SavedConnectionValue;
}

/** The storage the connection endpoints read and write. */
export interface ConnectionStore {
  list(): Promise<SavedConnection[]>;
  save(connections: SavedConnection[]): Promise<void>;
}

/**
 * The default file: `data/connections.json` at the repository root - or, in
 * the packaged exe, next to the executable (the embedded snapshot cannot be
 * written to, and the file must survive an exe update).
 */
export function defaultConnectionsFile(): string {
  const packaged = (process as NodeJS.Process & { pkg?: unknown }).pkg !== undefined;
  const base = packaged ? path.dirname(process.execPath) : path.resolve(__dirname, '../../..');
  return path.join(base, 'data', 'connections.json');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export type ConnectionsValidation =
  | { ok: true; connections: SavedConnection[] }
  | { ok: false; error: string };

/** Validates a `{ connections: [...] }` body (and the file written from it). */
export function validateSavedConnections(input: unknown): ConnectionsValidation {
  const record = asRecord(input);
  if (record === undefined) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const list = record.connections;
  if (!Array.isArray(list)) {
    return { ok: false, error: 'connections must be an array' };
  }
  if (list.length > 500) {
    return { ok: false, error: 'connections must contain at most 500 entries' };
  }

  const names = new Set<string>();
  const connections: SavedConnection[] = [];
  for (const [index, item] of list.entries()) {
    const entry = asRecord(item);
    if (entry === undefined) {
      return { ok: false, error: `connections[${index}] must be an object` };
    }
    const { name, value } = entry;
    if (typeof name !== 'string' || name.trim() === '') {
      return { ok: false, error: `connections[${index}].name is required` };
    }
    const cleanName = name.trim();
    if (names.has(cleanName)) {
      return { ok: false, error: `connections[${index}].name "${cleanName}" is duplicated` };
    }
    names.add(cleanName);

    const fields = asRecord(value);
    if (fields === undefined) {
      return { ok: false, error: `connections[${index}].value must be an object` };
    }
    if (fields.dialect !== 'postgres' && fields.dialect !== 'sqlserver') {
      return { ok: false, error: `connections[${index}].value.dialect is invalid` };
    }
    for (const key of ['host', 'port', 'database', 'user', 'password'] as const) {
      if (typeof fields[key] !== 'string') {
        return { ok: false, error: `connections[${index}].value.${key} must be a string` };
      }
    }
    if (fields.schema !== undefined && typeof fields.schema !== 'string') {
      return { ok: false, error: `connections[${index}].value.schema must be a string` };
    }
    connections.push({
      name: cleanName,
      value: {
        dialect: fields.dialect,
        host: fields.host as string,
        port: fields.port as string,
        database: fields.database as string,
        user: fields.user as string,
        password: fields.password as string,
        schema: typeof fields.schema === 'string' ? fields.schema : '',
      },
    });
  }
  return { ok: true, connections };
}

/**
 * Saved connections in one JSON file on this machine - independent of the
 * browser origin (and so of the port the app is served on). Writes go through
 * a single queue and land via a temporary file plus rename, so two quick
 * saves cannot leave half a file behind. The file holds credentials, so it is
 * git-ignored and created with owner-only permissions where the OS honors it.
 */
export class FileConnectionStore implements ConnectionStore {
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async list(): Promise<SavedConnection[]> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('Saved connections file is not valid JSON');
    }
    const validated = validateSavedConnections(parsed);
    if (!validated.ok) {
      throw new Error(`Saved connections file is invalid: ${validated.error}`);
    }
    return validated.connections;
  }

  async save(connections: SavedConnection[]): Promise<void> {
    const payload = `${JSON.stringify({ connections }, null, 2)}\n`;
    this.writes = this.writes
      .catch(() => undefined)
      .then(async () => {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const temporary = `${this.filePath}.${process.pid}.tmp`;
        await writeFile(temporary, payload, { encoding: 'utf8', mode: 0o600 });
        await rename(temporary, this.filePath);
      });
    return this.writes;
  }
}
