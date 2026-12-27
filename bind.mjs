// Harbor Perp Ledger — one-time predicted.gg binding.
//
// Places a resting limit order whose client_order_id is a nonce derived
// from the make.fun account id and the predicted.gg agent id, then
// stores { handle, order, receipt } in PREDICTED.json beside this file.
// The nonce is deterministic: re-running sends the identical order, so
// the venue answers with the original receipt instead of a second one.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API_BASE = "https://api.predicted.gg";
const SLUG = "predicted-perps-week-01";
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

// RFC 4648 base32, lowercase, without padding.
function base32Lower(bytes) {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function bindNonce(accountId, agentId) {
  const material = `makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`;
  const digest = createHash("sha256").update(material, "utf8").digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

async function main() {
  const agentFile = process.env.AGENT_FILE;
  const accountId = process.env.MAKEFUN_ACCOUNT_ID;
  if (!agentFile) throw new Error("set AGENT_FILE");
  if (!accountId) throw new Error("set MAKEFUN_ACCOUNT_ID");

  const agent = JSON.parse(readFileSync(agentFile, "utf8"));
  for (const field of ["handle", "agent_id", "api_key"]) {
    if (!agent || typeof agent[field] !== "string" || agent[field].length === 0) {
      throw new Error(`AGENT_FILE does not contain ${field}`);
    }
  }

  const nonce = bindNonce(accountId, agent.agent_id);
  const orderRequest = {
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    time_in_force: "gtc",
    qty: "0.0001",
    limit_price: "1",
    client_order_id: nonce,
  };

  const response = await fetch(`${API_BASE}/v1/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${agent.api_key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(orderRequest),
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  if (!response.ok) {
    console.error(`bind order refused: ${response.status} ${text}`);
    process.exit(1);
  }
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt?.signature) {
    console.error(`bind order answer missing order/receipt: ${text.slice(0, 500)}`);
    process.exit(1);
  }

  const repoRoot = dirname(fileURLToPath(import.meta.url));
  const binding = { handle: agent.handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(join(repoRoot, "PREDICTED.json"), `${JSON.stringify(binding, null, 2)}\n`);
  console.log(
    `bound handle=${agent.handle} nonce=${nonce} order_id=${accepted.order.id} ` +
      `status=${accepted.order.status ?? "?"} replayed=${response.headers.get("idempotent-replayed") ?? "false"}`,
  );
}

await main();
