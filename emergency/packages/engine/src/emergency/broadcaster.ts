/** Broadcasting from the emergency file, straight to one node (phase 4b,
 * docs/emergency-broadcaster.md). No Patio route, no wallet: the deposit
 * arrives by transfer from anywhere, the session key signs in this page, and
 * the stream closes by the bounded return at the gap nonce.
 *
 * What protects the funds is the app's own code: ClassicSession owns every
 * signature (here with `closeByReturnOnly`, so seals and the release are
 * signed but can never be sent), the shared send policy checks every raw
 * transaction before the node sees it, and the gate (gate.ts) decides
 * whether this page may broadcast at all. This file is the order of steps
 * and what the page shows; it holds no rule of its own about money. */
import { bytesToHex, formatEther, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { patioNetworkByChainId, type PatioNetworkProfile } from "@patio/config";
import { mediaPacketPolicy } from "@patio/ethereum";
import {
  createStreamId,
  encodePatioPacket,
  PatioCodec,
  PatioPacketType,
} from "@patio/protocol";
import {
  ClassicSession,
  type CancellationReview,
  type ClassicRpc,
} from "../classic-session";
import {
  assertClassicPlanMatches,
  checkClassicSend,
  reviewClassicSession,
} from "../classic-send-policy";
import { createRequiredDirectPlan } from "../direct-plan";
import {
  assertReturnPlanFitsNetwork,
  createPatioReturnPlan,
  snapshotReturnRecipient,
} from "../atomic-public-setup";
import {
  directSessionUrl,
  type BrowserEthereumRpc,
  type DirectSessionDescriptor,
} from "../direct-hoodi";
import type { HoodiBetaContext } from "../hoodi-beta";
import {
  DEPOSIT_POLL_MS,
  depositAmountWei,
  depositUri,
  findDepositTransactions,
  parseReturnAddress,
  returnAccountProblem,
  shortReturnAddress,
  type FoundDeposit,
} from "../fund-by-transfer";
import { operatorFundedSession } from "../operator-proof";
import { forgetCopyWhenSettled, markCopyReturned } from "./copies";
import {
  recoverySessionRecord,
  type RecoverableSession,
} from "../session-recovery";
import {
  createMediaHintKey,
  createNostrHintPublisher,
  type NostrHintPublisher,
  type NostrHintPublishOutcome,
} from "../nostr-media-hints";
import { WebmAudioPacketizer } from "../webm-audio-packetizer";
import { frameWebmAudioPayload } from "../webm";
import {
  dwellClassicMedia,
  observeClassicMedia,
  pacedAudioHoldMs,
} from "../classic-media-observation";
import { assertEmergencyBroadcastAllowed, type PageOrigin } from "./gate";
import { linkNodeFor, type LinkNode } from "../link";
import { NodeRpc } from "../node-rpc";
import { SecondOpinion, witnessUrls } from "../witness";
import type { RecoveryStore } from "../storage";
import { encryptRecoveryFile, type RecoveryRecord } from "../recovery-file";

/** Where listeners open the link; the emergency listener accepts any host. */
export const LISTENER_ORIGIN = "https://patio.fm";

export type BroadcastPhase =
  | "idle"
  | "checking"
  | "recovery-file"
  | "deposit"
  | "confirming"
  | "ready"
  | "live"
  | "stopping"
  | "closing"
  | "returning"
  | "closed"
  | "cancel-review"
  | "cancelling"
  | "cancelled"
  | "held"
  | "error";

export interface BroadcastSetup {
  chainId: number;
  nodeUrl: string;
  returnAddress: string;
  durationSeconds: number;
  relays: readonly string[];
}

/** The microphone, as the broadcaster drives it (capture.ts; tests fake). */
export interface AudioCapture {
  /** Records in slices of `timesliceMs`; `ended` once after the last. */
  start(
    timesliceMs: number,
    data: (bytes: Uint8Array) => void,
    ended: () => void,
    /** A first slice above this is recorded again at a lower rate. */
    maxSliceBytes?: number,
  ): void;
  stop(): void;
}

export interface BroadcasterDeps {
  build: boolean;
  origin: PageOrigin;
  /** null: no storage here, so a recovery file is mandatory. */
  store: RecoveryStore | null;
  node?: (url: string) => NodeRpc;
  /** Other nodes asked before money moves (witness.ts); tests override. */
  witnesses?: (chainId: number, chosen: string) => NodeRpc[];
  /** How long silent witnesses are waited for (witness.ts). */
  silenceGraceMs?: number;
  publisher?: (
    relays: readonly string[],
    secretKey: Uint8Array,
    outcome: (outcome: NostrHintPublishOutcome) => void,
  ) => NostrHintPublisher;
  privateKey?: () => Hex;
  lock?: (id: string) => () => void;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  changed?: () => void;
  depositPollMs?: number;
  /** Close: the listener margin, and the wait between return checks. */
  listenerMarginMs?: number;
  confirmPollMs?: number;
  retryMs?: number;
  /** After the end: the wait between checks of the return's depth. */
  settlePollMs?: number;
  /** Tests: false skips the paced hold after each packet. */
  paced?: boolean;
}

export interface BroadcastStats {
  packets: number;
  hintsPublished: number;
  hintsFailed: number;
  queued: number;
  dropped: number;
  startedAt: number | null;
  stoppedAt: number | null;
}

export interface BroadcastResult {
  kind: "closed" | "cancelled" | "cancelled-empty";
  returned: bigint;
  residual: bigint | null;
  hash: Hex | null;
}

const short = (address: Address) => shortReturnAddress(address);

export class EmergencyBroadcaster {
  public phase: BroadcastPhase = "idle";
  public error: string | null = null;
  public notice: string | null = null;
  public profile: PatioNetworkProfile | null = null;
  public classic: ClassicSession | null = null;
  public descriptor: DirectSessionDescriptor | null = null;
  public listenerUrl: string | null = null;
  /** Whether the listener link names this broadcast's node (link.ts). */
  public linkNode: LinkNode | null = null;
  public deposit: {
    required: bigint;
    amount: bigint;
    uri: string;
    received: bigint;
    shownAt: number;
    detectedAt: number | null;
    proofHash: Hex | null;
    deposits: FoundDeposit[];
  } | null = null;
  public cancelReview: CancellationReview | null = null;
  public result: BroadcastResult | null = null;
  public readonly stats: BroadcastStats = {
    packets: 0,
    hintsPublished: 0,
    hintsFailed: 0,
    queued: 0,
    dropped: 0,
    startedAt: null,
    stoppedAt: null,
  };
  public record: RecoveryRecord | null = null;
  public storedId: string | null = null;
  /** After the end: resolves true once the copy could be dropped. */
  public copySettling: Promise<boolean> | null = null;
  public recoveryFileSaved = false;
  public node: NodeRpc | null = null;
  /** The last second opinion: the witness host that agreed, "none" when
   * none answered, null before any return or cancellation review. */
  public witness: string | null = null;
  public plannedSeconds = 0;
  public setup: BroadcastSetup | null = null;
  private privateKey: Hex | null = null;
  private context: HoodiBetaContext | null = null;
  private hintKey: { secretKey: Uint8Array; publicKey: string } | null = null;
  private totalPackets = 0;
  private replacements = 0;
  private sequence = 0;
  private packetizer = new WebmAudioPacketizer();
  private processing: Promise<void> = Promise.resolve();
  private capture: AudioCapture | null = null;
  private publisher: NostrHintPublisher | null = null;
  private releaseLock: () => void = () => {};
  private closeStarted = false;
  private captureTimer: ReturnType<typeof setTimeout> | undefined;
  private depositRun = 0;
  private lastBlock = 0n;
  private lastBalance = 0n;
  private readonly reads = new AbortController();
  private secondOpinion: SecondOpinion | null = null;

  public constructor(private readonly deps: BroadcasterDeps) {}

  private get now() {
    return this.deps.now ?? (() => Date.now());
  }
  private wait(ms: number) {
    return (
      this.deps.wait ??
      ((value: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, value)))
    )(ms);
  }
  private changed() {
    try {
      this.deps.changed?.();
    } catch {
      /* The page never interrupts the broadcast. */
    }
  }
  private set(phase: BroadcastPhase, error: string | null = null) {
    this.phase = phase;
    this.error = error;
    this.changed();
  }

  /** Everything before the deposit address: checks, key, plan, the signed
   * (never sent) seals and release, the link and the recovery copy. Nothing
   * here moves money; any failure leaves nothing at stake. */
  public async prepare(setup: BroadcastSetup): Promise<void> {
    if (this.phase !== "idle" && this.phase !== "error") return;
    this.set("checking");
    this.notice = null;
    try {
      await this.prepareSession(setup);
    } catch (cause) {
      this.classic = null;
      this.privateKey = null;
      this.set(
        "error",
        cause instanceof Error ? cause.message : "Setup failed.",
      );
    }
  }

  private async prepareSession(setup: BroadcastSetup) {
    const profile = patioNetworkByChainId(setup.chainId);
    if (!profile || profile.transport.closure?.mode !== "return-at-gap")
      throw Error("Choose Polygon Amoy or Gnosis Chiado.");
    const returnAddress = parseReturnAddress(setup.returnAddress);
    if (!returnAddress.ok) throw Error(returnAddress.reason);
    const operator = returnAddress.address;
    const maximum = profile.transport.timing?.maximumCaptureSeconds ?? 600;
    if (
      !Number.isInteger(setup.durationSeconds) ||
      setup.durationSeconds < 30 ||
      setup.durationSeconds > maximum
    )
      throw Error(`Choose between 30 seconds and ${maximum / 60} minutes.`);
    const plain = this.deps.node?.(setup.nodeUrl) ?? new NodeRpc(setup.nodeUrl);
    let nodeChainId: number | null = null;
    try {
      nodeChainId = await plain.chainId();
    } catch {
      throw Error(
        "The node did not answer. Check the URL, or that it allows browser requests (CORS).",
      );
    }
    if (nodeChainId !== profile.chainId)
      throw Error(`This node is on chain ${nodeChainId}, not ${profile.name}.`);
    const [base, tip, returnCode] = await Promise.all([
      plain.latestBaseFee(),
      plain.priorityFee(),
      plain.code(operator),
    ]);
    const problem = returnAccountProblem(returnCode);
    if (problem) throw Error(problem);
    const media = mediaPacketPolicy(profile, "audio");
    const plan = createRequiredDirectPlan(
      base,
      tip,
      setup.durationSeconds,
      profile.safety.maximumSessionExposureWei,
      media.durationMs,
      profile,
      "classic-per-nonce-v2",
      media.gas,
    );
    if (!plan || plan.feePlan.affordableDurationSeconds < setup.durationSeconds)
      throw Error(
        `${profile.name} fees are too high for this length right now. Try a shorter one.`,
      );
    const { feePlan, replacementsPerWindow } = plan;
    const returnPlan = createPatioReturnPlan({
      recipient: operator,
      recipientSnapshot: snapshotReturnRecipient(returnCode),
      feePlan,
    });
    assertReturnPlanFitsNetwork(returnPlan, profile);
    if (returnPlan.requiredFundingWei > plan.requiredFundingWei)
      throw Error("The return reserve needs a new plan. Try again.");
    const privateKey = this.deps.privateKey?.() ?? generatePrivateKey();
    const account = privateKeyToAccount(privateKey);
    const descriptor: DirectSessionDescriptor = {
      version: 1,
      chainId: profile.chainId,
      operator,
      sessionAddress: account.address,
      streamId: createStreamId(),
      nonceStart: "0",
    };
    // The plan as the policy sees it: recomputed from these numbers on
    // every check, so nothing can raise a cap after the deposit screen.
    const context: HoodiBetaContext = {
      descriptor,
      plan: {
        duration: setup.durationSeconds,
        base: feePlan.baseFeePerGasWei.toString(),
        tip: tip.toString(),
        funding: plan.requiredFundingWei.toString(),
        mediaMode: "audio",
      },
    };
    assertClassicPlanMatches(context, profile, plan);
    const upstream = <T>(method: string, params: unknown[]) =>
      plain.request<T>(method, params);
    const node = plain.withPolicy(async (raw) => {
      await checkClassicSend([raw], context, {
        profile,
        upstream,
        videoEnabled: false,
        closeByReturnOnly: true,
      });
    });
    const classic = new ClassicSession({
      attemptId: `patio-emergency-${crypto.randomUUID()}`,
      account,
      operator,
      chainId: profile.chainId,
      g: 0n,
      plan: feePlan,
      replacements: replacementsPerWindow,
      returnPlan,
      fromBlock: await plain.blockNumber(),
      confirmationPollMs: profile.transport.timing?.confirmationPollMs ?? 2_000,
      clients: {
        read: node as ClassicRpc,
        send: node as ClassicRpc,
        observer: node as unknown as BrowserEthereumRpc,
      },
      funding: "transfer",
      closeByReturnOnly: true,
    });
    // As the app: seals and release are signed now (the return's review
    // counts them) and stay in this page. closeByReturnOnly refuses them.
    const empty = {
      chainId: profile.chainId,
      type: "eip1559" as const,
      to: account.address,
      value: 0n,
      data: "0x" as const,
      gas: 21_000n,
      maxFeePerGas: feePlan.sealMaxFeePerGasWei,
      maxPriorityFeePerGas: feePlan.sealPriorityFeePerGasWei,
    };
    for (let window = 0; window < feePlan.windows; window++)
      await classic.sign("seal", { ...empty, nonce: 1 + window }, window);
    await classic.sign("release", { ...empty, nonce: 0 });
    descriptor.transportMode = "classic-v2";
    descriptor.classicEnd = {
      mediaNonceEnd: (classic.sweepNonce - 1n).toString(),
      releaseHash: classic.signatures.find((s) => s.role === "release")!.hash,
    };
    // The gate: this build, this network, one https node that answered for
    // this chain and for the session's pool, this page's origin.
    let poolAnswered = false;
    try {
      await plain.txpoolContentFrom(account.address);
      poolAnswered = true;
    } catch {
      poolAnswered = false;
    }
    assertEmergencyBroadcastAllowed({
      build: this.deps.build,
      chainId: profile.chainId,
      senderUrl: node.endpoint,
      observerUrl: node.endpoint,
      nodeChainId,
      poolAnswered,
      session: classic,
      origin: this.deps.origin,
    });
    // The server's review, here: a fresh session, a plain return account,
    // fees inside the funding cap; and the close's caps hold right now.
    await reviewClassicSession(context, profile, upstream, false);
    if (
      (await plain.latestBaseFee()) + feePlan.sealPriorityFeePerGasWei >
      feePlan.sealMaxFeePerGasWei
    )
      throw Error(
        `${profile.name} fees rose above this broadcast's close limit. Try again.`,
      );
    const hintKey = createMediaHintKey();
    const link = new URL(
      directSessionUrl(LISTENER_ORIGIN, {
        ...descriptor,
        mediaHintAuthor: hintKey.publicKey,
      }),
    );
    link.searchParams.set("mode", "audio");
    // Packets wait only in this node's mempool: an own node goes in the
    // link (when its address holds no key), so listeners read the same one.
    const linkNode = linkNodeFor(profile.chainId, node.endpoint);
    if (linkNode.node) link.searchParams.set("rpc", linkNode.node);
    const required = returnPlan.requiredFundingWei;
    const record = recoverySessionRecord({
      id: classic.input.attemptId,
      createdAtMs: this.now(),
      chainId: profile.chainId,
      operator,
      sessionAddress: account.address,
      g: 0n,
      plan: feePlan,
      fundingAmountWei: required,
      betaContext: structuredClone(context),
      listenerUrl: link.toString(),
      encryptedKey: { iv: "", data: "" },
      fundingMode: "transfer",
    });
    const { encryptedKey: _none, ...publicRecord } = record;
    void _none;
    // Survive a closed page: in this browser's storage when it has one.
    if (this.deps.store) {
      await this.deps.store.save({
        ...record,
        encryptedKey: await this.deps.store.encrypt(privateKey),
      });
      this.storedId = record.id;
    }
    this.releaseLock = (this.deps.lock ?? (() => () => {}))(record.id);
    this.profile = profile;
    this.node = node;
    this.classic = classic;
    this.descriptor = descriptor;
    this.context = context;
    this.privateKey = privateKey;
    this.hintKey = hintKey;
    this.listenerUrl = link.toString();
    this.linkNode = linkNode.kind;
    this.record = publicRecord;
    this.setup = setup;
    this.replacements = replacementsPerWindow;
    this.totalPackets = feePlan.windows * replacementsPerWindow;
    this.plannedSeconds = Math.floor(
      (this.totalPackets * media.durationMs) / 1_000,
    );
    const amount = depositAmountWei(required);
    this.deposit = {
      required,
      amount,
      uri: depositUri({
        session: account.address,
        chainId: profile.chainId,
        valueWei: amount,
      }),
      received: 0n,
      shownAt: 0,
      detectedAt: null,
      proofHash: null,
      deposits: [],
    };
    this.lastBlock = classic.input.fromBlock;
    // Without storage the deposit address waits for the recovery file.
    if (this.deps.store) this.showDeposit();
    else this.set("recovery-file");
  }

  /** The recovery file's text, under the person's passphrase. */
  public async recoveryFile(passphrase: string): Promise<string> {
    if (!this.record || !this.privateKey) throw Error("Nothing to save yet.");
    return encryptRecoveryFile(this.record, this.privateKey, passphrase);
  }

  /** The person saved the file: only now the deposit address appears. */
  public recoveryFileDone() {
    this.recoveryFileSaved = true;
    if (this.phase === "recovery-file") this.showDeposit();
    else this.changed();
  }

  private showDeposit() {
    if (!this.deposit) return;
    this.deposit.shownAt ||= this.now();
    this.set("deposit");
    void this.pollDeposit();
  }

  /** Reads the session's balance until it covers the plan; each rise is
   * searched (bounded) for the transaction that paid it. */
  private async pollDeposit() {
    const run = ++this.depositRun;
    const classic = this.classic!;
    const node = this.node!;
    const address = classic.input.account.address;
    while (this.phase === "deposit" && run === this.depositRun) {
      try {
        const block = await node.request<{ number: Hex }>(
          "eth_getBlockByNumber",
          ["latest", false],
        );
        const height = BigInt(block.number);
        const balance = BigInt(
          await node.request<Hex>("eth_getBalance", [address, block.number]),
        );
        if (this.phase !== "deposit" || run !== this.depositRun) return;
        if (balance > this.lastBalance && height > this.lastBlock) {
          const found = await findDepositTransactions({
            read: node,
            session: address,
            after: this.lastBlock,
            before: this.lastBalance,
            upTo: height,
          });
          for (const deposit of found.deposits)
            if (!this.deposit!.deposits.some((d) => d.hash === deposit.hash))
              this.deposit!.deposits.push(deposit);
        }
        if (height >= this.lastBlock) {
          this.lastBlock = height;
          this.lastBalance = balance;
        }
        if (this.phase !== "deposit" || run !== this.depositRun) return;
        if (this.deposit!.received !== balance) {
          this.deposit!.received = balance;
          this.changed();
        }
        if (balance >= this.deposit!.required) {
          await this.completeFunding();
          if (this.phase !== "deposit") return;
        }
      } catch {
        // A failed read is read again; the deposit screen stays.
      }
      await this.wait(this.deps.depositPollMs ?? DEPOSIT_POLL_MS);
    }
  }

  /** The deposit covers the plan: reconcile it (read-only) and add the
   * operator proof when the return address itself sent it. */
  private async completeFunding() {
    const classic = this.classic!;
    const deposit = this.deposit!;
    const descriptor = this.descriptor!;
    this.set("confirming");
    let proof: FoundDeposit | null = null;
    try {
      for (const found of deposit.deposits)
        if (
          found.from.toLowerCase() === descriptor.operator.toLowerCase() &&
          (await operatorFundedSession({
            transaction: found.transaction,
            fundingHash: found.hash,
            chainId: descriptor.chainId,
            operator: descriptor.operator,
            session: descriptor.sessionAddress,
          }))
        ) {
          proof = found;
          break;
        }
      const funded = await classic.reconcileTransferFunding(
        deposit.required,
        [
          ...(proof ? [proof.hash] : []),
          ...deposit.deposits
            .filter((found) => found !== proof)
            .map((found) => found.hash),
        ].slice(0, 16),
      );
      deposit.received = funded;
    } catch {
      this.set("deposit"); // Read again on the next poll; nothing was signed.
      return;
    }
    deposit.detectedAt = this.now();
    deposit.proofHash = proof?.hash ?? null;
    if (proof && this.listenerUrl) {
      const link = new URL(this.listenerUrl);
      link.searchParams.set("fund", proof.hash);
      this.listenerUrl = link.toString();
    }
    if (this.storedId && this.deps.store)
      void this.deps.store
        .update(this.storedId, {
          fundingAmountWei: deposit.received.toString(),
          ...(this.listenerUrl ? { listenerUrl: this.listenerUrl } : {}),
          ...(proof ? { fundingHash: proof.hash } : {}),
        })
        .catch(() => undefined);
    this.set("ready");
  }

  /** Start: the gate again, the capture claim, the microphone, the relays. */
  public async start(capture: AudioCapture): Promise<void> {
    if (this.phase !== "ready") return;
    const classic = this.classic!;
    const node = this.node!;
    try {
      let poolAnswered = false;
      try {
        await node.txpoolContentFrom(classic.input.account.address);
        poolAnswered = true;
      } catch {
        poolAnswered = false;
      }
      assertEmergencyBroadcastAllowed({
        build: this.deps.build,
        chainId: classic.input.chainId,
        senderUrl: node.endpoint,
        observerUrl: node.endpoint,
        nodeChainId: await node.chainId(),
        poolAnswered,
        session: classic,
        origin: this.deps.origin,
      });
      classic.claimCapture();
    } catch (cause) {
      this.error =
        cause instanceof Error ? cause.message : "Start is not available.";
      this.changed();
      return;
    }
    const relays = this.setup?.relays ?? [];
    const factory =
      this.deps.publisher ??
      ((list, secretKey, outcome) =>
        createNostrHintPublisher({ relays: list, secretKey, outcome }));
    this.publisher = factory(relays, this.hintKey!.secretKey, (outcome) => {
      if (outcome.outcome === "published") this.stats.hintsPublished++;
      else this.stats.hintsFailed++;
    });
    this.capture = capture;
    this.stats.startedAt = this.now();
    this.set("live");
    const media = mediaPacketPolicy(this.profile!, "audio");
    try {
      capture.start(
        media.durationMs,
        (bytes) => this.enqueue(bytes),
        () => {
          this.stats.stoppedAt ??= this.now();
          void this.processing.finally(() => void this.closeByReturn());
        },
        // Room for the packet's framing around the recorded bytes.
        media.maxPayloadBytes - 256,
      );
    } catch (cause) {
      // Nothing was recorded: the close still returns everything.
      this.error =
        cause instanceof Error ? cause.message : "Microphone failed.";
      void this.closeByReturn();
      return;
    }
    // Capture follows the planned length, not the speed of sends.
    const limitMs = Math.min(
      this.totalPackets * media.durationMs,
      (this.profile!.transport.timing?.maximumCaptureSeconds ?? Infinity) *
        1_000,
    );
    this.captureTimer = setTimeout(() => this.stop(), limitMs);
  }

  /** Stop: the microphone ends, queued packets finish, then the return. */
  public stop() {
    clearTimeout(this.captureTimer);
    if (this.phase !== "live") return;
    this.set("stopping");
    try {
      this.capture?.stop();
    } catch {
      void this.processing.finally(() => void this.closeByReturn());
    }
  }

  private enqueue(bytes: Uint8Array) {
    this.stats.queued++;
    this.changed();
    this.processing = this.processing
      .then(() => this.processChunk(bytes))
      .catch((cause: unknown) => {
        // The first failure freezes media (ClassicSession) and stops the
        // microphone; the return still closes the stream.
        this.classic?.freeze();
        // Stop first: its phase change would clear the reason.
        this.stop();
        this.error =
          cause instanceof Error ? cause.message : "A packet failed.";
        this.changed();
      })
      .finally(() => {
        this.stats.queued = Math.max(0, this.stats.queued - 1);
        this.changed();
      });
  }

  private async processChunk(recorded: Uint8Array): Promise<void> {
    const classic = this.classic!;
    const profile = this.profile!;
    const descriptor = this.descriptor!;
    if (classic.frozen || recorded.length === 0) {
      if (recorded.length) this.stats.dropped++;
      return;
    }
    if (this.sequence >= this.totalPackets) {
      this.stats.dropped++;
      return;
    }
    const seekable = this.packetizer.push(recorded);
    if (!seekable) return;
    if (!seekable.initializationSegment)
      throw Error("The browser did not produce WebM initialization data.");
    const payload = frameWebmAudioPayload(
      seekable.payload,
      seekable.resyncable ? seekable.initializationSegment.length : 0,
    );
    const policy = mediaPacketPolicy(profile, "audio");
    if (payload.length > policy.maxPayloadBytes)
      throw Error(`A packet is larger than ${profile.name} allows.`);
    const sequence = this.sequence;
    const window = Math.floor(sequence / this.replacements);
    const step = sequence % this.replacements;
    const plan = classic.input.plan;
    const envelope = encodePatioPacket({
      version: 1,
      type: seekable.resyncable ? PatioPacketType.START : PatioPacketType.AUDIO,
      codec: PatioCodec.OPUS_WEBM,
      flags: 0,
      streamId: descriptor.streamId,
      windowIndex: window,
      sequence,
      capturedAtMs: BigInt(this.now()),
      payload,
    });
    const raw = await classic.sign(
      "media",
      {
        chainId: descriptor.chainId,
        type: "eip1559",
        to: classic.input.account.address,
        value: 0n,
        data: bytesToHex(envelope),
        gas: plan.mediaGas,
        nonce: 1 + window,
        maxFeePerGas: plan.mediaFeeLadderWei[step]!,
        maxPriorityFeePerGas: plan.mediaPriorityFeeLadderWei[step]!,
      },
      sequence,
    );
    // The slot is spent once signed; a queued chunk never reuses it.
    this.sequence = sequence + 1;
    const sendStartedAt = performance.now();
    // classic.send → NodeRpc.sendRawTransaction → the shared policy, then
    // the node. A refusal throws here and freezes media.
    const hash = await classic.send(raw);
    this.stats.packets = this.sequence;
    this.publisher?.publish({
      version: 1,
      chainId: descriptor.chainId,
      sessionAddress: descriptor.sessionAddress,
      streamId: descriptor.streamId,
      sequence,
      transactionHash: hash,
    });
    this.changed();
    // As the app on Amoy and Chiado: hold each packet visible on the node
    // for the paced cycle before its replacement.
    const timing = profile.transport.timing;
    if (timing?.minimumReplacementDwellMs && this.deps.paced !== false) {
      const acknowledgedAt = performance.now();
      await dwellClassicMedia(
        (signal) =>
          observeClassicMedia(
            this.node!,
            classic.input.account.address,
            hash,
            signal,
          ),
        {
          signal: this.reads.signal,
          pollMs: timing.broadcasterPollMs,
          minimumVisibleMs: timing.minimumReplacementDwellMs,
          fallbackMs: timing.replacementDwellMs,
          ...(timing.audioAcceptedHoldMs === undefined
            ? {}
            : {
                acceptedHoldMs:
                  timing.audioCycleTargetMs === undefined
                    ? timing.audioAcceptedHoldMs
                    : pacedAudioHoldMs({
                        sendStartedAt,
                        acknowledgedAt,
                        cycleTargetMs: timing.audioCycleTargetMs,
                        minimumHoldMs:
                          timing.audioMinimumHoldMs ??
                          timing.audioAcceptedHoldMs,
                        backlog: this.stats.queued > 1,
                      }),
              }),
        },
      );
    }
    if (this.sequence >= this.totalPackets) this.stop();
  }

  /** The return close: media is frozen, listeners get their margin, then
   * the one bounded return at the gap nonce, reviewed and re-read just
   * before it is signed and checked again by the policy before it leaves. */
  private async closeByReturn(): Promise<void> {
    if (this.closeStarted) return;
    this.closeStarted = true;
    clearTimeout(this.captureTimer);
    const classic = this.classic!;
    const profile = this.profile!;
    this.publisher?.close();
    this.publisher = null;
    try {
      classic.beginReturnClose();
    } catch (cause) {
      classic.held = true;
      this.set(
        "held",
        cause instanceof Error ? cause.message : "The close is unavailable.",
      );
      return;
    }
    this.set("closing", this.error);
    await this.wait(
      this.deps.listenerMarginMs ??
        profile.transport.closure?.listenerMarginMs ??
        6_000,
    );
    await this.sendReturn();
  }

  private async sendReturn(): Promise<void> {
    const classic = this.classic!;
    for (let attempt = 0; !classic.heldRecoveryClaimed; attempt++) {
      try {
        const review = await classic.reviewHeldRecovery();
        await this.crossCheck(review.balance, review.block);
        await classic.recoverHeldFunds(review);
      } catch (cause) {
        if (classic.heldRecoveryClaimed) break;
        this.notice = `Waiting to return: ${(cause instanceof Error ? cause.message : "the node did not answer").replace(/\.$/, "")}. Keep this page open.`;
        this.changed();
        await this.wait(this.deps.retryMs ?? 5_000);
      }
    }
    this.notice = null;
    const signature = classic.signatures.find((s) => s.role === "recovery");
    if (signature && this.storedId && this.deps.store)
      void this.deps.store
        .update(this.storedId, { returnHash: signature.hash })
        .catch(() => undefined);
    this.set("returning", this.error);
    await this.confirmReturn();
  }

  /** Before the return or a cancellation is signed: another node must
   * see the same balance and nonce (or none answers). Throws otherwise. */
  private async crossCheck(balance: bigint, block: Hex): Promise<void> {
    const classic = this.classic!;
    this.secondOpinion ??= new SecondOpinion(
      () => {
        const chosen = this.node!.endpoint;
        return (
          this.deps.witnesses?.(classic.input.chainId, chosen) ??
          witnessUrls(classic.input.chainId, chosen).map(
            (url) =>
              this.deps.node?.(url) ?? new NodeRpc(url, { timeoutMs: 6_000 }),
          )
        );
      },
      this.now,
      (ms) => this.wait(ms),
      this.deps.silenceGraceMs,
    );
    this.witness = await this.secondOpinion.check({
      address: classic.input.account.address,
      balance,
      nonce: classic.input.g,
      block,
    });
  }

  private async confirmReturn(): Promise<void> {
    const classic = this.classic!;
    const poll =
      this.deps.confirmPollMs ??
      this.profile!.transport.timing?.confirmationPollMs ??
      2_000;
    // About half an hour of checks before asking the person to recover.
    for (let attempt = 0; attempt < Math.ceil(1_800_000 / poll); attempt++) {
      try {
        if (await classic.confirmHeldRecovery()) return this.finishClosed();
        // Unknown to the node (a refused or lost send): the identical
        // signed return goes out again, never a second one.
        if (attempt % 5 === 4)
          await classic.rebroadcastHeldRecovery().catch(() => false);
      } catch {
        /* A read that failed or disagreed is read again. */
      }
      await this.wait(poll);
    }
    this.set(
      "held",
      "The return is still not in a block. Keep this page open, or recover it later.",
    );
  }

  private finishClosed() {
    const classic = this.classic!;
    const signature = classic.signatures.find((s) => s.role === "recovery")!;
    if (this.listenerUrl) {
      const link = new URL(this.listenerUrl);
      link.searchParams.set("return", signature.hash);
      this.listenerUrl = link.toString();
    }
    this.result = {
      kind: "closed",
      returned: classic.returned!,
      residual: classic.residual,
      hash: signature.hash,
    };
    this.keepCopyUntilSettled(signature.hash);
    this.set("closed", this.error);
  }

  /** The return is in a block. That block can still be replaced, so the
   * copy stays, marked as returned, until it is deep enough (copies.ts). */
  private keepCopyUntilSettled(hash: Hex | null) {
    this.releaseLock();
    this.releaseLock = () => {};
    this.reads.abort();
    const store = this.deps.store;
    const node = this.node;
    if (!this.storedId || !store || !node) return;
    const id = this.storedId;
    this.storedId = null;
    this.copySettling = markCopyReturned(store, id, hash, this.now())
      .catch(() => undefined)
      .then(() =>
        forgetCopyWhenSettled({
          store,
          id,
          node,
          wait: (ms) => this.wait(ms),
          ...(this.deps.settlePollMs === undefined
            ? {}
            : { pollMs: this.deps.settlePollMs }),
        }),
      );
  }

  /** Cancel on the deposit screen or before Start: nothing arrived, nothing
   * to return; otherwise the review of the one return at the gap. */
  public async cancel(): Promise<void> {
    if (!["deposit", "ready", "recovery-file"].includes(this.phase)) return;
    const from = this.phase;
    const classic = this.classic!;
    const node = this.node!;
    this.depositRun++;
    this.set("checking");
    try {
      const address = classic.input.account.address;
      const [latest, pending] = await Promise.all([
        node.balance(address),
        node
          .request<Hex>("eth_getBalance", [address, "pending"])
          .then((value) => BigInt(value))
          .catch(() => 0n),
      ]);
      if (latest === 0n && pending === 0n) {
        this.result = {
          kind: "cancelled-empty",
          returned: 0n,
          residual: 0n,
          hash: null,
        };
        // The copy stays for the deposit watch window: a transfer already
        // on its way can still be returned with Recover.
        this.releaseLock();
        this.set("cancelled");
        return;
      }
      if (pending > latest) {
        this.notice =
          "A deposit is on its way. Wait for it to arrive, then cancel to get it back.";
        return this.resume(from);
      }
      const maximumGasCost = 21_000n * classic.input.plan.sealMaxFeePerGasWei;
      if (latest <= maximumGasCost) {
        this.notice = `What arrived (${formatEther(latest)}) is less than the return's fee, so it cannot come back.`;
        return this.resume(from);
      }
      const review = await classic.reviewTransferCancellation();
      await this.crossCheck(review.balance, review.block).catch(
        (cause: unknown) => {
          throw Error(
            `Not cancelled yet: ${cause instanceof Error ? cause.message : "no second opinion"}. Try again in a minute.`,
          );
        },
      );
      this.cancelReview = review;
      this.set("cancel-review");
    } catch (cause) {
      this.notice =
        cause instanceof Error ? cause.message : "Could not check the deposit.";
      this.resume(from);
    }
  }

  private resume(phase: BroadcastPhase) {
    if (phase === "deposit") this.showDeposit();
    else this.set(phase);
  }

  /** Back from the cancellation review (nothing was signed). */
  public keepGoing() {
    if (this.phase !== "cancel-review") return;
    this.cancelReview = null;
    this.resume(this.classic?.transferFunding ? "ready" : "deposit");
  }

  public async confirmCancel(): Promise<void> {
    const review = this.cancelReview;
    const classic = this.classic!;
    if (this.phase !== "cancel-review" || !review) return;
    // Close to its two-minute limit: read the numbers again.
    if (this.now() - review.reviewedAt > 90_000) {
      this.cancelReview = null;
      this.phase = this.classic?.transferFunding ? "ready" : "deposit";
      return this.cancel();
    }
    this.set("cancelling");
    try {
      await classic.cancelBeforeMedia(review);
    } catch (cause) {
      this.cancelReview = null;
      if (!classic.cancellationClaimed) {
        // Nothing signed (a top-up arrived): review the new balance.
        this.notice = "What arrived changed. Check the new amount.";
        this.phase = classic.transferFunding ? "ready" : "deposit";
        return this.cancel();
      }
      this.error = cause instanceof Error ? cause.message : null;
    }
    const poll =
      this.deps.confirmPollMs ??
      this.profile!.transport.timing?.confirmationPollMs ??
      2_000;
    for (let attempt = 0; attempt < Math.ceil(1_800_000 / poll); attempt++) {
      try {
        if (await classic.confirmCancellation()) {
          const signature = classic.signatures.find((s) => s.role === "cancel");
          this.result = {
            kind: "cancelled",
            returned: classic.returned!,
            residual: classic.residual,
            hash: signature?.hash ?? null,
          };
          this.keepCopyUntilSettled(signature?.hash ?? null);
          this.set("cancelled");
          return;
        }
      } catch {
        /* Read again. */
      }
      await this.wait(poll);
    }
    this.set(
      "held",
      "The cancellation is still not in a block. Keep this page open, or recover it later.",
    );
  }

  /** For a held session: the saved copy's single return, with the key
   * still in this page (recover.ts does the rest). */
  public recoveryInPlace(): { record: RecoveryRecord; privateKey: Hex } | null {
    return this.record && this.privateKey
      ? { record: this.record, privateKey: this.privateKey }
      : null;
  }

  /** What the page says at the end. */
  public resultText(): string | null {
    const result = this.result;
    const operator = this.descriptor?.operator;
    const symbol = this.profile?.nativeCurrency.symbol ?? "";
    if (!result || !operator) return null;
    if (result.kind === "cancelled-empty")
      return "Cancelled. Nothing arrived, so nothing comes back. Don't send to that address now. If a transfer is already on its way, use Recover in this file later.";
    const amount = `${formatEther(result.returned)} ${symbol}`;
    return `${result.kind === "closed" ? "Closed" : "Cancelled"} · ${amount} back to ${short(operator)}`;
  }

  /** The copy the page keeps, as stored (tests, diagnostics). */
  public storedRecord(): Omit<RecoverableSession, "encryptedKey"> | null {
    return this.record;
  }
}
