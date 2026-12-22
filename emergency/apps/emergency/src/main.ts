/** The emergency listener's page. Untrusted text (links, node and relay
 * answers) only ever reaches the DOM through textContent. */
import { patioNetworkByChainId } from "@patio/config";
import {
  decodeVoiceImagePayload,
  PatioCodec,
  PatioPacketType,
} from "@patio/protocol";
import type { DirectSessionDescriptor } from "@patio/engine/direct-hoodi";
import { DirectNodeReads } from "@patio/engine/direct-node-reads";
import { mediaHintPolicy } from "@patio/engine/media-hints";
import {
  ImageTrackPlayer,
  type ImageTrackStatus,
} from "@patio/engine/image-track-player";
import {
  DEFAULT_RELAYS,
  linkNode,
  linkNodeLabel,
  networkSupport,
  parseNodeUrl,
  parseRelays,
  parseShareLink,
} from "@patio/engine/link";
import {
  EmergencyListener,
  verifyOperator,
  type OperatorProof,
  type ReceivedPacket,
} from "@patio/engine/engine";
import { AudioSequencer } from "@patio/engine/sequencer";
import { AudioPlayer, audioPlaybackSupported } from "./player";
import { initBroadcast } from "./broadcast-ui";
import { pageCids } from "./cid";

declare const __PATIO_BUILD__: string;

const $ = <T extends HTMLElement>(id: string) => {
  const element = document.getElementById(id);
  if (!element) throw Error(`Missing #${id}`);
  return element as T;
};

const app = $("app");
const linkForm = $<HTMLFormElement>("link-form");
const linkInput = $<HTMLTextAreaElement>("link-input");
const linkError = $("link-error");
const details = $("details");
const nodeInput = $<HTMLInputElement>("node-input");
const nodeNote = $("node-note");
const relayInput = $<HTMLTextAreaElement>("relay-input");
const listenButton = $<HTMLButtonElement>("listen-button");
const stopButton = $<HTMLButtonElement>("stop-button");
const listenError = $("listen-error");
const statusLine = $("status");
const audio = $<HTMLAudioElement>("audio");
const canvas = $<HTMLCanvasElement>("images");
const imageNote = $("image-note");

$("build-id").textContent = __PATIO_BUILD__
  ? __PATIO_BUILD__.slice(0, 12)
  : "not stamped";
void showOwnCid();

/** This page's folder CID, from its own bytes at this address: what
 * patiofm.eth's content hash should be. Only over https, where the page can
 * read itself; a saved file is checked with ipfs instead. */
async function showOwnCid() {
  const target = $("build-cid");
  if (location.protocol === "file:") {
    target.textContent = "CID: opened from a file, check it with ipfs";
    return;
  }
  try {
    const response = await fetch(`${location.origin}${location.pathname}`, {
      cache: "force-cache",
      credentials: "omit",
    });
    if (!response.ok) throw Error(String(response.status));
    const cids = await pageCids(new Uint8Array(await response.arrayBuffer()));
    if (!cids) throw Error("Too large");
    target.textContent = `folder ${cids.folder}`;
    target.classList.add("mono");
    target.title = `File CID ${cids.file}`;
    app.dataset.cid = cids.folder;
  } catch {
    target.textContent = "CID unknown here";
  }
}
relayInput.value = DEFAULT_RELAYS.join("\n");

let session: DirectSessionDescriptor | null = null;
/** The node the open link names, or null. */
let linkedNode: string | null = null;
let listener: EmergencyListener | null = null;
let player: AudioPlayer | null = null;
let sequencer: AudioSequencer | null = null;
let images: ImageTrackPlayer | null = null;
let renderFrame: number | null = null;
let proofRun = 0;
let listenStartedAt = 0;
let firstPacketAt: number | null = null;
let firstAudioAt: number | null = null;
let unsupportedVideo = false;

/** How long with nothing at all before the page says the node may be the
 * wrong one: a broadcast's first packet takes about 6 s, plus the delay of
 * its first block of hints. */
const NODE_MISS_SECONDS = 25;

const short = (value: string) =>
  value.length > 18 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value;

function show(element: HTMLElement, text: string | null) {
  element.textContent = text ?? "";
  element.hidden = !text;
}

