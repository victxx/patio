/** Tests only: a tiny in-memory chain behind a JSON-RPC fetcher, enough for
 * the broadcaster's whole life (deposit, gapped packets, the return at the
 * gap, cancellation). Not part of the built file. Transactions at the
 * sender's next nonce are mined at once into a new block; later nonces wait
 * in the pool, as gapped packets do. */
import {
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type Address,
  type Hex,
  type TransactionSerialized,
} from "viem";

type Tx = Record<string, unknown> & { hash: Hex; from: Address };

const hex = (value: bigint | number) => `0x${value.toString(16)}`;

export class FakeChain {
  public chainId = 80002;
  public baseFee = 30_000_000_000n;
  public tip = 30_000_000_000n;
  public block = 100n;
  public readonly sent: Hex[] = [];
  public readonly refused: string[] = [];
  /** What eth_sendRawTransaction answers with an error, once. */
  public failNextSend: string | null = null;
  private readonly balances = new Map<string, [bigint, bigint][]>();
  private readonly nonces = new Map<string, bigint>();
  private readonly nonceHistory = new Map<string, [bigint, bigint][]>();
  private readonly blocks = new Map<bigint, Hex[]>();
  private readonly transactions = new Map<string, Tx>();
  private readonly receipts = new Map<string, Record<string, unknown>>();
  private readonly pool = new Map<string, Map<bigint, Tx>>();

  public balance(address: string, at = this.block): bigint {
    const history = this.balances.get(address.toLowerCase()) ?? [];
    let value = 0n;
    for (const [block, balance] of history) if (block <= at) value = balance;
    return value;
  }
  private setBalance(address: string, value: bigint) {
    const key = address.toLowerCase();
    const history = this.balances.get(key) ?? [];
    history.push([this.block, value]);
    this.balances.set(key, history);
  }
  public nonce(address: string, at = this.block): bigint {
    if (at >= this.block) return this.nonces.get(address.toLowerCase()) ?? 0n;
    let value = 0n;
    for (const [block, nonce] of this.nonceHistory.get(address.toLowerCase()) ??
      [])
      if (block <= at) value = nonce;
    return value;
  }
  public credit(address: Address, value: bigint) {
    this.setBalance(address, this.balance(address) + value);
  }
  private blockHash(number: bigint): Hex {
    return keccak256(`0x${number.toString(16).padStart(64, "0")}`);
  }
  public mineEmpty() {
    this.block++;
    this.blocks.set(this.block, []);
  }

  /** A signed transaction, as a node takes it. */
  public async submit(raw: Hex): Promise<Hex> {
    const tx = parseTransaction(raw as TransactionSerialized);
    const from = await recoverTransactionAddress({
      serializedTransaction: raw as TransactionSerialized,
    });
    const hash = keccak256(raw);
    const known = this.transactions.get(hash);
    if (known) throw Error("already known");
    const nonce = BigInt(tx.nonce ?? 0);
    const signature = parseTransaction(raw as TransactionSerialized) as {
      r?: Hex;
      s?: Hex;
      yParity?: number;
    };
    const record: Tx = {
      hash,
      from,
      to: tx.to ?? null,
      nonce: hex(nonce),
      value: hex(tx.value ?? 0n),
      gas: hex(tx.gas ?? 0n),
      input: tx.data ?? "0x",
      type: "0x2",
      chainId: hex(tx.chainId ?? this.chainId),
      maxFeePerGas: hex(tx.maxFeePerGas ?? 0n),
      maxPriorityFeePerGas: hex(tx.maxPriorityFeePerGas ?? 0n),
      accessList: [],
      r: signature.r,
      s: signature.s,
      yParity: hex(signature.yParity ?? 0),
      v: hex(signature.yParity ?? 0),
    };
    const latest = this.nonce(from);
    if (nonce < latest) throw Error("nonce too low");
    if (nonce > latest) {
      const pool = this.pool.get(from.toLowerCase()) ?? new Map<bigint, Tx>();
      pool.set(nonce, record);
      this.pool.set(from.toLowerCase(), pool);
      this.transactions.set(hash, record);
      return hash;
    }
    // Mined now, in its own block.
    const price =
      (tx.maxFeePerGas ?? 0n) < this.baseFee + (tx.maxPriorityFeePerGas ?? 0n)
        ? (tx.maxFeePerGas ?? 0n)
        : this.baseFee + (tx.maxPriorityFeePerGas ?? 0n);
    if ((tx.maxFeePerGas ?? 0n) < this.baseFee)
      throw Error("max fee per gas less than block base fee");
    const used = (tx.data ?? "0x") === "0x" ? 21_000n : (tx.gas ?? 0n);
    const cost = (tx.value ?? 0n) + (tx.gas ?? 0n) * (tx.maxFeePerGas ?? 0n);
    if (this.balance(from) < cost)
      throw Error("insufficient funds for gas * price + value");
    this.block++;
    this.setBalance(from, this.balance(from) - (tx.value ?? 0n) - used * price);
    if (tx.to) this.credit(tx.to, tx.value ?? 0n);
    this.nonces.set(from.toLowerCase(), latest + 1n);
    this.nonceHistory.set(from.toLowerCase(), [
      ...(this.nonceHistory.get(from.toLowerCase()) ?? []),
      [this.block, latest + 1n],
    ]);
    this.blocks.set(this.block, [hash]);
    record.blockNumber = hex(this.block);
    record.blockHash = this.blockHash(this.block);
    this.transactions.set(hash, record);
    this.receipts.set(hash, {
      transactionHash: hash,
      blockNumber: hex(this.block),
      blockHash: this.blockHash(this.block),
      status: "0x1",
      gasUsed: hex(used),
      effectiveGasPrice: hex(price),
    });
    // Older pooled candidates at a nonce now used are dropped.
    this.pool.get(from.toLowerCase())?.delete(nonce);
    return hash;
  }

