# Release preparation

Use Node 22.12+ and pnpm on macOS or Linux with npm and zip available. Run `pnpm install --frozen-lockfile`, `pnpm run typecheck`, `pnpm test` and `pnpm test:e2e` with Chrome for Testing. Run `pnpm run package:release`. This writes local files only.

- `release/agent-tabs-VERSION.tgz` contains the CLI, unpacked extension, skill and package documentation. Install it into a temporary prefix with `npm install --prefix <empty-directory> <archive>`. Run the installed `agent-tabs install --t3` and verify `agent-tabs extension-path`. Check registry ownership and authenticate the intended publisher before any release.
- `release/agent-tabs-VERSION-chrome.zip` has the MV3 manifest at the root. It omits the development key. Check it with `unzip -t`. Verify both artifacts with `cd release && shasum -a 256 -c SHA256SUMS`.

## First store submission

After publisher approval, [upload a draft and inspect its public key](https://developer.chrome.com/docs/extensions/reference/manifest/key). Compare the dashboard item ID to the extension ID accepted by the daemon. For private staging, set `AGENT_TABS_EXTENSION_IDS` to the verified store ID on the Chrome machine before starting the daemon. Never accept arbitrary extension origins. Before publishing the server, add the verified store ID to the trusted IDs, preserve the existing unpacked ID and retest both. Rebuild the npm archive after that change.

Prepare the listing, screenshots, support and privacy URLs, and disclosures in the [Chrome Web Store dashboard](https://developer.chrome.com/docs/webstore/publish). Explain the local companion requirement and the access to signed-in tabs, identity, debugger and site data. Review the privacy draft for the intended publisher. Test the signed build with a fresh profile before requesting review. Neither package command publishes anything.
