/** The Broadcast and Recover views. Every text that came from outside (node
 * answers, a loaded file) reaches the DOM through textContent only; the QR
 * is built from SVG elements, never markup. */
import { formatEther, getAddress, type Hex } from "viem";
import { PATIO_CHAIN_IDS, patioNetworkByChainId } from "@patio/config";
import { qrSvgPath } from "@patio/engine/qr-svg";
import { keepWatchingForDeposit } from "@patio/engine/session-recovery";
import {
  EmergencyBroadcaster,
  type BroadcastPhase,
} from "@patio/engine/emergency/broadcaster";
import { openMicrophone, recordingSupported, type Microphone } from "./capture";
import {
  currentPageOrigin,
  EMERGENCY_BUILD,
} from "@patio/engine/emergency/gate";
import {
  DEFAULT_NODES,
  DEFAULT_RELAYS,
  parseNodeUrl,
  parseRelays,
} from "@patio/engine/link";
import { NodeRpc } from "@patio/engine/node-rpc";
import {
  copySettled,
  forgetCopyWhenSettled,
  markCopyReturned,
} from "@patio/engine/emergency/copies";
import {
  confirmRecoveryReturn,
  reviewRecovery,
  recoverySecondOpinion,
  sendRecoveryReturn,
  type RecoveryOutcome,
} from "@patio/engine/emergency/recover";
import {
  decryptRecoveryFile,
  parseRecoveryFile,
  passphraseProblem,
  recoveryFileName,
  type RecoveryRecord,
} from "@patio/engine/recovery-file";
import {
  holdLock,
  probeRecoveryStore,
  withLock,
  type RecoveryStore,
} from "@patio/engine/storage";

const $ = <T extends HTMLElement>(id: string) => {
  const element = document.getElementById(id);
  if (!element) throw Error(`Missing #${id}`);
  return element as T;
};

function show(element: HTMLElement, text: string | null) {
  element.textContent = text ?? "";
  element.hidden = !text;
}

const shortAddress = (address: string) => {
  const value = getAddress(address);
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
};

const clock = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/** Copy to the clipboard, or select the text where the browser refuses
 * (an opaque origin may). */
async function copy(text: string, fallback?: HTMLTextAreaElement) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (fallback) {
      fallback.hidden = false;
      fallback.focus();
      fallback.select();
    }
    return false;
  }
}

function drawQr(svg: SVGSVGElement, value: string) {
  const { size, path } = qrSvgPath(value);
  const ns = "http://www.w3.org/2000/svg";
  svg.replaceChildren();
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  const back = document.createElementNS(ns, "rect");
  back.setAttribute("width", String(size));
  back.setAttribute("height", String(size));
  back.setAttribute("fill", "#f7f1ef");
  const dots = document.createElementNS(ns, "path");
  dots.setAttribute("d", path);
  dots.setAttribute("fill", "#110f0e");
  svg.append(back, dots);
}

/** A download of `text`; where the page may not download (a sandbox), the
 * text is shown to copy into a file by hand. */
