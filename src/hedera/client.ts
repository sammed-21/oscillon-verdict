// Hedera SDK clients (testnet only) for the seller and Scout accounts.
// Private keys are parsed here and never logged or re-exported.
import { AccountId, Client, PrivateKey, type PublicKey } from "@hashgraph/sdk";
import { requireEnv } from "../config.js";

export interface Account {
  client: Client;
  accountId: AccountId;
  publicKey: PublicKey;
}

/**
 * Accepts the two formats the Hedera portal shows:
 *  - DER-encoded hex (starts with 30..., ED25519 or ECDSA) -> fromStringDer
 *  - 0x-prefixed raw hex (the portal's "HEX Encoded" ECDSA key) -> fromStringECDSA
 * A bare 64-char hex key is ambiguous (ED25519 vs ECDSA), so it is rejected.
 */
// Generic over the PrivateKey class: @x402/hedera needs @hiero-ledger/sdk's PrivateKey,
// the rest of the code uses @hashgraph/sdk's.
interface KeyClass<K> {
  fromStringDer(text: string): K;
  fromStringECDSA(text: string): K;
}

export function parseKey<K = PrivateKey>(name: string, text: string, cls: KeyClass<K> = PrivateKey as unknown as KeyClass<K>): K {
  const s = text.trim();
  try {
    if (/^0x[0-9a-fA-F]{64}$/.test(s)) return cls.fromStringECDSA(s.slice(2));
    if (/^30[0-9a-fA-F]{60,}$/.test(s)) return cls.fromStringDer(s);
  } catch {
    // fall through to the generic error; do not echo the key
  }
  throw new Error(
    `${name}: unrecognised key format (${s.length} chars). Paste the DER-encoded key ` +
      `(starts with 302e... or 3030...) or the 0x-prefixed ECDSA hex key from the Hedera portal.`,
  );
}

function makeAccount(idVar: string, keyVar: string, id: string, key: string): Account {
  const accountId = AccountId.fromString(id);
  const privateKey = parseKey(keyVar, key);
  const client = Client.forTestnet().setOperator(accountId, privateKey);
  console.log(`[hedera] ${idVar}=${accountId.toString()} client ready (testnet, ${privateKey.type})`);
  return { client, accountId, publicKey: privateKey.publicKey };
}

let seller: Account | undefined;
let scout: Account | undefined;

export function sellerAccount(): Account {
  if (!seller) {
    const e = requireEnv(["HEDERA_NETWORK", "SELLER_ACCOUNT_ID", "SELLER_PRIVATE_KEY"]);
    seller = makeAccount("SELLER_ACCOUNT_ID", "SELLER_PRIVATE_KEY", e.SELLER_ACCOUNT_ID, e.SELLER_PRIVATE_KEY);
  }
  return seller;
}

export function scoutAccount(): Account {
  if (!scout) {
    const e = requireEnv(["HEDERA_NETWORK", "SCOUT_ACCOUNT_ID", "SCOUT_PRIVATE_KEY"]);
    scout = makeAccount("SCOUT_ACCOUNT_ID", "SCOUT_PRIVATE_KEY", e.SCOUT_ACCOUNT_ID, e.SCOUT_PRIVATE_KEY);
  }
  return scout;
}

export const sellerClient = (): Client => sellerAccount().client;
export const scoutClient = (): Client => scoutAccount().client;

/** Close gRPC channels so scripts can exit. */
export function closeClients(): void {
  seller?.client.close();
  scout?.client.close();
  seller = scout = undefined;
}
