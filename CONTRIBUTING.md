# Contributing

This repository contains the source for two Cloudflare Workers and a Samsung Tizen camera viewer. Keep changes focused, preserve the separate service entrypoints, and document what was actually verified.

## Project map

| Path | Purpose |
| --- | --- |
| worker/index.js | Google Home and SmartThings Worker source. |
| tv-worker/index.js | Standalone TV Worker source. |
| tv-app/ | Tizen TV app, player, pairing screen, and diagnostics. |
| wrangler.jsonc | Deployment settings for realme-camera-bridge. |
| wrangler.tv.jsonc | Deployment settings for realme-camera-tv. |
| scripts/build.sh | Builds the main Worker artifact. |
| scripts/package-tv-app.sh | Packages the Tizen app. |
| scripts/deploy-cloudflare.py | Deploys the Worker selected by its Wrangler config. |
| ARCHITECTURE.md | Service design and verified behavior. |
| REFERENCES.md | Platform documentation and consoles. |

## Local workflow

The repository has no runtime npm dependencies. From the root directory:

~~~sh
npm run build
npm run validate
~~~

These commands check the local Worker artifact and syntax. They do not contact Google, SmartThings, Tuya, Cloudflare, or the TV.

Package the Tizen application with Tizen Studio and a Samsung TV certificate profile:

~~~sh
TIZEN_PROFILE="Your certificate profile" npm run package:tv
~~~

See tv-app/README.md for device setup and installation. Do not commit certificates, private keys, or generated signed packages.

## Branch and review workflow

Make changes on a feature branch, then open a pull request targeting main:

~~~sh
git switch main
git pull --ff-only
git switch -c fix/short-description
# make the change
git diff --check
npm run build
npm run validate
git add <reviewed-files>
git diff --cached
git commit -m "Describe the change"
git push -u origin fix/short-description
~~~

Do not include generated dist output or private configuration in a pull request.

## Cloudflare deployment

A GitHub push does not deploy Cloudflare. Deployment is an explicit operation using private credentials:

~~~sh
python3 scripts/deploy-cloudflare.py
~~~

This deploys the realme-camera-bridge configuration. To deploy the standalone TV Worker instead:

~~~sh
REALME_CAMERA_WRANGLER_CONFIG=wrangler.tv.jsonc python3 scripts/deploy-cloudflare.py
~~~

Check the selected config's name and main entrypoint before deploying. The bridge and TV app have separate source files and secret bindings.

Private configuration is read from local files under the adjacent work directory and ~/.config/realme-camera-bridge/. Keep these files mode 600. Never add credentials to GitHub, including Cloudflare API tokens, Tuya keys, camera identifiers, OAuth secrets, SmartThings PATs, pairing codes, TURN credentials, or signing certificates.

## Reporting behavior changes

Include the client (Google Home, SmartThings mobile, built-in TV viewer, or standalone Tizen app), camera model, TV model and firmware, local time and timezone, and whether the stream played, buffered, or went offline. Share only sanitized logs. State whether a change was built, deployed, and tested on the target screen.
