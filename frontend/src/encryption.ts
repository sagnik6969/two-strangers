/** Per-conversation Web Crypto keys and authenticated envelopes. Nothing is persisted. */
export interface Identity {
  privateKey: CryptoKey;
  publicKey: string;
}

export interface Envelope {
  nonce: string;
  ciphertext: string;
}

type Purpose = "ready" | "message" | "received";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const protocol = "two-strangers/e2ee/v1";

/** Encode bytes as standard padded base64 for JSON transport. */
function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

/** Decode canonical base64, rejecting malformed or oversized envelopes. */
function decode(value: string, maximum: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string" || value.length > Math.ceil(maximum / 3) * 4)
    throw new Error("Invalid encrypted envelope");
  const bytes = Uint8Array.from(atob(value), (character) =>
    character.charCodeAt(0),
  );
  if (bytes.length > maximum || encode(bytes) !== value)
    throw new Error("Invalid encrypted envelope");
  return bytes;
}

/** Create an ephemeral P-256 identity; its private key cannot be exported. */
export async function createIdentity(): Promise<Identity> {
  if (!crypto.subtle) throw new Error("Encryption requires HTTPS or localhost");
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  return {
    privateKey: pair.privateKey,
    publicKey: encode(new Uint8Array(raw)),
  };
}

/** Own two directional AES keys and the public transcript for one match. */
export class ConversationCipher {
  private sentSequence = 0;
  private receivedSequence = 0;

  private constructor(
    private readonly matchId: string,
    private readonly sendKey: CryptoKey,
    private readonly receiveKey: CryptoKey,
    readonly verificationCode: string,
  ) {}

  /** Derive directional AES-256 keys with HKDF and a shared verification code. */
  static async create(
    identity: Identity,
    peerPublicKey: string,
    matchId: string,
  ): Promise<ConversationCipher> {
    if (peerPublicKey === identity.publicKey) throw new Error("Reflected key");
    const publicBytes = decode(peerPublicKey, 65);
    if (publicBytes.length !== 65 || publicBytes[0] !== 4)
      throw new Error("Invalid P-256 key");
    const peer = await crypto.subtle.importKey(
      "raw",
      publicBytes,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const secret = await crypto.subtle.deriveBits(
      { name: "ECDH", public: peer },
      identity.privateKey,
      256,
    );
    const material = await crypto.subtle.importKey(
      "raw",
      secret,
      "HKDF",
      false,
      ["deriveKey"],
    );
    new Uint8Array(secret).fill(0);
    const keys = [identity.publicKey, peerPublicKey].sort();
    const transcript = encoder.encode(
      JSON.stringify([protocol, matchId, ...keys]),
    );
    const salt = await crypto.subtle.digest("SHA-256", transcript);
    const fingerprint = [...new Uint8Array(salt).slice(0, 16)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const verificationCode = fingerprint.match(/.{4}/g)!.join(" ");
    /** Derive a key bound to the transcript and a single sender's public key. */
    const derive = (sender: string) =>
      crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt,
          info: encoder.encode(JSON.stringify([protocol, sender])),
        },
        material,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    const [sendKey, receiveKey] = await Promise.all([
      derive(identity.publicKey),
      derive(peerPublicKey),
    ]);
    return new ConversationCipher(
      matchId,
      sendKey,
      receiveKey,
      verificationCode,
    );
  }

  /** Bind each authentication tag to the protocol, conversation, message ID and purpose. */
  private context(purpose: Purpose, id: string): Uint8Array<ArrayBuffer> {
    return encoder.encode(
      JSON.stringify([protocol, this.matchId, purpose, id]),
    );
  }

  /** Encrypt text with a fresh random 96-bit nonce and a 128-bit authentication tag. */
  async encrypt(purpose: Purpose, id: string, text: string): Promise<Envelope> {
    // An encrypted sequence prevents replay even after the UI's recent-ID cache expires.
    if (this.sentSequence === Number.MAX_SAFE_INTEGER)
      throw new Error("Conversation message limit reached");
    const plaintext =
      purpose === "message"
        ? JSON.stringify({ sequence: ++this.sentSequence, text })
        : text;
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: nonce,
        additionalData: this.context(purpose, id),
        tagLength: 128,
      },
      this.sendKey,
      encoder.encode(plaintext),
    );
    return {
      nonce: encode(nonce),
      ciphertext: encode(new Uint8Array(ciphertext)),
    };
  }

  /** Authenticate a peer envelope before returning its UTF-8 plaintext; throw on any mismatch. */
  async decrypt(
    purpose: Purpose,
    id: string,
    envelope: Envelope,
  ): Promise<string> {
    const nonce = decode(envelope.nonce, 12);
    const ciphertext = decode(envelope.ciphertext, 8016);
    if (nonce.length !== 12 || ciphertext.length < 17)
      throw new Error("Invalid encrypted envelope");
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: nonce,
        additionalData: this.context(purpose, id),
        tagLength: 128,
      },
      this.receiveKey,
      ciphertext,
    );
    const text = decoder.decode(plaintext);
    if (purpose !== "message") return text;
    const record = JSON.parse(text);
    if (
      !record ||
      !Number.isSafeInteger(record.sequence) ||
      record.sequence <= this.receivedSequence ||
      typeof record.text !== "string"
    )
      throw new Error("Replayed or out-of-order message");
    this.receivedSequence = record.sequence;
    return record.text;
  }
}
