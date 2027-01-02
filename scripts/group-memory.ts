/**
 * Reads or replaces what the bot knows of the group (services/group-memory.ts):
 *
 *   npx tsx --env-file=.env.local scripts/group-memory.ts pull ../group-memory.md
 *   npx tsx --env-file=.env.local scripts/group-memory.ts push ../group-memory.md
 *
 * A push is live at once. Keep the file outside this repository, which is public.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { getRedis } from "@/lib/fpl/cache";
import { formatGroupMemory, loadGroupMemory, parseGroupMemory, saveGroupMemory } from "@/services/group-memory";

async function main() {
  const [action, path] = process.argv.slice(2);
  if (!path || (action !== "pull" && action !== "push")) throw new Error("Usage: group-memory.ts pull|push <file>");
  if (!getRedis()) throw new Error("No Redis configured: run with --env-file=.env.local");
  if (action === "push") {
    const memory = parseGroupMemory(readFileSync(path, "utf8"));
    await saveGroupMemory(memory);
    console.log(`Saved: ${memory.members.length} members, ${memory.text.length} characters.`);
    return;
  }
  const memory = await loadGroupMemory();
  if (!memory) throw new Error("There is no group memory yet.");
  writeFileSync(path, formatGroupMemory(memory));
  console.log(`Written to ${path}.`);
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
);
