import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import { parseFile } from 'music-metadata';
import { sha256File, shardedPath } from './ingest/hash.ts';
import { canonicalTuneName, parseHymnNumber } from './ingest/normalize.ts';

type CsvRow = Record<string, string>;

interface HymnRow {
  number: string;
  title: string;
  tune: string;
  filename: string;
  verses: number | null;
  key: string | null;
}

interface Recording {
  filename: string;
  source: string;
  tune: string;
  verses: number | null;
  key: string | null;
  hymns: HymnRow[];
}

interface Plan {
  hymns: HymnRow[];
  recordings: Recording[];
  warnings: string[];
}

function readRows(data: string, required: string[], name: string): CsvRow[] {
  const rows = parse(data, {
    bom: true,
    columns: (columns: string[]) => {
      if (new Set(columns).size !== columns.length) throw new Error(`${name}: duplicate columns`);
      for (const column of required) {
        if (!columns.includes(column)) throw new Error(`${name}: missing column ${column}`);
      }
      return columns;
    },
    skip_empty_lines: true,
  }) as CsvRow[];
  return rows;
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

function verseCount(value: string, number: string): number | null {
  const text = value.trim();
  if (!text) return null;
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new Error(`Hymn ${number}: invalid recording_verses ${JSON.stringify(value)}`);
  }
  return Number(text);
}