  private answer(method: string, params: unknown[]): unknown {
    const tagBlock = (tag: unknown) =>
      typeof tag === "string" && tag.startsWith("0x")
        ? BigInt(tag)
        : this.block;
    switch (method) {
      case "eth_chainId":
        return hex(this.chainId);
      case "eth_blockNumber":
        return hex(this.block);
      case "eth_maxPriorityFeePerGas":
        return hex(this.tip);
      case "eth_getBlockByNumber": {
        const number = tagBlock(params[0]);
        if (number > this.block) return null;
        return {
          number: hex(number),
          hash: this.blockHash(number),
          baseFeePerGas: hex(this.baseFee),
          transactions: this.blocks.get(number) ?? [],
        };
      }
      case "eth_getBalance":
        return params[1] === "pending"
          ? hex(this.balance(params[0] as string))
          : hex(this.balance(params[0] as string, tagBlock(params[1])));
      case "eth_getTransactionCount":
        return hex(this.nonce(params[0] as string, tagBlock(params[1])));
      case "eth_getCode":
        return "0x";
      case "eth_estimateGas":
        return "0x5208";
      case "eth_getTransactionByHash":
        return this.transactions.get(params[0] as string) ?? null;
      case "eth_getTransactionReceipt":
        return this.receipts.get(params[0] as string) ?? null;
      case "txpool_contentFrom": {
        const pool = this.pool.get((params[0] as string).toLowerCase());
        return {
          pending: {},
          queued: Object.fromEntries(
            [...(pool ?? new Map<bigint, Tx>()).entries()].map(([n, tx]) => [
              n.toString(),
              tx,
            ]),
          ),
        };
      }
      default:
        throw Error(`unsupported ${method}`);
    }
  }

  /** A fetch for NodeRpc. */
  public readonly fetcher = async (
    _url: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    await Promise.resolve();
    const body = JSON.parse(
      typeof init?.body === "string" ? init.body : "{}",
    ) as {
      id: number;
      method: string;
      params: unknown[];
    };
    try {
      let result: unknown;
      if (body.method === "eth_sendRawTransaction") {
        const raw = body.params[0] as Hex;
        if (this.failNextSend) {
          const message = this.failNextSend;
          this.failNextSend = null;
          throw Error(message);
        }
        result = await this.submit(raw);
        this.sent.push(raw);
      } else result = this.answer(body.method, body.params);
      return new Response(
        JSON.stringify(
          { jsonrpc: "2.0", id: body.id, result },
          (_, value: unknown) =>
            typeof value === "bigint" ? hex(value) : value,
        ),
      );
    } catch (cause) {
      this.refused.push(`${body.method}: ${String(cause)}`);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32000, message: (cause as Error).message },
        }),
      );
    }
  };
}
