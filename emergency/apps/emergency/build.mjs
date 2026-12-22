// Builds Patio's emergency file (listener and broadcaster, 12 Nov 2026):
// ONE self-contained HTML file with a
// single minified inline script and style, a strict meta CSP that allows
// exactly those two by hash, and nothing loaded from anywhere else.
//
//   node apps/emergency/build.mjs            -> apps/emergency/dist/
//   node apps/emergency/build.mjs --web      -> also apps/web/public/emergency/
//   node apps/emergency/build.mjs --release  -> stamped with HEAD, plus the
//                                  kit to publish it (see README.md)
//
// Deterministic: no timestamps, no absolute paths, stable ordering. The git
// commit is embedded only when passed in (PATIO_EMERGENCY_COMMIT, or HEAD
// with --release), so anyone building the same commit the same way gets the
// same bytes and IPFS CIDs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build, transform } from "esbuild";
import { importer } from "ipfs-unixfs-importer";
import { MemoryBlockstore } from "blockstore-core/memory";

const root = dirname(fileURLToPath(import.meta.url));
const repo = join(root, "../..");
const release = process.argv.includes("--release");
const git = (...args) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
/** Everything the page is built from: its code, the shared code it
 * bundles, its fonts and the lockfile. A release refuses uncommitted
 * changes here, so its stamp names the exact source. */
const SOURCES = [
  "apps/emergency",
  "apps/landing/assets",
  "packages",
  "pnpm-lock.yaml",
];
if (release) {
  const dirty = git("status", "--porcelain", "--", ...SOURCES);
  if (dirty)
    throw new Error(
      `Commit these first, so the stamp names the exact source:\n${dirty}`,
    );
}
const commit = release
  ? git("rev-parse", "HEAD")
  : (process.env.PATIO_EMERGENCY_COMMIT ?? "").trim();
if (commit && !/^[0-9a-f]{7,40}$/.test(commit))
  throw new Error("PATIO_EMERGENCY_COMMIT must be a git commit hash");

/** Modules that must never reach the static file: no framework, no server
 * code, no wallet glue. (The broadcaster's key lives in classic-session.ts
 * and recovery code, which are allowed; the web app's gate is not.) */
const FORBIDDEN = [
  /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:next|react|react-dom|@vercel|@neondatabase|motion|lucide-react)\//,
  /apps\/web\/(?:app|components)\//,
  /-server\.ts$/,
  /\/server-only\//,
  /apps\/web\/lib\/(?:direct-transport-safety|wallet|wallet-call-api)\.ts$/,
];

/** Patio's workspace packages are plain definitions, but some define zod
 * schemas at module scope, which a bundler must keep in case constructing
 * them matters. Nothing here uses those schemas: let unused ones go (about
 * 450 KiB of zod). The packages themselves are not changed. */
const pureWorkspacePackages = {
  name: "pure-workspace-packages",
  setup(builder) {
    builder.onResolve({ filter: /.*/ }, async (args) => {
      if (args.pluginData?.pure || args.kind === "entry-point")
        return undefined;
      const inPackages = args.importer.includes("/packages/");
      if (!inPackages && !args.path.startsWith("@patio/")) return undefined;
      const result = await builder.resolve(args.path, {
        kind: args.kind,
        importer: args.importer,
        resolveDir: args.resolveDir,
        pluginData: { pure: true },
      });
      if (result.errors.length) return { errors: result.errors };
      return result.path.includes("/packages/")
        ? { path: result.path, sideEffects: false }
        : result;
    });
  },
};

const bundle = await build({
  entryPoints: [join(root, "src/main.ts")],
  plugins: [pureWorkspacePackages],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: "es2023",
  minify: true,
  legalComments: "none",
  charset: "utf8",
  metafile: true,
  logLevel: "warning",
  absWorkingDir: repo,
  define: {
    __PATIO_BUILD__: JSON.stringify(commit),
    // The emergency broadcaster's gate
    // (packages/engine/src/emergency/gate.ts) opens only in this
    // bundle. Nothing else defines it; apps/web never imports this app.
    __PATIO_EMERGENCY_BROADCASTER__: "true",
    // nostr-media-hints.ts reads the app's relay list at module scope;
    // here the relays come from the page.
    "process.env.NEXT_PUBLIC_PATIO_REACTION_RELAYS": '""',
    "process.env.NODE_ENV": '"production"',
  },
});
// What actually ended up in the script (not merely parsed).
const inputs = Object.entries(Object.values(bundle.metafile.outputs)[0].inputs)
  .filter(([, input]) => input.bytesInOutput > 0)
  .map(([path]) => path)
  .toSorted();