export async function planImport(catalogPath: string, inventoryPath: string, collectionPath: string): Promise<Plan> {
  const [catalog, inventory, root] = await Promise.all([
    readFile(catalogPath, 'utf8'),
    readFile(inventoryPath, 'utf8'),
    realpath(collectionPath),
  ]);
  const hymns: HymnRow[] = readRows(
    catalog,
    ['Hymn Number', 'Title', 'Tune', 'Filename', 'recording_verses', 'recording_key'],
    catalogPath,
  ).map((row) => ({
    number: row['Hymn Number'].trim(),
    title: row.Title.trim(),
    tune: row.Tune.trim(),
    filename: row.Filename.trim(),
    verses: verseCount(row.recording_verses, row['Hymn Number']),
    key: row.recording_key.trim() || null,
  }));
  if (!hymns.length) throw new Error(`${catalogPath}: no hymns found`);
  const numbers = new Set<string>();
  const grouped = new Map<string, HymnRow[]>();
  for (const hymn of hymns) {
    if (!hymn.number || !hymn.title || !parseHymnNumber(hymn.number)) {
      throw new Error('Every hymn must have a number and title');
    }
    if (numbers.has(hymn.number)) throw new Error(`Duplicate hymn number: ${hymn.number}`);
    numbers.add(hymn.number);
    if (hymn.filename) {
      if (path.basename(hymn.filename) !== hymn.filename || path.extname(hymn.filename).toLowerCase() !== '.mp3') {
        throw new Error(`Hymn ${hymn.number}: invalid MP3 filename`);
      }
      const group = grouped.get(hymn.filename) ?? [];
      group.push(hymn);
      grouped.set(hymn.filename, group);
    }
  }
  const byFilename = new Map<string, CsvRow[]>();
  for (const row of readRows(inventory, ['filename', 'relative_path', 'tune'], inventoryPath)) {
    if (!grouped.has(row.filename)) continue;
    const entries = byFilename.get(row.filename) ?? [];
    entries.push(row);
    byFilename.set(row.filename, entries);
  }

  const warnings: string[] = [];
  const recordings: Recording[] = [];
  for (const [filename, linkedHymns] of grouped) {
    const verses = new Set(linkedHymns.map((h) => h.verses).filter((v) => v !== null));
    const keys = new Set(linkedHymns.map((h) => h.key).filter((v) => v !== null));
    if (verses.size > 1 || keys.size > 1) {
      throw new Error(`Conflicting recording details for ${filename}`);
    }
    const entries = byFilename.get(filename) ?? [];
    if (entries.length === 0) {
      warnings.push(`Not in inventory: ${filename} (hymns ${linkedHymns.map((h) => h.number).join(', ')})`);
      continue;
    }
    if (entries.length !== 1) throw new Error(`Ambiguous inventory filename: ${filename}`);
    const entry = entries[0];
    const candidate = path.resolve(root, entry.relative_path);
    if (!within(root, candidate) || path.basename(candidate) !== filename) {
      throw new Error(`Invalid inventory path for ${filename}: ${entry.relative_path}`);
    }
    let source: string;
    try {
      source = await realpath(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      warnings.push(`Missing file: ${entry.relative_path}`);
      continue;
    }
    if (!within(root, source) || !(await stat(source)).isFile()) {
      throw new Error(`Inventory path is outside the collection or not a file: ${entry.relative_path}`);
    }
    recordings.push({
      filename, source, tune: entry.tune.trim(),
      verses: [...verses][0] ?? null, key: [...keys][0] ?? null, hymns: linkedHymns,
    });
  }
  for (const hymn of hymns.filter((h) => !h.filename)) {
    warnings.push(`Hymn ${hymn.number}: no recording selected`);
  }
  return { hymns, recordings, warnings };
}

async function applyImport(plan: Plan): Promise<void> {
  const { db, MEDIA_ROOT, reindexHymn, transaction } = await import('./db/index.ts');
  const { lastId, resolveHymnal, resolveTune } = await import('./db/resolvers.ts');
  const hymnIds = new Map<string, number>();
  const warnings = [...plan.warnings];
  transaction(() => {
    const hymnalId = resolveHymnal('EH1982', 'The Hymnal 1982');
    for (const hymn of plan.hymns) {
      const existing = db.prepare(`
        SELECT h.id, h.title, t.name AS tune FROM hymns h
        LEFT JOIN tunes t ON t.id = h.primary_tune_id
        WHERE h.hymnal_id = ? AND h.number_raw = ?
      `).get(hymnalId, hymn.number) as { id: number; title: string; tune: string | null } | undefined;
      if (existing) {
        hymnIds.set(hymn.number, Number(existing.id));
        if (existing.title !== hymn.title || (hymn.tune && existing.tune !== canonicalTuneName(hymn.tune))) {
          warnings.push(`Hymn ${hymn.number}: existing title or tune differs; preserved`);
        }
        continue;
      }
      const number = parseHymnNumber(hymn.number)!;
      const tuneId = hymn.tune ? resolveTune(hymn.tune) : null;
      const id = lastId(db.prepare(`
        INSERT INTO hymns (hymnal_id, number_raw, number_sort, number_suffix, title, primary_tune_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(hymnalId, number.raw, number.sort, number.suffix, hymn.title, tuneId));
      reindexHymn(id);
      hymnIds.set(hymn.number, id);
    }
  });

  let added = 0;
  let linked = 0;
  for (const recording of plan.recordings) {
    const hash = await sha256File(recording.source);
    const existing = db.prepare(`
      SELECT id, storage_path, music_key, verse_count FROM tracks WHERE sha256 = ?
    `).get(hash) as { id: number; storage_path: string; music_key: string | null; verse_count: number | null } | undefined;
    let trackId: number;
    if (existing) {
      trackId = Number(existing.id);
      const stored = path.resolve(MEDIA_ROOT, existing.storage_path);
      if (!within(MEDIA_ROOT, stored) || (await sha256File(stored)) !== hash) {
        throw new Error(`Existing managed recording is missing or changed: ${existing.storage_path}`);
      }
      if ((recording.key && existing.music_key !== recording.key) ||
          (recording.verses !== null && existing.verse_count !== recording.verses)) {
        warnings.push(`${recording.filename}: existing recording key or verses differ; preserved`);
      }
    } else {
      const metadata = await parseFile(recording.source, { duration: true });
      const storagePath = shardedPath(hash, '.mp3');
      const destination = path.join(MEDIA_ROOT, storagePath);
      await mkdir(path.dirname(destination), { recursive: true });
      try {
        await copyFile(recording.source, destination, constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if ((await sha256File(destination)) !== hash) {
        throw new Error(`Managed file differs from source; not overwriting ${destination}`);
      }
      trackId = transaction(() => {
        const tuneId = recording.tune ? resolveTune(recording.tune) : null;
        return lastId(db.prepare(`
          INSERT INTO tracks
            (sha256, storage_path, original_filename, mime, duration_ms, bitrate,
             tune_id, music_key, verse_count, ingested_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          hash, storagePath, recording.filename, 'audio/mpeg',
          metadata.format.duration ? Math.round(metadata.format.duration * 1000) : null,
          metadata.format.bitrate ?? null, tuneId, recording.key, recording.verses,
          new Date().toISOString(),
        ));
      });
      added++;
    }
    transaction(() => {
      for (const hymn of recording.hymns) {
        const hymnId = hymnIds.get(hymn.number)!;
        const links = db.prepare('SELECT track_id FROM hymn_tracks WHERE hymn_id = ?').all(hymnId) as { track_id: number }[];
        if (links.some((link) => Number(link.track_id) === trackId)) continue;
        if (links.length) {
          warnings.push(`Hymn ${hymn.number}: already has a different recording; preserved`);
          continue;
        }
        db.prepare('INSERT INTO hymn_tracks (hymn_id, track_id, rank) VALUES (?, ?, 0)').run(hymnId, trackId);
        linked++;
      }
    });
  }
  console.log(`Imported ${plan.hymns.length} hymns; ${added} new recordings; ${linked} new hymn links.`);
  for (const warning of warnings) console.warn(`Warning: ${warning}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const positional = args.filter((arg) => arg !== '--apply');
  if (positional.length !== 3 || args.filter((arg) => arg === '--apply').length > 1) {
    throw new Error('Usage: npm run import:hymnal -- <hymns.csv> <inventory.csv> <collection-directory> [--apply]');
  }
  const plan = await planImport(positional[0], positional[1], positional[2]);
  console.log(`Found ${plan.hymns.length} hymns and ${plan.recordings.length} available selected recordings.`);
  if (apply) {
    await applyImport(plan);
  } else {
    for (const warning of plan.warnings) console.warn(`Warning: ${warning}`);
    console.log('Dry run only; add --apply to import.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
