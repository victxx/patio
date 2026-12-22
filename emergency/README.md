# Patio emergency page

One HTML file that listens to Patio, or broadcasts on it, with patio.fm switched off. It has no server: it talks only to the Ethereum-type node and the Nostr relays you choose.

**Open it at [patiofm.eth.limo](https://patiofm.eth.limo)** (the ENS name `patiofm.eth`, which points to IPFS), then save it (Ctrl+S or ⌘S). It works from your disk.

- Voice only. Listening needs no wallet.
- You can broadcast on Polygon Amoy and Gnosis Chiado. On Hoodi you can only listen, and only through the broadcaster's own node.
- Testnets only. Do not use this on a mainnet.

## Check the page you open

The page asks for a deposit, so you should not have to take our word for what it does. This folder is its whole source, and building it gives the same file, byte for byte.

You need Node 24 and [pnpm](https://pnpm.io/installation):

```bash
cd emergency
pnpm install --frozen-lockfile
pnpm run verify --live
```

It builds the page and compares it with [`release.json`](./release.json), and then with what patiofm.eth.limo is serving at that moment. All three lines must say `same`.

To check without trusting eth.limo, compare the IPFS folder it prints with the content hash of `patiofm.eth` on [app.ens.domains](https://app.ens.domains/patiofm.eth?tab=records). For a file you saved earlier, compare its SHA-256.

The commit stamped at the foot of the page belongs to Patio's own repository, which is private. This folder is the source of that commit. Every release is listed in [RELEASES.md](./apps/emergency/RELEASES.md).

## What happens to your deposit

1. The page makes a temporary wallet in your browser and shows its address. You send the deposit from any wallet, and say where it must come back.
2. In case your browser closes, the page keeps a copy of that wallet in this browser, and you can save a recovery file too. Where the browser cannot keep a copy, the file is required. With either one, the same page can send the deposit back later.
3. The deposit is a guarantee. Nodes only keep transactions that could be paid for, but the packets of your broadcast are never mined.
4. When you stop, one transfer sends the whole balance back, minus that transfer's own fee. After it, no packet can be paid for.

**Never send money to a finished broadcast's address.** Its signed packets never expire.

The rules that protect the deposit are in [`classic-session.ts`](./packages/engine/src/classic-session.ts) (what may be signed, and when), [`classic-send-policy.ts`](./packages/engine/src/classic-send-policy.ts) (what may be sent) and [`gate.ts`](./packages/engine/src/emergency/gate.ts) (where the page may broadcast at all).

## Choose your node well

A packet waits in the mempool of the node it was sent to. What happens next depends on the network (measured on 13 and 14 December 2026):

- **Amoy:** nodes keep these transactions to themselves, so listeners must read the same node. The public default is several machines behind one address, and a listener can land on another one and hear nothing.
- **Chiado:** nodes pass them on. Packets sent to one public node reached three others in about 4 to 5 seconds.

The sure way is your own node. Enter it under "Node and relays". If its address holds no key, your listener link carries it.

## Run your own copy

```bash
pnpm run build
```

This writes `apps/emergency/dist/patio-emergency.html`. Open it from your disk, or put it on IPFS. On an ordinary website it only listens: other pages of that site could reach the broadcast's key, so it refuses to broadcast there.

## In this folder

- `apps/emergency/`: the page and its build.
- `packages/engine/`: sending, listening, closing and recovering. patio.fm uses the same code.
- `packages/protocol/`: the packet format.
- `packages/ethereum/`: fees, gas and nonces.
- `packages/config/`: networks and limits.
- `packages/wallet-core/`: wallet operations the engine's setup code uses.

```bash
pnpm test
pnpm run typecheck
```

Changes to this folder arrive with each release, so that it always matches the page that is live. Ideas and problems are welcome in [issues](https://github.com/victxx/patio/issues); for a security problem, see [SECURITY.md](../SECURITY.md).

## License

[MIT](./LICENSE). The two fonts have their own license, the SIL Open Font License: [Geist Pixel](./apps/landing/assets/geist-pixel-square.OFL.txt) and [Terminal Grotesque](./apps/landing/assets/terminal-grotesque.OFL.txt).
