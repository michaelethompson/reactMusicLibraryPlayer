import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { planImport } from './import-hymnal.ts';

const temporary = await mkdtemp(path.join(os.tmpdir(), 'hymnal-import-'));
after(() => rm(temporary, { recursive: true, force: true }));

// Generated silence, not a recording from the user's collection.
const silence = Buffer.from(
  'SUQzBAAAAAAAIlRTU0UAAAAOAAADTGF2ZjYzLjEuMTAyAAAAAAAAAAAAAAD/4yjEAAAAA0gAAAAATEFNRVVVVUxBTUU0LjBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/4yjEfAAAA0gAAAAAVVVVVVVVVUxBTUU0LjBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/4yjEfAAAA0gAAAAAVVVVVVVVVUxBTUU0LjBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/4yjEfAAAA0gAAAAAVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU=',
  'base64',
);
const catalogHeader = 'Hymn Number,Title,Tune,Filename,recording_verses,recording_key\n';
const inventoryHeader = 'filename,relative_path,tune\n';

test('imports shared audio once, reports missing files and preserves edits on rerun', async () => {
  const directory = path.join(temporary, 'collection');
  const data = path.join(temporary, 'data');
  await mkdir(path.join(directory, 'A'), { recursive: true });
  const audio = path.join(directory, 'A', 'shared.mp3');
  await writeFile(audio, silence);
  const catalog = path.join(directory, 'hymns.csv');
  const inventory = path.join(directory, 'inventory.csv');
  await writeFile(catalog, `${catalogHeader}1,"First, hymn",Tune,shared.mp3,4,G\n2,Second,Tune,shared.mp3,4,G\n3,Missing,Tune,lost.mp3,,\n4,No file,Tune,,,\n`);
  await writeFile(inventory, `${inventoryHeader}shared.mp3,A/shared.mp3,Tune\n`);
  const args = ['--import', 'tsx', 'server/import-hymnal.ts', catalog, inventory, directory, '--apply'];
  const options = { cwd: process.cwd(), env: { ...process.env, DATA_DIR: data }, encoding: 'utf8' as const };
  const first = execFileSync(process.execPath, args, options);
  assert.match(first, /4 hymns; 1 new recordings; 2 new hymn links/);
  const db = new DatabaseSync(path.join(data, 'db', 'library.db'));
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM hymn_tracks').get() as { n: number }).n, 2);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM tracks').get() as { n: number }).n, 1);
  assert.deepEqual(
    { ...db.prepare('SELECT music_key, verse_count FROM tracks').get() },
    { music_key: 'G', verse_count: 4 },
  );
  db.prepare("UPDATE hymns SET title = 'User edit' WHERE number_raw = '1'").run();
  db.prepare("UPDATE tracks SET music_key = 'F'").run();
  db.close();
  const second = execFileSync(process.execPath, args, options);
  assert.match(second, /0 new recordings; 0 new hymn links/);
  const reopened = new DatabaseSync(path.join(data, 'db', 'library.db'));
  assert.equal((reopened.prepare("SELECT title FROM hymns WHERE number_raw = '1'").get() as { title: string }).title, 'User edit');
  assert.equal((reopened.prepare('SELECT music_key FROM tracks').get() as { music_key: string }).music_key, 'F');
  assert.equal((reopened.prepare('SELECT COUNT(*) AS n FROM hymn_tracks').get() as { n: number }).n, 2);
  reopened.close();
  assert.deepEqual(await readFile(audio), silence);
});

test('rejects conflicting metadata and paths outside the collection', async () => {
  const directory = path.join(temporary, 'invalid');
  await mkdir(directory);
  const catalog = path.join(directory, 'hymns.csv');
  const inventory = path.join(directory, 'inventory.csv');
  await writeFile(catalog, `${catalogHeader}1,First,Tune,shared.mp3,4,G\n2,Second,Tune,shared.mp3,3,G\n`);
  await writeFile(inventory, `${inventoryHeader}shared.mp3,shared.mp3,Tune\n`);
  await assert.rejects(planImport(catalog, inventory, directory), /Conflicting recording details/);
  await writeFile(catalog, `${catalogHeader}1,First,Tune,shared.mp3,4,G\n`);
  await writeFile(inventory, `${inventoryHeader}shared.mp3,../shared.mp3,Tune\n`);
  await assert.rejects(planImport(catalog, inventory, directory), /Invalid inventory path/);
  await writeFile(inventory, `${inventoryHeader}shared.mp3,shared.mp3,Tune\n`);
  await symlink(path.join(temporary, 'collection', 'A', 'shared.mp3'), path.join(directory, 'shared.mp3'));
  await assert.rejects(planImport(catalog, inventory, directory), /outside the collection/);
});
