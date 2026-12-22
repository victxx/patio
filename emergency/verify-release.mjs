// Rebuilds the published emergency page from this folder and checks that it
// is the same one, byte for byte.
//
//   node verify-release.mjs          the page this code makes = release.json
//   node verify-release.mjs --live   also the page patiofm.eth.limo serves now
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const here = (path) => new URL(path, import.meta.url);
const release = JSON.parse(readFileSync(here("release.json"), "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

execFileSync(process.execPath, ["apps/emergency/build.mjs"], {
  cwd: here("."),
  env: { ...process.env, PATIO_EMERGENCY_COMMIT: release.commit },
  stdio: "inherit",
});
const dist = "apps/emergency/dist/";
const page = readFileSync(here(`${dist}patio-emergency.html`));
const folder = /^folder (\S+)$/m.exec(
  readFileSync(here(`${dist}patio-emergency.cids.txt`), "utf8"),
)?.[1];

const checks = [
  ["IPFS folder", folder, release.folder],
  ["SHA-256", sha256(page), release.sha256],
];
if (process.argv.includes("--live")) {
  const response = await fetch("https://patiofm.eth.limo/");
  if (!response.ok) throw new Error(`patiofm.eth.limo: ${response.status}`);
  checks.push([
    "patiofm.eth.limo",
    sha256(new Uint8Array(await response.arrayBuffer())),
    release.sha256,
  ]);
}
console.log();
for (const [name, found, expected] of checks) {
  const same = found === expected;
  console.log(`${same ? "same     " : "DIFFERENT"}  ${name}  ${found}`);
  if (!same) process.exitCode = 1;
}
