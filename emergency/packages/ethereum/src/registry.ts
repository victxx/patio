export const PATIO_REGISTRY_ABI = [
  {
    type: "function",
    name: "approvedOperators",
    stateMutability: "view",
    inputs: [{ name: "operator", type: "address" }],
    outputs: [{ name: "approved", type: "bool" }],
  },
  {
    type: "function",
    name: "streamOperators",
    stateMutability: "view",
    inputs: [{ name: "streamId", type: "bytes16" }],
    outputs: [{ name: "operator", type: "address" }],
  },
  {
    type: "function",
    name: "setOperator",
    stateMutability: "nonpayable",
    inputs: [
      { name: "operator", type: "address" },
      { name: "approved", type: "bool" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "announce",
    stateMutability: "nonpayable",
    inputs: [
      { name: "streamId", type: "bytes16" },
      { name: "session", type: "address" },
      { name: "nonceStart", type: "uint64" },
      { name: "expiresAt", type: "uint64" },
      { name: "mediaMode", type: "uint8" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "end",
    stateMutability: "nonpayable",
    inputs: [{ name: "streamId", type: "bytes16" }],
    outputs: [],
  },
  {
    type: "event",
    name: "BroadcastAnnounced",
    anonymous: false,
    inputs: [
      { name: "streamId", type: "bytes16", indexed: true },
      { name: "operator", type: "address", indexed: true },
      { name: "session", type: "address", indexed: true },
      { name: "nonceStart", type: "uint64", indexed: false },
      { name: "expiresAt", type: "uint64", indexed: false },
      { name: "mediaMode", type: "uint8", indexed: false },
    ],
  },
  {
    type: "event",
    name: "BroadcastEnded",
    anonymous: false,
    inputs: [
      { name: "streamId", type: "bytes16", indexed: true },
      { name: "operator", type: "address", indexed: true },
    ],
  },
  {
    type: "event",
    name: "OperatorApprovalChanged",
    anonymous: false,
    inputs: [
      { name: "operator", type: "address", indexed: true },
      { name: "approved", type: "bool", indexed: false },
    ],
  },
] as const;

/** PatioOpenRegistryV2 (10 Nov 2026): streams belong to (operator, streamId)
 * and the session signs each announcement. Same events as v1. */
export const PATIO_REGISTRY_V2_ABI = [
  {
    type: "constructor",
    stateMutability: "nonpayable",
    inputs: [{ name: "initialOwner", type: "address" }],
  },
  {
    type: "function",
    name: "owner",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "approvedOperators",
    stateMutability: "view",
    inputs: [{ name: "operator", type: "address" }],
    outputs: [{ name: "approved", type: "bool" }],
  },
  {
    type: "function",
    name: "liveStreams",
    stateMutability: "view",
    inputs: [
      { name: "operator", type: "address" },
      { name: "streamId", type: "bytes16" },
    ],
    outputs: [{ name: "live", type: "bool" }],
  },
  {
    type: "function",
    name: "setOperator",
    stateMutability: "nonpayable",
    inputs: [
      { name: "operator", type: "address" },
      { name: "approved", type: "bool" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "announcementDigest",
    stateMutability: "view",
    inputs: [
      { name: "operator", type: "address" },
      { name: "streamId", type: "bytes16" },
      { name: "session", type: "address" },
      { name: "nonceStart", type: "uint64" },
      { name: "mediaMode", type: "uint8" },
    ],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "announce",
    stateMutability: "nonpayable",
    inputs: [
      { name: "streamId", type: "bytes16" },
      { name: "session", type: "address" },
      { name: "nonceStart", type: "uint64" },
      { name: "expiresAt", type: "uint64" },
      { name: "mediaMode", type: "uint8" },
      { name: "sessionSignature", type: "bytes" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "end",
    stateMutability: "nonpayable",
    inputs: [{ name: "streamId", type: "bytes16" }],
    outputs: [],
  },
  {
    type: "function",
    name: "retire",
    stateMutability: "nonpayable",
    inputs: [
      { name: "operator", type: "address" },
      { name: "streamId", type: "bytes16" },
    ],
    outputs: [],
  },
  {
    type: "event",
    name: "BroadcastAnnounced",
    anonymous: false,
    inputs: [
      { name: "streamId", type: "bytes16", indexed: true },
      { name: "operator", type: "address", indexed: true },
      { name: "session", type: "address", indexed: true },
      { name: "nonceStart", type: "uint64", indexed: false },
      { name: "expiresAt", type: "uint64", indexed: false },
      { name: "mediaMode", type: "uint8", indexed: false },
    ],
  },
  {
    type: "event",
    name: "BroadcastEnded",
    anonymous: false,
    inputs: [
      { name: "streamId", type: "bytes16", indexed: true },
      { name: "operator", type: "address", indexed: true },
    ],
  },
  {
    type: "event",
    name: "OperatorApprovalChanged",
    anonymous: false,
    inputs: [
      { name: "operator", type: "address", indexed: true },
      { name: "approved", type: "bool", indexed: false },
    ],
  },
] as const;
