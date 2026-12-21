import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateVaultKey, wrapVaultKey } from '../src/crypto.js';
import { FutoClient } from '../src/client.js';
import type { Vault as VaultType } from '../src/vault.js';

// In-memory stand-in for the sync server that enforces the real version guard:
// an update must send the NEW version (current + 1), a delete the CURRENT one.

const PASSWORD = 'test-password';
interface Obj { id: string; version: number; change_seq: number; deleted: boolean; blob_key: string }

const objects = new Map<string, Obj>();
const blobs = new Map<string, Buffer>();
const keyMaterial = wrapVaultKey(PASSWORD, generateVaultKey());
let seq = 0;
let server: Server;
let serverUrl: string;
let cacheDir: string;
let Vault: typeof VaultType;

function store(id: string, version: number, body: Buffer): Obj {
  const blob_key = `blob-${++seq}`;
  blobs.set(blob_key, body);
  const obj = { id, version, change_seq: seq, deleted: false, blob_key };
  objects.set(id, obj);
  return obj;
}

before(async () => {
  // The cache path is resolved when vault.js is loaded, so redirect it first.
  cacheDir = await mkdtemp(path.join(tmpdir(), 'futo-notes-mcp-test-'));
  process.env.XDG_CACHE_HOME = cacheDir;
  process.env.LOCALAPPDATA = cacheDir;
  process.env.HOME = cacheDir;
  ({ Vault } = await import('../src/vault.js'));

  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, 'http://localhost');
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const parts = url.pathname.split('/').slice(2); // drop '' and 'api'
    const version = Number(url.searchParams.get('version'));

    if (parts[0] === 'auth') return json(200, { token: 't' });
    if (parts[0] === 'blobs') return void res.end(blobs.get(parts[1]));
    if (parts.length === 1) return json(200, { collection: { id: 'c' } });
    if (parts[2] === 'key') return json(200, { key: keyMaterial });
    if (parts[2] === 'objects' && req.method === 'GET') {
      const since = Number(url.searchParams.get('sinceVersion'));
      return json(200, { objects: [...objects.values()].filter((o) => o.change_seq > since) });
    }
    if (req.method === 'POST') return json(201, { object: store(`o-${seq + 1}`, 1, body) });

    const current = objects.get(parts[3])!;
    const expected = req.method === 'PUT' ? current.version + 1 : current.version;
    if (version !== expected) return json(409, { error: 'version conflict', currentVersion: current.version });
    if (req.method === 'PUT') return json(200, { object: store(current.id, version, body) });
    current.deleted = true;
    current.change_seq = ++seq;
    return json(200, { object: current });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(cacheDir, { recursive: true, force: true });
});

async function open(): Promise<VaultType> {
  const vault = new Vault({ serverUrl, password: PASSWORD });
  await vault.connect();
  return vault;
}

test('a note can be created, updated repeatedly and deleted', async () => {
  const vault = await open();
  assert.equal(await vault.write('Work/A.md', 'one'), 'created');
  assert.equal(await vault.write('Work/A.md', 'two'), 'updated');
  assert.equal(await vault.write('Work/A.md', 'three'), 'updated');
  assert.equal(await vault.read('Work/A.md'), 'three');
  await vault.delete('Work/A.md');
  assert.deepEqual(await vault.list(), []);
});

test('an update is rejected when another client changed the note after the sync', async (t) => {
  const vault = await open();
  await vault.write('Work/B.md', 'one');
  const update = FutoClient.prototype.updateNoteObject;
  t.mock.method(FutoClient.prototype, 'updateNoteObject', function (
    this: FutoClient, ...args: Parameters<typeof update>
  ) {
    // Another client wins the race between our sync and our write.
    const current = objects.get(args[1])!;
    store(current.id, current.version + 1, blobs.get(current.blob_key)!);
    return update.apply(this, args);
  });
  await assert.rejects(vault.write('Work/B.md', 'two'), /Version conflict/);
  assert.equal(await vault.read('Work/B.md'), 'one');
});