function setData(key: string, value: string | number | null) {
  if (value === null) delete app.dataset[key];
  else app.dataset[key] = String(value);
}

function setProof(proof: OperatorProof | "checking") {
  const pill = $("detail-proof");
  pill.className = "pill";
  if (proof === "verified") {
    pill.textContent = "Verified";
    pill.classList.add("is-ok");
  } else if (proof === "checking") {
    pill.textContent = "Checking…";
  } else {
    pill.textContent = "Unverified";
    pill.title =
      proof === "no-proof"
        ? "The link has no funding proof."
        : "The link's funding proof did not check out.";
    pill.classList.add("is-warn");
  }
  setData("operator", proof);
}

/** The link's details, and the node field for its network. */
function openLink(text: string) {
  stopListening();
  const parsed = parseShareLink(text);
  session = parsed;
  details.hidden = !parsed;
  $("link-more").hidden = !parsed;
  if (!parsed) {
    show(
      linkError,
      text.trim()
        ? "That is not a Patio link. Paste the whole link."
        : "Paste a Patio link first.",
    );
    listenButton.disabled = true;
    setData("state", "idle");
    return;
  }
  show(linkError, null);
  const support = networkSupport(parsed.chainId);
  $("detail-network").textContent = `${support.name} (chain ${parsed.chainId})`;
  $("detail-operator").textContent = parsed.operator;
  $("detail-session").textContent = parsed.sessionAddress;
  $("detail-stream").textContent = parsed.streamId;
  $("detail-hints").textContent = parsed.mediaHintAuthor
    ? `Pinned to ${short(parsed.mediaHintAuthor)}`
    : "Any key (older link)";
  $("detail-state").textContent = "Not listening";
  setData("hintKey", parsed.mediaHintAuthor ? "pinned" : "none");
  // A broadcaster on its own node names it in the link (link.ts).
  linkedNode = linkNode(text);
  nodeInput.value = linkedNode ?? support.defaultNode;
  const label = linkNodeLabel(text);
  show(
    nodeNote,
    linkedNode
      ? "From the link: the node this broadcaster sends to."
      : label && label !== "publicnode"
        ? `The link says this broadcast is on the node "${label}". If you hear nothing here, ask the broadcaster for that node's address.`
        : support.note,
  );
  showNode();
  // No node at all for this network: open the settings so the person sees
  // they need the broadcaster's.
  $<HTMLDetailsElement>("connection").open = !nodeInput.value;
  if (!mediaHintPolicy(parsed)) {
    show(
      listenError,
      "This broadcast can't be followed without Patio's servers.",
    );
    listenButton.disabled = true;
    return;
  }
  show(listenError, null);
  listenButton.disabled = false;
  setData("state", "ready");
  statusLine.textContent = "Ready. Press Listen.";
  void checkOperator(parsed);
}

/** The node line in the link's details: which node, and where from. */
function showNode() {
  const url = parseNodeUrl(nodeInput.value);
  const standard = session ? networkSupport(session.chainId).defaultNode : "";
  const from = !url
    ? "none"
    : url === parseNodeUrl(linkedNode ?? "")
      ? "link"
      : url === parseNodeUrl(standard)
        ? "public"
        : "own";
  $("detail-node").textContent = url
    ? `${new URL(url).host} · ${{ link: "the broadcaster's, from the link", public: "public", own: "yours" }[from as "link" | "public" | "own"]}`
    : "None yet: enter one under Node and relays";
  setData("node", from);
}

async function checkOperator(target: DirectSessionDescriptor) {
  const run = ++proofRun;
  const url = parseNodeUrl(nodeInput.value);
  if (!target.funding) return setProof("no-proof");
  if (!url) return setProof("unverified");
  setProof("checking");
  const proof = await verifyOperator(new DirectNodeReads(url), target);
  if (run === proofRun && session === target) setProof(proof);
}

function renderImages() {
  renderFrame = requestAnimationFrame(renderImages);
  images?.render(audio.currentTime * 1_000);
}

function imageStatus(status: ImageTrackStatus) {
  canvas.hidden = status !== "showing";
  setData("images", status);
  show(
    imageNote,
    status === "unsupported"
      ? "This browser cannot decode the broadcast's images; the voice plays on its own."
      : null,
  );
}

