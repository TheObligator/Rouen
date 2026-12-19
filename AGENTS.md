## Auto-ship builds on `obligator`

After completing verified code changes in `/Users/obligator/Rouen` on the `obligator` branch, automatically finish and push the test build without asking first:

1. **Bump version & changelog** (skip for docs-only changes per `CLAUDE.md` / `dev/release.md`):
   - Increment `package.json`'s `X.Y.Z-tN` version to the next `-t(N+1)`.
   - Add a matching top entry to `CHANGELOG.md`.
2. **Keep the separate Rouen Playback companion in sync** whenever Android player/playback code changes (`android/app/src/main/java/app/rouen/android/**`):
   - Compute the new `versionCode` via `python3 -B .github/scripts/android_release.py version`.
   - Update `PlaybackSetup.needsResumeUpdate` in `android/app/src/main/java/app/rouen/android/PlaybackSetup.kt` to `< <newVersionCode>L`, update `UpdatePlaybackTest.kt`, and update the companion threshold note in `dev/design/android-app.md`.
3. **Verify before committing** (never `--no-verify`):
   - Run `npm run gates`, `python3 -B .github/scripts/test_android_release.py`, `python3 -B tools/deploy/test_update.py`, and the relevant Node tests (or `npm run test:fast` / `npm run check`).
   - When Android code changed, run `ANDROID_HOME="$HOME/Library/Android/sdk" ./gradlew :app:testReleaseUnitTest :player:compileReleaseKotlin -ProuenVersionName="<ver>" -ProuenVersionCode="<code>"` in `android/`.
4. **Commit & push to `origin/obligator`** in one commit (never push to `upstream`, `main`, or `dev`), then confirm via `gh run list --repo TheObligator/Rouen --branch obligator --limit 4` that the `Rouen server` and/or `Rouen Android` workflows started.
5. **Dual-container note:** When server playback code (`lib/phone/*`, `lib/playback/*`, `lib/squeeze/*`) changed, remind the user that `rouen-playback` stays pinned across app deployments and should be updated/restarted when listening is idle.
