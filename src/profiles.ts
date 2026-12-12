// Which Chrome profiles may connect as the browser. Each profile runs its own copy of the
// extension and uses a manual label or its locally matched Chrome profile name.
//
// The first label to connect is allowed on the spot, as a single extension always was. Every
// further label has to be allowed once with `agent-tabs profile allow <label>`: through an SSH
// tunnel a process on the agent machine can reach the extension endpoint, and it must not be able
// to join as one more "profile" while the real ones are connected.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROFILES_FILE, ensureHome } from "./paths.js";

/** Chrome Stable's user data directory. Custom data directories may need a manual label. */
export function chromeUserDataDir(): string {
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Google", "Chrome");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Google", "Chrome", "User Data");
  const config = process.env.CHROME_CONFIG_HOME || process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return process.env.CHROME_USER_DATA_DIR || join(config, "google-chrome");
}

// Local State is Chrome's internal format. Never cache it, log it or pass it to an agent.
// A shared account does not identify a profile, and a shared name cannot route a call.
export function detectProfile(accountHash: string, directory: string): string | undefined {
  try {
    const state = JSON.parse(readFileSync(join(directory, "Local State"), "utf8"));
    const entries: { gaia_id?: string; name?: string }[] = Object.values(state.profile.info_cache);
    const matches = entries.filter(p => p.gaia_id && createHash("sha256").update(p.gaia_id).digest("hex") === accountHash);
    if (matches.length !== 1) return;
    const label = matches[0].name?.trim();
    if (!label || label === DEFAULT_PROFILE || /[\x00-\x1f\x7f]/.test(label)) return;
    if (entries.filter(p => p.name?.trim() === label).length !== 1) return;
    return label;
  } catch {
    // Chrome may be updating the file, or the browser may use a different data directory.
    return undefined;
  }
}

/** A signed-out extension with no manual name. */
export const DEFAULT_PROFILE = "default";

export function allowedProfiles(): string[] {
  try {
    return JSON.parse(readFileSync(PROFILES_FILE, "utf8")) as string[];
  } catch {
    return [];
  }
}

export function allowProfile(label: string): void {
  const allowed = allowedProfiles();
  if (allowed.includes(label)) return;
  ensureHome();
  writeFileSync(PROFILES_FILE, JSON.stringify([...allowed, label], null, 2) + "\n");
}

/** Whether a connection with this label may become a profile. */
export function admitsProfile(label: string): boolean {
  const allowed = allowedProfiles();
  if (allowed.length === 0) {
    allowProfile(label);
    return true;
  }
  return allowed.includes(label);
}
