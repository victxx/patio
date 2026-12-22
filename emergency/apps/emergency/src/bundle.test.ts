import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  PATIO_NETWORK_PROFILES,
  type PatioNetworkProfile,
} from "@patio/config";
import { DEFAULT_NODES, DEFAULT_RELAYS } from "@patio/engine/link";

/** The built file, exactly as it is published. */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
let html = "";
let script = "";

function runBuild() {
  execFileSync(process.execPath, [join(root, "build.mjs")], {
    env: { ...process.env, PATIO_EMERGENCY_COMMIT: "" },
    stdio: "pipe",
  });
  return readFileSync(join(dist, "patio-emergency.html"));
}

beforeAll(() => {
  html = runBuild().toString("utf8");
  script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
}, 60_000);

const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("base64");

describe("the built emergency file", () => {
  it("is one file: one inline script, one inline style, nothing remote", () => {
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html.match(/<style/g)).toHaveLength(1);
    expect(html).not.toMatch(/<script[^>]+src=/);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<img\b|<iframe\b|<object\b|<embed\b/i);
    expect(html).not.toMatch(/@import|url\(\s*['"]?https?:/i);
    expect(script.length).toBeGreaterThan(10_000);
  });

  it("ships a strict CSP that allows exactly its own script and style", () => {
    const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(
      html,
    )?.[1];
    expect(csp).toBeDefined();
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
    expect(csp!.split("; ")).toEqual([
      "default-src 'none'",
      `script-src 'sha256-${sha256(script)}'`,
      `style-src 'sha256-${sha256(style)}'`,
      "connect-src https: wss:",
      "media-src blob:",
      "img-src blob: data:",
      "font-src data:",
      "base-uri 'none'",
      "form-action 'none'",
    ]);
    expect(csp).not.toMatch(/unsafe-(inline|eval)/);
  });

  it("talks only to the node and relays the person chose", () => {
    // Three fetches: two to the node the person chose (the listener's
    // DirectNodeReads and the broadcaster's NodeRpc) and one that reads this
    // page's own bytes at its own address, for its CID. Plus the relay
    // pool's sockets; no other way out of the page.
    expect(script.match(/\bfetch\b/g)).toHaveLength(3);
    expect(script).toContain("${location.origin}${location.pathname}");
    for (const exit of [
      "XMLHttpRequest",
      "sendBeacon",
      "EventSource",
      "importScripts",
      "new Worker",
      "new WebSocket(",
      "eval(",
      "new Function",
      "document.cookie",
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
    ])
      expect(script, exit).not.toContain(exit);
    // Every URL in the file is a default the person can change, a public
    // network fact from @patio/config (never fetched), or documentation.
    const allowed = new Set<string>([
      ...Object.values(DEFAULT_NODES),
      ...DEFAULT_RELAYS,
      "https://patio.fm", // the link field's placeholder
      "https://viem.sh", // viem's error messages
      "http://www.w3.org", // the SVG namespace of the deposit QR code
    ]);
    const profiles: PatioNetworkProfile[] = Object.values(
      PATIO_NETWORK_PROFILES,
    );
    for (const profile of profiles) {
      for (const url of [
        ...profile.publicRpcUrls,
        profile.explorerBaseUrl,
        profile.faucetUrl ?? "",
      ])
        if (url) allowed.add(new URL(url).origin);
    }
    const found = new Set(
      [...html.matchAll(/\b(?:https?|wss?):\/\/[a-z0-9.-]+(?::\d+)?/gi)].map(
        ([url]) => url,
      ),
    );
    const unexpected = [...found].filter((url) => !allowed.has(url));
    expect(unexpected).toEqual([]);
  });

  it("holds no Next, React, server code, wallet or web-app gate", () => {
    const inputs = readFileSync(
      join(dist, "patio-emergency.inputs.txt"),
      "utf8",
    );
    expect(inputs).not.toMatch(
      /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(next|react|react-dom|zod)\//,
    );
    // Shared code comes from packages/engine; nothing from the web app.
    expect(inputs).not.toMatch(/apps\/web\//);
    expect(inputs).not.toMatch(/-server\.ts/);
    // The web app's gate stays out; the file has its own (gate.ts).
    expect(inputs).not.toMatch(/direct-transport-safety|lib\/wallet\.ts/);
    expect(inputs).toMatch(/packages\/engine\/src\/emergency\/gate\.ts/);
    expect(inputs).toMatch(/packages\/engine\/src\/classic-send-policy\.ts/);
    // No wallet: no injected provider, no wallet request.
    for (const wallet of [
      "window.ethereum",
      "eth_requestAccounts",
      "eth_sendTransaction",
      "wallet_switchEthereumChain",
      "localStorage",
      "sessionStorage",
    ])
      expect(script, wallet).not.toContain(wallet);
  });

  it("is built with the broadcaster's gate constant, and nothing names it", () => {
    // build.mjs defines it; the bundle holds only its value.
    expect(script).not.toContain("__PATIO_EMERGENCY_BROADCASTER__");
    const build = readFileSync(join(root, "build.mjs"), "utf8");
    expect(build).toContain('__PATIO_EMERGENCY_BROADCASTER__: "true"');
    // The recovery file's format and cipher are in the page.
    expect(script).toContain("patio-emergency-recovery");
    expect(script).toContain("AES-GCM");
  });

  it("is reproducible, and its CID is the raw-leaf CIDv1 of its bytes", () => {
    const again = runBuild();
    expect(again.toString("utf8")).toBe(html);
    const cid = readFileSync(join(dist, "patio-emergency.cid"), "utf8").trim();
    if (again.length <= 262_144) {
      // One 256 KiB chunk: the CID is the raw block itself (codec 0x55,
      // sha2-256), as `ipfs add --cid-version=1 --raw-leaves` makes it.
      const multihash = Buffer.concat([
        Buffer.from([0x01, 0x55, 0x12, 0x20]),
        createHash("sha256").update(again).digest(),
      ]);
      expect(cid).toBe(`b${base32(multihash)}`);
    } else {
      expect(cid).toMatch(/^bafybei[a-z2-7]{52}$/);
    }
  }, 60_000);
});

function base32(bytes: Uint8Array): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}
