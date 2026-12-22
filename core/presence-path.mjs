import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { check } from "./policy.mjs";

// Solo se admiten ubicaciones administradas. Nunca buscar el firmante en PATH.
const bundles = [
  "/Library/PrivilegedHelperTools/NACPresence.app",
  "/usr/local/libexec/NACPresence.app",
];

export function presencePath(bundle = bundles[0], stat = lstatSync) {
  check(bundles.includes(bundle));
  const contents = bundle + "/Contents";
  const executable = contents + "/MacOS/nac-presence";
  for (const file of [executable, contents + "/Info.plist", contents + "/embedded.provisionprofile"]) {
    const s = stat(file);
    check(s.isFile() && s.uid === 0 && !(s.mode & 0o022) && s.size > 0);
    if (file === executable) check((s.mode & 0o111) !== 0);
  }
  for (let path = dirname(executable); ; path = dirname(path)) {
    const s = stat(path);
    check(s.isDirectory() && s.uid === 0 && !(s.mode & 0o022));
    if (path === "/") break;
  }
  return executable;
}
