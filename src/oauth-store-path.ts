import { join } from "node:path";
import { homedir } from "node:os";

export function oauthDefaultDirectory(home = homedir()): string {
  return join(home, ".kz-codemode", "oauth");
}