function download(name: string, text: string, fallback: HTMLTextAreaElement) {
  try {
    const url = URL.createObjectURL(
      new Blob([text], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch {
    /* Shown below instead. */
  }
  fallback.value = text;
}

/** patio.fm serves this file sandboxed (an opaque origin), where browsers
 * refuse the microphone outright (checked in Chrome, 12 Nov 2026). Listening
 * and Recover work there; broadcasting needs the saved file. */
const sandboxedCopy = () =>
  self.origin === "null" && location.protocol !== "file:";
const SANDBOX_NOTE =
  "Browsers block the microphone in this copy of the page. Save it (Ctrl+S or ⌘S) and open the saved file to broadcast.";

export function initBroadcast(app: HTMLElement) {
  const form = $<HTMLFormElement>("b-form");
  const returnInput = $<HTMLInputElement>("b-return");
  const durationInput = $<HTMLSelectElement>("b-duration");
  const nodeInput = $<HTMLInputElement>("b-node");
  const relayInput = $<HTMLTextAreaElement>("b-relays");
  const setupError = $("b-setup-error");
  const continueButton = $<HTMLButtonElement>("b-continue");
  const cards = {
    setup: $("b-setup"),
    file: $("b-file"),
    deposit: $("b-deposit"),
    live: $("b-live"),
    cancel: $("b-cancel-card"),
    done: $("b-done"),
    held: $("b-held"),
  };
  const fileText = $<HTMLTextAreaElement>("b-file-text");
  const fileOk = $<HTMLInputElement>("b-file-ok");
  const fileContinue = $<HTMLButtonElement>("b-file-continue");
  const fileError = $("b-file-error");
  const linkText = $<HTMLTextAreaElement>("b-link");
  const meter = $("b-meter");
  const startButton = $<HTMLButtonElement>("b-start");
  const stopButton = $<HTMLButtonElement>("b-stop");
  const liveStatus = $("b-live-status");
  const liveError = $("b-live-error");
  relayInput.value = DEFAULT_RELAYS.join("\n");
  show($("b-sandbox-note"), sandboxedCopy() ? SANDBOX_NOTE : null);

  let store: RecoveryStore | null = null;
  let settlingShown: Promise<boolean> | null = null;
  const storeReady = probeRecoveryStore().then((found) => {
    store = found;
    app.dataset.storage = found ? "indexeddb" : "none";
    void listStored();
    return found;
  });

  const network = () =>
    Number(
      (
        form.querySelector(
          'input[name="b-network"]:checked',
        ) as HTMLInputElement
      )?.value ?? PATIO_CHAIN_IDS.amoy,
    );
  const networkChanged = () => {
    nodeInput.value = DEFAULT_NODES[network()] ?? "";
  };
  for (const radio of form.querySelectorAll('input[name="b-network"]'))
    radio.addEventListener("change", networkChanged);
  networkChanged();

  let broadcaster: EmergencyBroadcaster | null = null;
  let microphone: Microphone | null = null;
  let ticker: ReturnType<typeof setInterval> | undefined;

  const render = () => {
    const b = broadcaster;
    const phase: BroadcastPhase = b?.phase ?? "idle";
    app.dataset.broadcast = phase;
    const setupPhase =
      phase === "idle" || phase === "error" || phase === "checking";
    cards.setup.hidden = !setupPhase;
    continueButton.disabled = phase === "checking";
    continueButton.textContent =
      phase === "checking" ? "Checking…" : "Continue";
    show(setupError, phase === "error" ? (b?.error ?? null) : null);
    cards.file.hidden = phase !== "recovery-file";
    cards.deposit.hidden = !["deposit", "confirming"].includes(phase);
    cards.live.hidden = ![
      "ready",
      "live",
      "stopping",
      "closing",
      "returning",
    ].includes(phase);
    cards.cancel.hidden = phase !== "cancel-review" && phase !== "cancelling";
    cards.done.hidden = phase !== "closed" && phase !== "cancelled";
    cards.held.hidden = phase !== "held";
    if (!b) return;
    const symbol = b.profile?.nativeCurrency.symbol ?? "";
    const deposit = b.deposit;
    if (deposit && b.classic) {
      const address = b.classic.input.account.address;
      app.dataset.session = address;
      $("b-amount").textContent = `${formatEther(deposit.amount)} ${symbol}`;
      $("b-network-name").textContent = b.profile?.name ?? "";
      $("b-address").textContent = address;
      $("b-return-short").textContent = shortAddress(b.classic.input.operator);
      const walletLink = $<HTMLAnchorElement>("b-wallet-link");
      if (walletLink.getAttribute("href") !== deposit.uri) {
        walletLink.href = deposit.uri;
        drawQr($("b-qr") as unknown as SVGSVGElement, deposit.uri);
      }
      $("b-deposit-status").textContent =
        phase === "confirming"
          ? "Deposit received. Checking it…"
          : deposit.received > 0n
            ? `Received ${formatEther(deposit.received)} of ${formatEther(deposit.amount)} ${symbol}. Send the rest from the same wallet.`
            : "Waiting for the deposit…";
      app.dataset.received = deposit.received.toString();
      $("b-optional-file").hidden = !store || b.recoveryFileSaved;
    }
    show($("b-deposit-notice"), phase === "deposit" ? b.notice : null);
    // Live.
    const live = phase === "live";
    startButton.hidden = phase !== "ready";
    startButton.disabled = phase !== "ready";
    stopButton.hidden = !live;
    $("b-cancel-ready").hidden = phase !== "ready";
    app.dataset.bPackets = String(b.stats.packets);
    app.dataset.witness = b.witness ?? "";
    app.dataset.notice = b.notice ?? "";
    app.dataset.bError = b.error ?? "";
    app.dataset.bDropped = String(b.stats.dropped);
    $("b-packets").textContent = String(b.stats.packets);
    $("b-planned").textContent = clock(b.plannedSeconds * 1_000);
    const elapsed =
      b.stats.startedAt === null
        ? 0
        : (b.stats.stoppedAt ?? Date.now()) - b.stats.startedAt;
    $("b-elapsed").textContent = clock(elapsed);
    linkText.value = b.listenerUrl ?? "";
    app.dataset.listenerUrl = b.listenerUrl ?? "";
    show(
      $("b-proof"),
      phase === "ready" || live
        ? deposit?.proofHash
          ? "Listeners see you as the verified broadcaster: the deposit came from your return address."
          : "Listeners see the broadcaster as unverified: the deposit did not come from the return address."
        : null,
    );
    if (deposit?.detectedAt && deposit.shownAt)
      app.dataset.depositDetectedMs = String(
        deposit.detectedAt - deposit.shownAt,
      );
    app.dataset.bOperator = deposit?.proofHash ? "verified" : "unverified";
    const host = b.node ? new URL(b.node.endpoint).host : "";
    $("b-node-note").textContent = !b.node
      ? ""
      : b.linkNode === "named"
        ? `The link tells listeners to read your node, ${host}. On patio.fm they hear only broadcasts on its public node.`
        : b.linkNode === "private"
          ? `Your node's address may hold a key, so it is not in the link. Tell listeners which node to read, or they will hear nothing.`
          : b.profile?.chainId === 10200
            ? `Listeners read the public node, ${host}. Chiado's nodes pass your packets on, so most nodes hear you.`
            : `Listeners read the public node, ${host}. A listener who reaches another of its machines hears nothing; your own node is the sure way.`;
    app.dataset.linkNode = b.linkNode ?? "";
    liveStatus.textContent =
      phase === "ready"
        ? `Deposit received after ${Math.round(((deposit?.detectedAt ?? 0) - (deposit?.shownAt ?? 0)) / 1_000)} s. Press Start when you are ready.`
        : live
          ? `On air · ${b.stats.packets} packets sent${b.stats.hintsPublished ? ` · ${b.stats.hintsPublished} relay hints` : ""}`
          : phase === "stopping"
            ? "Stopping. Sending the last packets…"
            : phase === "closing"
              ? (b.notice ??
                "Closing. Giving listeners a moment, then the return…")
              : phase === "returning"
                ? "Return sent. Waiting for its block. Keep this page open."
                : "";
    show(liveError, b.error && phase !== "error" ? b.error : null);
    // Cancel review.
    if (b.cancelReview && b.classic)
      $("b-cancel-text").textContent =
        `${formatEther(b.cancelReview.value)} ${symbol} goes back to ${shortAddress(b.classic.input.operator)}. The return's network fee is at most ${formatEther(b.cancelReview.maximumGasCost)} ${symbol}.`;
    $<HTMLButtonElement>("b-cancel-confirm").disabled = phase === "cancelling";
    $<HTMLButtonElement>("b-cancel-back").hidden = phase === "cancelling";
    if (phase === "cancelling")
      $("b-cancel-text").textContent =
        "Returning the deposit. Keep this page open…";
    // Done.
    if (phase === "closed" || phase === "cancelled") {
      $("b-done-title").textContent =
        phase === "closed" ? "Closed" : "Cancelled";
      $("b-done-text").textContent = b.resultText() ?? "";
      app.dataset.result = b.resultText() ?? "";
      app.dataset.returned = b.result?.returned.toString() ?? "";
      app.dataset.residual = b.result?.residual?.toString() ?? "";
      app.dataset.returnHash = b.result?.hash ?? "";
      $("b-done-session").textContent = b.classic
        ? shortAddress(b.classic.input.account.address)
        : "";
      $("b-done-never").hidden = b.result?.kind === "cancelled-empty";
      // The Recover list follows the copy: returned now, gone once settled.
      if (b.copySettling && settlingShown !== b.copySettling) {
        settlingShown = b.copySettling;
        app.dataset.copy = "kept";
        void listStored();
        void b.copySettling.then((gone) => {
          if (gone) app.dataset.copy = "settled";
          return listStored();
        });
      }
    }
    if (phase === "held")
      $("b-held-text").textContent =
        b.error ?? "This broadcast needs your attention.";
  };

  const tick = () => {
    if (broadcaster) render();
    meter.style.transform = `scaleX(${(microphone?.level ?? 0) * 4 > 1 ? 1 : (microphone?.level ?? 0) * 4})`;
    app.dataset.micLevel = (microphone?.level ?? 0).toFixed(3);
    app.dataset.micBits = String(microphone?.bitsPerSecond ?? "");
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void (async () => {
      if (broadcaster && !["idle", "error"].includes(broadcaster.phase)) return;
      const nodeUrl = parseNodeUrl(nodeInput.value);
      if (!nodeUrl) {
        show(
          setupError,
          "Enter the node's https:// URL (no username or password in it).",
        );
        return;
      }
      const { relays, refused } = parseRelays(relayInput.value);
      if (refused.length) {
        show(
          setupError,
          `Ignored relay entries (only wss:// URLs, at most six): ${refused.join(", ")}`,
        );
        return;
      }
      if (!recordingSupported()) {
        show(
          setupError,
          "This browser cannot record Patio's audio. Try Chrome or Firefox.",
        );
        return;
      }
      // The microphone first, inside this click: no deposit for a broadcast
      // that cannot record.
      try {
        microphone ??= await openMicrophone(() => undefined);
      } catch (cause) {
        show(
          setupError,
          sandboxedCopy()
            ? SANDBOX_NOTE
            : cause instanceof Error
              ? cause.message
              : "Microphone failed.",
        );
        return;
      }
      const found = await storeReady;
      broadcaster = new EmergencyBroadcaster({
        build: EMERGENCY_BUILD,
        origin: currentPageOrigin(),
        store: found,
        lock: holdLock,
        changed: render,
      });
      ticker ??= setInterval(tick, 250);
      await broadcaster.prepare({
        chainId: network(),
        nodeUrl,
        returnAddress: returnInput.value,
        durationSeconds: Number(durationInput.value),
        relays,
      });
    })();
  });

  // The mandatory recovery file.
  const updateFileContinue = () => {
    fileContinue.disabled = !(fileOk.checked && fileText.value);
  };
  fileOk.addEventListener("change", updateFileContinue);
  $("b-save-file").addEventListener("click", () => {
    void (async () => {
      const b = broadcaster;
      const pass = $<HTMLInputElement>("b-pass").value;
      const problem = passphraseProblem(
        pass,
        $<HTMLInputElement>("b-pass2").value,
      );
      if (problem) return show(fileError, problem);
      if (!b?.record) return;
      show(fileError, null);
      const button = $<HTMLButtonElement>("b-save-file");
      button.disabled = true;
      button.textContent = "Encrypting…";
      try {
        const text = await b.recoveryFile(pass);
        download(recoveryFileName(b.record), text, fileText);
        $("b-file-saved").hidden = false;
        app.dataset.recoveryFile = "saved";
      } catch (cause) {
        show(
          fileError,
          cause instanceof Error ? cause.message : "Could not make the file.",
        );
      } finally {
        button.disabled = false;
        button.textContent = "Save recovery file";
        updateFileContinue();
      }
    })();
  });
  fileContinue.addEventListener("click", () => broadcaster?.recoveryFileDone());
  $("b-file-cancel").addEventListener(
    "click",
    () => void broadcaster?.cancel(),
  );

  // Optional recovery file beside the browser's copy.
  $("b-optional-download").addEventListener("click", () => {
    void (async () => {
      const b = broadcaster;
      const pass = $<HTMLInputElement>("b-opt-pass").value;
      const problem = passphraseProblem(
        pass,
        $<HTMLInputElement>("b-opt-pass2").value,
      );
      const error = $("b-opt-error");
      if (problem) return show(error, problem);
      if (!b?.record) return;
      show(error, null);
      download(
        recoveryFileName(b.record),
        await b.recoveryFile(pass),
        $<HTMLTextAreaElement>("b-opt-text"),
      );
      b.recoveryFileDone();
    })();
  });

  $("b-copy-address").addEventListener("click", () => {
    const address = broadcaster?.classic?.input.account.address;
    if (address) void copy(address);
  });
  $("b-copy-amount").addEventListener("click", () => {
    const amount = broadcaster?.deposit?.amount;
    if (amount !== undefined) void copy(formatEther(amount));
  });
  $("b-copy-link").addEventListener("click", () => {
    if (broadcaster?.listenerUrl) void copy(broadcaster.listenerUrl, linkText);
  });
  $("b-cancel").addEventListener("click", () => void broadcaster?.cancel());
  $("b-cancel-ready").addEventListener(
    "click",
    () => void broadcaster?.cancel(),
  );
  $("b-cancel-confirm").addEventListener(
    "click",
    () => void broadcaster?.confirmCancel(),
  );
  $("b-cancel-back").addEventListener("click", () => broadcaster?.keepGoing());
  startButton.addEventListener("click", () => {
    const b = broadcaster;
    if (!b || !microphone) return;
    void b.start(microphone);
  });
  stopButton.addEventListener("click", () => broadcaster?.stop());
  $("b-new").addEventListener("click", () => {
    if (!broadcaster || !["closed", "cancelled"].includes(broadcaster.phase))
      return;
    microphone?.close();
    microphone = null;
    broadcaster = null;
    render();
  });
  $("b-held-recover").addEventListener("click", () => {
    const own = broadcaster?.recoveryInPlace();
    if (!own) return;
    $<HTMLDetailsElement>("recover-details").open = true;
    void runRecovery(own.record, () => Promise.resolve(own.privateKey), {
      nodeUrl: broadcaster?.node?.endpoint,
      ownLock: true,
      ...(broadcaster?.storedId ? { storedId: broadcaster.storedId } : {}),
    });
  });
  window.addEventListener("beforeunload", (event) => {
    const phase = broadcaster?.phase;
    if (phase && !["idle", "error", "closed", "cancelled"].includes(phase))
      event.preventDefault();
  });

  /* ---------- Recover ---------- */
  const recoverStatus = $("recover-status");
  const recoverNode = $<HTMLInputElement>("recover-node");
  const storedList = $("recover-stored");

  const setRecover = (text: string, state: string) => {
    recoverStatus.textContent = text;
    app.dataset.recover = state;
  };

  async function listStored() {
    storedList.replaceChildren();
    const found = store;
    if (!found) {
      const note = document.createElement("p");
      note.className = "note";
      note.textContent =
        "This page cannot keep a saved copy here, so use the recovery file you saved.";
      storedList.append(note);
      return;
    }
    let sessions: Awaited<ReturnType<RecoveryStore["list"]>> = [];
    try {
      sessions = await found.list();
    } catch {
      sessions = [];
    }
    app.dataset.storedSessions = String(sessions.length);
    for (const session of sessions) {
      const row = document.createElement("div");
      row.className = "stored";
      const text = document.createElement("p");
      const name =
        patioNetworkByChainId(session.chainId)?.name ??
        `Chain ${session.chainId}`;
      // Returned already: the copy only waits for that block to be deep
      // enough (copies.ts), and the button checks whether it is.
      const returned = Boolean(session.returnSeenAtMs);
      text.textContent = returned
        ? `${name} · broadcast ${shortAddress(session.sessionAddress)} · returned to ${shortAddress(session.operator)}. Kept a little longer in case the network replaces that block.`
        : `${name} · broadcast ${shortAddress(session.sessionAddress)} · returns to ${shortAddress(session.operator)}`;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ghost";
      button.textContent = returned ? "Check again" : "Return its deposit";
      if (returned) row.dataset.returned = "true";
      button.addEventListener("click", () => {
        const { encryptedKey, ...record } = session;
        void runRecovery(record, () => found.decrypt(encryptedKey), {
          storedId: session.id,
        });
      });
      row.append(text, button);
      storedList.append(row);
    }
  }

  let recovering = false;
  /** One second opinion per saved copy and node, across Recover clicks. */
  const opinions = new Map<string, ReturnType<typeof recoverySecondOpinion>>();
  async function runRecovery(
    record: RecoveryRecord,
    key: () => Promise<Hex>,
    options: {
      nodeUrl?: string | undefined;
      storedId?: string;
      ownLock?: boolean;
    } = {},
  ) {
    const storedId = options.storedId;
    if (recovering) return;
    recovering = true;
    try {
      const nodeUrl =
        options.nodeUrl ??
        parseNodeUrl(recoverNode.value) ??
        DEFAULT_NODES[record.chainId];
      if (!nodeUrl)
        return setRecover("Enter the node's https:// URL.", "error");
      const node = new NodeRpc(nodeUrl);
      setRecover("Checking the session on the node…", "checking");
      const locked = (run: () => Promise<string>) =>
        options.ownLock ? run() : withLock(record.id, run);
      const outcome = await locked(async () => {
        const status = await reviewRecovery(record, node);
        if (status.kind === "nothing-to-return") {
          if (storedId && store) {
            const copy = (await store.list().catch(() => [])).find(
              ({ id }) => id === storedId,
            );
            // Closed: the copy goes only once that is settled (copies.ts).
            // Never used: it goes after the week a transfer is waited for.
            const drop = status.gapUsed
              ? copy
                ? await copySettled(copy, node).catch(() => false)
                : false
              : !keepWatchingForDeposit(record, status);
            if (drop) await store.forget(storedId).catch(() => undefined);
            else if (status.gapUsed && copy?.returnSeenAtMs)
              return "Returned. This browser keeps its copy a little longer, in case the network replaces that block.";
          }
          return status.gapUsed
            ? "Already closed: nothing left to return."
            : keepWatchingForDeposit(record, status)
              ? "Nothing arrived yet. The copy is kept for a week in case a transfer is on its way."
              : "Nothing to return.";
        }
        if (status.kind === "needs-reconciliation") return status.reason;
        setRecover("Returning the deposit…", "returning");
        const sent: RecoveryOutcome = await sendRecoveryReturn({
          record,
          privateKey: await key(),
          node,
          build: EMERGENCY_BUILD,
          origin: currentPageOrigin(),
          opinion: (() => {
            const key = `${record.id} ${node.endpoint}`;
            const found =
              opinions.get(key) ?? recoverySecondOpinion(record, node);
            opinions.set(key, found);
            return found;
          })(),
        });
        if (storedId && store)
          await store
            .update(storedId, { returnHash: sent.hash })
            .catch(() => undefined);
        setRecover(
          "Return sent. Waiting for its block. Keep this page open.",
          "returning",
        );
        for (let attempt = 0; attempt < 600; attempt++) {
          const confirmed = await confirmRecoveryReturn({
            record,
            outcome: sent,
            node,
            resend: attempt % 5 === 4,
          }).catch(() => null);
          if (confirmed) {
            // In a block, which can still be replaced: the copy stays,
            // marked as returned, until it is deep enough (copies.ts).
            if (storedId && store) {
              await markCopyReturned(store, storedId, sent.hash).catch(
                () => undefined,
              );
              void forgetCopyWhenSettled({ store, id: storedId, node }).then(
                (gone) => (gone ? listStored() : undefined),
              );
            }
            app.dataset.recoverReturned = confirmed.returned.toString();
            app.dataset.recoverResidual = confirmed.residual.toString();
            app.dataset.recoverHash = sent.hash;
            const symbol =
              patioNetworkByChainId(record.chainId)?.nativeCurrency.symbol ??
              "";
            return `Returned · ${formatEther(confirmed.returned)} ${symbol} back to ${shortAddress(record.operator)}. Never send to ${shortAddress(record.sessionAddress)} again.`;
          }
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
        return "The return is still not in a block. Try Recover again later.";
      });
      const text =
        outcome === "in-use"
          ? "Another tab is running this broadcast."
          : outcome;
      setRecover(text, text.startsWith("Returned") ? "returned" : "done");
      void listStored();
    } catch (cause) {
      setRecover(
        cause instanceof Error ? cause.message : "Recovery failed.",
        "error",
      );
    } finally {
      recovering = false;
    }
  }

  let loaded: ReturnType<typeof parseRecoveryFile> | null = null;
  $<HTMLInputElement>("recover-file").addEventListener("change", (event) => {
    const file = (event.target as HTMLInputElement).files?.[0];
    loaded = null;
    if (!file) return;
    void file.text().then(
      (text) => {
        try {
          loaded = parseRecoveryFile(text);
          const name = patioNetworkByChainId(loaded.record.chainId)?.name ?? "";
          recoverNode.value = DEFAULT_NODES[loaded.record.chainId] ?? "";
          setRecover(
            `${name} broadcast ${shortAddress(loaded.record.sessionAddress)}, returning to ${shortAddress(loaded.record.operator)}. Type its passphrase.`,
            "loaded",
          );
        } catch (cause) {
          setRecover(
            cause instanceof Error ? cause.message : "Not a recovery file.",
            "error",
          );
        }
      },
      () => setRecover("Could not read the file.", "error"),
    );
  });
  $("recover-button").addEventListener("click", () => {
    const file = loaded;
    if (!file) return setRecover("Load the recovery file first.", "error");
    const pass = $<HTMLInputElement>("recover-pass").value;
    setRecover("Unlocking the file…", "checking");
    void runRecovery(file.record, () => decryptRecoveryFile(file, pass));
  });
  recoverNode.value = DEFAULT_NODES[PATIO_CHAIN_IDS.amoy] ?? "";

  render();
}