function deliver({ packet }: ReceivedPacket) {
  firstPacketAt ??= Date.now();
  setData("firstPacketAt", firstPacketAt);
  if (
    packet.codec === PatioCodec.WEBM_VP8_OPUS ||
    packet.codec === PatioCodec.WEBM_VP9_OPUS
  ) {
    // Patio's older multiplexed video: not played here.
    if (!unsupportedVideo) {
      unsupportedVideo = true;
      show(
        listenError,
        "This broadcast uses Patio's older video format, which the emergency listener cannot play. Packets are still received and checked.",
      );
    }
    return;
  }
  let payload = packet.payload;
  if (packet.codec === PatioCodec.OPUS_WEBM_IMAGES) {
    try {
      const decoded = decodeVoiceImagePayload(packet.payload);
      payload = decoded.audio;
      if (!images) {
        images = new ImageTrackPlayer(canvas, imageStatus);
        imageStatus("waiting");
        renderFrame ??= requestAnimationFrame(renderImages);
      }
      images.push(decoded.image);
    } catch {
      return; // A malformed voice + image payload plays nothing.
    }
  }
  sequencer?.push(
    packet.sequence,
    packet.type === PatioPacketType.START,
    payload,
  );
}

function updateStatus() {
  if (!listener) return;
  const { stats, state } = listener;
  setData("state", state);
  setData("packets", stats.packets);
  setData("gaps", stats.gaps);
  setData("fromPool", stats.fromPool);
  setData("fromNostr", stats.fromNostr);
  setData("invalid", stats.invalid);
  setData("audioSeconds", audio.currentTime.toFixed(1));
  $("stat-packets").textContent = String(stats.packets);
  $("stat-gaps").textContent = String(stats.gaps);
  $("stat-pool").textContent = String(stats.fromPool);
  $("stat-nostr").textContent = String(stats.fromNostr);
  $("stat-invalid").textContent = String(stats.invalid);
  if (state !== "waiting") setData("nodeMiss", null);
  let text: string;
  if (state === "connecting") text = "Checking the node…";
  else if (state === "error") text = listener.error ?? "Something went wrong.";
  else if (state === "ended")
    text = listener.endEvidence?.returnConfirmed
      ? "Ended. The broadcaster closed it."
      : "Ended.";
  else if (state === "waiting") {
    // Nothing from the node yet. Packets wait only in the mempool of the
    // node they were sent to: after a while, say so plainly.
    const waited = (Date.now() - listenStartedAt) / 1_000;
    text =
      waited < NODE_MISS_SECONDS
        ? "Waiting for sound…"
        : stats.hintsReceived > 0
          ? "Relays point to packets, but this node has none of them. The broadcaster sends to another node, or to another machine of this public node. Ask which node, and use it under Node and relays."
          : "Nothing yet. If the broadcast is live, the broadcaster may send to another node. Ask which node, and use it under Node and relays.";
    setData(
      "nodeMiss",
      waited < NODE_MISS_SECONDS
        ? null
        : stats.hintsReceived > 0
          ? "hinted"
          : "silent",
    );
  } else {
    const quiet =
      stats.lastPacketAt === null
        ? 0
        : Math.round((performance.now() - stats.lastPacketAt) / 1_000);
    text = quiet > 15 ? `Live · no new sound for ${quiet} s` : "Live";
  }
  statusLine.textContent = text;
  $("detail-state").textContent =
    state === "live" ? "Live" : state === "ended" ? "Ended" : text;
}

function stopListening() {
  listener?.stop();
  listener = null;
  player?.close();
  player = null;
  sequencer = null;
  images?.close();
  images = null;
  if (renderFrame !== null) cancelAnimationFrame(renderFrame);
  renderFrame = null;
  canvas.hidden = true;
  unsupportedVideo = false;
  stopButton.disabled = true;
  listenButton.disabled = session === null;
}

