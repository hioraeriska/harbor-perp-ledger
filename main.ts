// Harbor Perp Ledger — sandbox entry point.
//
// The grader mounts the submitted bot at MAKEFUN_BOT_DIR (default /bot)
// and expects the runnable files in MAKEFUN_OUTPUT_DIR (default /output).
// Before copying anything we verify the predicted.gg binding file:
// the agent handle, the bind-order nonce, and the signed receipt.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const EXPECTED_HANDLE = "harbor-perp-trend";
const NONCE_PATTERN = /^mf1:[a-z2-7]{40}$/;
const SKIP_DIRS = new Set([".git", "node_modules"]);

function fail(message: string): never {
  throw new Error(`harbor-perp-ledger: ${message}`);
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${what} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function validateBinding(botDir: string): void {
  const bindingPath = join(botDir, "PREDICTED.json");
  if (!existsSync(bindingPath)) {
    fail(`PREDICTED.json not found in ${botDir}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(bindingPath, "utf8"));
  } catch {
    fail("PREDICTED.json is not valid JSON");
  }
  const binding = asRecord(parsed, "PREDICTED.json");

  if (binding.handle !== EXPECTED_HANDLE) {
    fail(`PREDICTED.json handle must be ${EXPECTED_HANDLE}`);
  }

  const order = asRecord(binding.order, "PREDICTED.json order");
  const nonce = order.client_order_id;
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) {
    fail("bind order client_order_id must match ^mf1:[a-z2-7]{40}$");
  }

  const receipt = asRecord(binding.receipt, "PREDICTED.json receipt");
  if (typeof receipt.signature !== "string" || receipt.signature.length === 0) {
    fail("PREDICTED.json receipt.signature is missing");
  }
  // The signed receipt must be for this very bind order, not some other one.
  if (receipt.client_order_id !== nonce) {
    fail("PREDICTED.json receipt.client_order_id does not match the bind nonce");
  }
  if (typeof order.id === "string" && receipt.order_id !== order.id) {
    fail("PREDICTED.json receipt.order_id does not match order.id");
  }
}

function copyTree(fromDir: string, toDir: string): number {
  mkdirSync(toDir, { recursive: true });
  let copied = 0;
  for (const entry of readdirSync(fromDir)) {
    // Grader output names must start with a letter, digit or _:
    // never copy dotfiles/dotdirs (.gitignore, .git, ...) to /output.
    if (entry.startsWith(".") || SKIP_DIRS.has(entry)) continue;
    const from = join(fromDir, entry);
    const to = join(toDir, entry);
    if (statSync(from).isDirectory()) {
      copied += copyTree(from, to);
    } else {
      copyFileSync(from, to);
      copied += 1;
    }
  }
  return copied;
}

function main(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  validateBinding(botDir);
  mkdirSync(outputDir, { recursive: true });
  const copied = copyTree(botDir, outputDir);
  console.log(`harbor-perp-ledger: binding ok, copied ${copied} file(s) to ${outputDir}`);
}

main();
