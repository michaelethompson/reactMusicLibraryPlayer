# Music library player

## Import a reviewed hymnal

With Node.js 24 or newer, run `npm install` once. The importer accepts the
reviewed hymn CSV, its MP3 inventory CSV, and the collection root. From this
repository, for a sibling `SmallChurchMusic` directory:

```sh
npm run import:hymnal -- ../SmallChurchMusic/hymns.csv ../SmallChurchMusic/hymn-mp3-inventory.csv ../SmallChurchMusic
```

This is a dry run: it checks the input and reports missing selections without
changing the database or audio. Add `--apply` to import:

```sh
npm run import:hymnal -- ../SmallChurchMusic/hymns.csv ../SmallChurchMusic/hymn-mp3-inventory.csv ../SmallChurchMusic --apply
```

The importer creates the `EH1982` hymnal and links its hymn numbers to shared
recordings. It copies selected MP3s into managed media storage, deduplicating by
the SHA-256 of the entire file. Originals and their tags are never changed.
Recording tune comes from the inventory; key and verse count come from the
reviewed hymn CSV. Missing recordings are reported and their hymns remain
visible without audio.

The import can be repeated. Existing hymn and recording details are preserved;
disagreements and existing different recording links are reported for manual
review. Correct the CSV or file locations and rerun to fill missing links.
Invalid CSV, conflicting metadata, inaccessible files, and copy errors stop
the import; completed entries remain in place and the command can be rerun.

By default the database and managed files are in `server/db` and
`server/media`. Set `DATA_DIR` before running both the importer and app to use
a different persistent location. The included Docker Compose configuration
mounts those default directories into the container. Back up the database and
media together; stop the app before copying the SQLite database and its
associated WAL files.

Run `npm run dev` for local development, or `npm run build` followed by
`npm start` for the built app. Run `npm run test:import` to check the importer.