function startListening() {
  show(listenError, null);
  const target = session;
  if (!target) return;
  const nodeUrl = parseNodeUrl(nodeInput.value);
  if (!nodeUrl) {
    show(
      listenError,
      "Enter the node's https:// URL (no username or password in it).",
    );
    return;
  }
  const { relays, refused } = parseRelays(relayInput.value);
  if (refused.length)
    show(
      listenError,
      `Ignored relay entries (only wss:// URLs, at most six): ${refused.join(", ")}`,
    );
  if (!audioPlaybackSupported()) {
    show(
      listenError,
      "This browser cannot play Patio's audio (WebM Opus through MediaSource).",
    );
    return;
  }
  stopListening();
  void checkOperator(target);
  const profile = patioNetworkByChainId(target.chainId);
  listenStartedAt = Date.now();
  firstPacketAt = null;
  firstAudioAt = null;
  setData("listenAt", listenStartedAt);
  setData("firstPacketAt", null);
  setData("firstAudioAt", null);
  setData("endedAt", null);
  $("stat-first-audio").textContent = "–";
  const node = new DirectNodeReads(nodeUrl);
  const audioPlayer = new AudioPlayer(audio, {
    startup:
      target.transportMode === "classic-v2"
        ? profile?.playback?.audioStartup
        : undefined,
    firstAudio: () => {
      firstAudioAt = Date.now();
      setData("firstAudioAt", firstAudioAt);
      $("stat-first-audio").textContent =
        `${((firstAudioAt - listenStartedAt) / 1_000).toFixed(1)} s after Listen`;
    },
    problem: (message) => {
      if (message) show(listenError, message);
    },
    blocked: () =>
      show(
        listenError,
        "The browser held the sound back. Press play on the audio controls.",
      ),
  });
  player = audioPlayer;
  // Opened inside the click, so the browser lets it play.
  audioPlayer.start();
  sequencer = new AudioSequencer({
    reorderWaitMs: profile?.playback?.audioReorderWaitMs ?? 0,
    emit: (chunk) => audioPlayer.push(chunk),
  });
  const reception = new EmergencyListener({
    session: target,
    node,
    relays,
    pollMs: profile?.transport.timing?.listenerPollMs ?? 750,
    deliver,
    changed: updateStatus,
    ended: () => {
      setData("endedAt", Date.now());
      sequencer?.end();
      audioPlayer.end();
    },
  });
  listener = reception;
  stopButton.disabled = false;
  listenButton.disabled = true;
  updateStatus();
  void reception.start().then(() => {
    if (reception.state === "error") {
      listenButton.disabled = false;
      stopButton.disabled = true;
      player?.close();
      player = null;
    }
  });
}

linkForm.addEventListener("submit", (event) => {
  event.preventDefault();
  openLink(linkInput.value);
});
listenButton.addEventListener("click", startListening);
stopButton.addEventListener("click", () => {
  stopListening();
  statusLine.textContent = "Stopped.";
  setData("state", "stopped");
});
nodeInput.addEventListener("change", () => {
  showNode();
  if (session) void checkOperator(session);
});
// Refresh "no new packet for N s" and the audio clock.
setInterval(updateStatus, 1_000);

// Listen or Broadcast: two views of one page.
const tabs = {
  listen: { tab: $("tab-listen"), view: $("listen-view") },
  broadcast: { tab: $("tab-broadcast"), view: $("broadcast-view") },
};
function selectMode(mode: keyof typeof tabs) {
  for (const [name, { tab, view }] of Object.entries(tabs)) {
    const selected = name === mode;
    tab.setAttribute("aria-selected", String(selected));
    view.hidden = !selected;
  }
  app.dataset.mode = mode;
}
tabs.listen.tab.addEventListener("click", () => selectMode("listen"));
tabs.broadcast.tab.addEventListener("click", () => selectMode("broadcast"));
initBroadcast(app);

// A link in this page's own address (…/patio-emergency.html#station=… or
// ?station=…) is filled in; listening still waits for the person.
// #broadcast and #recover open those views.
const own =
  location.hash.length > 1 ? location.hash.slice(1) : location.search.slice(1);
if (own === "broadcast" || own === "recover") {
  selectMode("broadcast");
  if (own === "recover") $<HTMLDetailsElement>("recover-details").open = true;
} else if (own && parseShareLink(`?${own}`)) {
  linkInput.value = `?${own}`;
  openLink(linkInput.value);
}
