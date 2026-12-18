# Repository Rules

## Scope and design
- Keep extension-host logic in `src/`, static webview/browser assets in `media/`, and tests in `test/`.
- Preserve the existing TypeScript style and supported VS Code API range in `package.json`.
- Keep local media processing local. Never log, commit, or include camera credentials in reports or test fixtures.
- Do not bundle FFmpeg or MediaMTX binaries in the VSIX; they are provisioned separately.

## Changes and tests
- Run `npm run preflight` before considering a code change complete.
- Add or update focused tests for changed behavior. The preflight suite is a fast smoke suite, not a substitute for camera, codec, or hardware integration tests.
- Run `node test/live-e2e.js` only when FFmpeg and the included test MediaMTX executable are available; clearly label hardware-specific checks that were not run.
- Update `FEATURES.md` and user-facing documentation when supported formats, commands, dependencies, limitations, or workflows change.

## Release gate
- Publishing must pass `npm run preflight`.
- Verify the VSIX contents with `npx vsce ls`; do not include `node_modules/`, test fixtures, generated archives, or machine-specific binaries.
- Resolve VSCE manifest warnings and review `npm audit` findings. Identify whether advisories affect shipped code or development tooling.
- Do not publish or create a release unless the user explicitly requests it.
