# Releasing the desktop app

GitHub Releases inherit repo visibility: in a public repo, release assets (the DMG) are
public too. Only ever attach `--plain` builds.

## Build

`build-dmg.sh` packages whatever is already staged in `electron/vendor/` — it does
**not** run `scripts/vendor.mjs`. After changing backend dependencies, re-stage them
first, or the DMG ships the previous dependency tree:

```bash
node scripts/vendor.mjs --only deps --force   # only needed after a dependency change
```

The `--force` matters: `stageDeps()` skips itself when the `.theratrack-deps-ok`
marker exists, so a plain run says "already installed" and changes nothing.

```bash
./scripts/build-dmg.sh            # pilot build — seeds keys from backend/.env, DO NOT publish
./scripts/build-dmg.sh --plain    # plain build — no keys baked in, safe to publish
```

Bump `version` in [electron/package.json](electron/package.json) before rebuilding,
otherwise the new DMG overwrites the old one in `dist-electron/`.

A published release must use `--plain`. Pilot builds (with keys baked into the bundle) are
only for handing a DMG directly to a small group of trusted testers — never attach one to a
GitHub Release.

## Cut a release

1. Bump version in [electron/package.json](electron/package.json) (and
   [frontend/package.json](frontend/package.json) if kept in sync).
2. Build plain (re-staging deps first if they changed):
   ```bash
   node scripts/vendor.mjs --only deps --force
   ./scripts/build-dmg.sh --plain
   ```
3. Commit, tag, push:
   ```bash
   git add electron/package.json
   git commit -m "chore: bump version to X.Y.Z"
   git tag vX.Y.Z
   git push origin main --tags
   ```
4. Create the release with the DMG attached:
   ```bash
   gh release create vX.Y.Z dist-electron/TheraTrack-X.Y.Z-arm64.dmg \
     --title "TheraTrack X.Y.Z" \
     --notes "..."
   ```

## Versioning multiple builds locally

electron-builder names the DMG after `version` in `electron/package.json`
(`TheraTrack-<version>-arm64.dmg`), so bumping the version before each build keeps old and new
artifacts from overwriting each other in `dist-electron/`.
