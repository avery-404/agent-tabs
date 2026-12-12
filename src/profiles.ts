// Which Chrome profiles may connect as the browser. Each profile runs its own copy of the
// extension and names itself with the label its user typed in the popup.
//
// The first label to connect is allowed on the spot, as a single extension always was. Every
// further label has to be allowed once with `agent-tabs profile allow <label>`: through an SSH
// tunnel a process on the agent machine can reach the extension endpoint, and it must not be able
// to join as one more "profile" while the real ones are connected.

import { readFileSync, writeFileSync } from "node:fs";
import { PROFILES_FILE, ensureHome } from "./paths.js";

/** What an extension that was not given a label is called. */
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