const forbidden = inputs.filter((input) =>
  FORBIDDEN.some((pattern) => pattern.test(input)),
);
if (forbidden.length)
  throw new Error(`Forbidden modules in the bundle: ${forbidden.join(", ")}`);

// Inside <script>, "</script" or "<!--" would end or confuse the element.
// Both only occur inside string or regex literals, where "<\/" is the same.
let script = bundle.outputFiles[0].text.trim();
script = script.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
if (/<\/script/i.test(script)) throw new Error("Unescaped </script>");

// Patio's two fonts, embedded so nothing loads from the network.
const fonts = {
  FONT_TG: "terminal-grotesque.ttf",
  FONT_PX: "geist-pixel-square.woff2",
};
let styleSource = await readFile(join(root, "src/style.css"), "utf8");
for (const [placeholder, file] of Object.entries(fonts)) {
  const bytes = await readFile(join(root, "../landing/assets", file));
  styleSource = styleSource.replaceAll(
    `{{${placeholder}}}`,
    bytes.toString("base64"),
  );
}
if (/{{FONT_/.test(styleSource)) throw new Error("A Patio font is missing");
const style = (
  await transform(styleSource, {
    loader: "css",
    minify: true,
    legalComments: "none",
  })
).code.trim();

const sha256 = (text) =>
  `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
export const csp = [
  "default-src 'none'",
  `script-src ${sha256(script)}`,
  `style-src ${sha256(style)}`,
  // The node and relays the person chooses, whatever they are.
  "connect-src https: wss:",
  "media-src blob:",
  "img-src blob: data:",
  // Its two fonts, embedded in the style.
  "font-src data:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const template = await readFile(join(root, "src/index.html"), "utf8");
const filled = { CSP: csp, STYLE: style, SCRIPT: script };
const html = template.replace(
  /{{(CSP|STYLE|SCRIPT)}}/g,
  (_, key) => filled[key],
);
if (/{{[A-Z]+}}/.test(html)) throw new Error("Unfilled template placeholder");

/** The CIDs `ipfs add --cid-version=1 --raw-leaves [-w]` gives this file
 * (256 KiB raw leaves under a balanced UnixFS DAG, Kubo's defaults) and a
 * folder holding it as index.html, which is what patiofm.eth points to.
 * The page computes the same two from its own bytes (src/cid.ts). */
async function ipfsCids(bytes, blockstore = new MemoryBlockstore()) {
  const cids = {};
  for await (const entry of importer(
    [{ path: "index.html", content: bytes }],
    blockstore,
    {
      cidVersion: 1,
      rawLeaves: true,
      reduceSingleLeafToSelf: true,
      wrapWithDirectory: true,
    },
  ))
    cids[entry.path === "index.html" ? "file" : "folder"] = entry.cid;
  return cids;
}

const bytes = new TextEncoder().encode(html);
const blockstore = new MemoryBlockstore();
const { file: cid, folder } = await ipfsCids(bytes, blockstore);
const sha = createHash("sha256").update(bytes).digest("hex");
const dist = join(root, "dist");
await mkdir(dist, { recursive: true });
await writeFile(join(dist, "patio-emergency.html"), bytes);
await writeFile(join(dist, "patio-emergency.cid"), `${cid}\n`);
await writeFile(
  join(dist, "patio-emergency.cids.txt"),
  [
    `commit ${commit || "unstamped"}`,
    `folder ${folder}`,
    `file   ${cid}`,
    `sha256 ${sha}`,
    `bytes  ${bytes.length}`,
    "",
  ].join("\n"),
);
await writeFile(
  join(dist, "patio-emergency.inputs.txt"),
  `${inputs.map((input) => relative(".", input)).join("\n")}\n`,
);

if (process.argv.includes("--web")) {
  const web = join(repo, "apps/web/public/emergency");
  await mkdir(web, { recursive: true });
  await writeFile(join(web, "patio-emergency.html"), bytes);
  await writeFile(join(web, "patio-emergency.cid.txt"), `${cid}\n`);
}

if (release) await releaseKit();

/** CARv1: a DAG-CBOR header naming the root, then every block. */
function carFile(rootCid, blocks) {
  const varint = (value) => {
    const out = [];
    while (value >= 0x80) {
      out.push((value & 0x7f) | 0x80);
      value >>>= 7;
    }
    out.push(value);
    return Buffer.from(out);
  };
  const id = Buffer.concat([Buffer.from([0x00]), rootCid.bytes]);
  // {"roots": [CID], "version": 1}, keys in DAG-CBOR order.
  const header = Buffer.concat([
    Buffer.from([0xa2, 0x65]),
    Buffer.from("roots"),
    Buffer.from([0x81, 0xd8, 0x2a, 0x58, id.length]),
    id,
    Buffer.from([0x67]),
    Buffer.from("version"),
    Buffer.from([0x01]),
  ]);
  const parts = [varint(header.length), header];
  for (const { cid: blockCid, block } of blocks) {
    const key = Buffer.from(blockCid.bytes);
    parts.push(varint(key.length + block.length), key, block);
  }
  return Buffer.concat(parts);
}

/** dist/release/<commit 12>/: the page as the folder IPFS serves, that
 * folder as a CAR for Filebase, its CIDs and hashes, and the upload script
 * (it asks for the Filebase keys and never stores them). */
async function releaseKit() {
  // The store keys blocks by hash and hands them back as raw CIDs: the
  // folder and file nodes get their dag-pb CIDs back here. Root first,
  // then the file node, then its leaves in order.
  const nodes = [folder, cid];
  const blocks = [];
  for await (const { cid: stored, bytes: chunks } of blockstore.getAll()) {
    const parts = [];
    for await (const chunk of chunks) parts.push(chunk);
    const node = nodes.find((known) =>
      Buffer.from(known.multihash.bytes).equals(
        Buffer.from(stored.multihash.bytes),
      ),
    );
    blocks.push({ cid: node ?? stored, block: Buffer.concat(parts) });
  }
  const rank = ({ cid: id }) =>
    id.equals(folder) ? 0 : id.equals(cid) ? 1 : 2;
  blocks.sort((left, right) => rank(left) - rank(right));
  const car = carFile(folder, blocks);
  const hash = (data) => createHash("sha256").update(data).digest("hex");
  const short = commit.slice(0, 12);
  const out = join(dist, "release", short);
  await rm(out, { recursive: true, force: true });
  await mkdir(join(out, "site"), { recursive: true });
  await writeFile(join(out, "site/index.html"), bytes);
  await writeFile(join(out, "patio-emergency.car"), car);
  await writeFile(
    join(out, "CIDS.txt"),
    `commit ${commit}\nfolder ${folder}\nfile   ${cid}\nsha256 ${sha}\n`,
  );
  await writeFile(
    join(out, "SHA256SUMS"),
    `${sha}  site/index.html\n${hash(car)}  patio-emergency.car\n`,
  );
  const upload = join(out, "upload-to-filebase.sh");
  await writeFile(
    upload,
    `#!/bin/sh
# Puts this release on IPFS through Filebase: imports patio-emergency.car into
# the bucket "patio-emergency" (Filebase unpacks it and pins the folder).
# Your keys stay on this Mac: the script asks for them and never prints or
# saves them.
set -eu
cd "$(dirname "$0")"
trap 'stty echo 2>/dev/null' EXIT INT TERM
echo "Paste the values from console.filebase.com > Access Keys (not a CID)."
printf 'Filebase Access Key: '; read -r FILEBASE_KEY
case "$FILEBASE_KEY" in bafy*|Qm*) echo "That is a CID, not the Access Key. Run me again."; exit 1;; esac
printf 'Filebase Secret (hidden): '; stty -echo; read -r FILEBASE_SECRET; stty echo; echo
curl --fail --silent --show-error \\
  --aws-sigv4 "aws:amz:us-east-1:s3" \\
  --user "$FILEBASE_KEY:$FILEBASE_SECRET" \\
  -H "x-amz-meta-import: car" \\
  -H "Content-Type: application/vnd.ipld.car" \\
  --upload-file patio-emergency.car \\
  -D headers.txt -o /dev/null \\
  "https://s3.filebase.com/patio-emergency/patio-emergency-${short}"
unset FILEBASE_KEY FILEBASE_SECRET
GOT=$(grep -i '^x-amz-meta-cid' headers.txt | tr -d '\\r' | cut -d' ' -f2)
rm -f headers.txt
echo "Filebase CID: $GOT"
echo "Expected:     ${folder}"
if [ "$GOT" = "${folder}" ]; then echo "They match. Next: the ENS content hash."; else echo "They differ: stop here and ask."; fi
`,
  );
  await chmod(upload, 0o755);
  console.log(
    `Release kit: ${relative(repo, out)}\nRow for apps/emergency/RELEASES.md:\n| ${new Date().toISOString().slice(0, 10)} | \`${short}\` | \`${folder}\` | \`${cid}\` | not yet |`,
  );
}

console.log(
  `patio-emergency.html  ${(bytes.length / 1024).toFixed(1)} KiB  ${commit || "unstamped"}\nfolder ${folder}\nfile   ${cid}\nsha256 ${sha}`,
);
