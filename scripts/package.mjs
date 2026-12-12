// Build local release candidates only. No credentials, uploads or publishing.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = join(root, "release");
mkdirSync(out, { recursive: true });
const [pkg] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", out], { cwd: root, encoding: "utf8" }));
const stage = mkdtempSync(join(tmpdir(), "agent-tabs-store-"));
const zip = `agent-tabs-${pkg.version}-chrome.zip`;
try {
  cpSync(join(root, "extension/dist"), stage, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(stage, "manifest.json"), "utf8"));
  if (manifest.version !== pkg.version) throw new Error("Rebuild the extension before packaging.");
  // Chrome Web Store signs the item. Keep the unpacked extension's key in npm only.
  delete manifest.key;
  writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2));
  // Write a new archive each time so a removed file can't survive a rebuild.
  const bytes = execFileSync("zip", ["-q", "-X", "-r", "-", "."], { cwd: stage });
  writeFileSync(join(out, zip), bytes);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
const checksums = [pkg.filename, zip].map(name => {
  const sha = createHash("sha256").update(readFileSync(join(out, name))).digest("hex");
  return `${sha}  ${name}`;
}).join("\n");
writeFileSync(join(out, "SHA256SUMS"), checksums + "\n");
console.log(checksums);
