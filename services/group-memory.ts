/**
 * What anyone who had been in the group for a year would know: who is called
 * what, who supports whom, the running jokes, the worst predictions. Written
 * from a chat export, checked by hand, and kept only in Redis: this
 * repository is public and the group is not. `scripts/group-memory.ts` puts
 * it there.
 */

import { getState, setState } from "@/lib/bot-state";

const KEY = "group-memory";
const TTL = 400 * 24 * 60 * 60;

export interface GroupMember {
  userId: number;
  /** Their FPL team this season, when known. */
  entry: number | null;
  /** What the group calls them. */
  name: string;
}

export interface GroupMemory {
  members: GroupMember[];
  text: string;
}

/** Null when there is none or it can't be read: the bot then knows nobody's habits, as before. */
export async function loadGroupMemory(): Promise<GroupMemory | null> {
  try {
    return await getState<GroupMemory>(KEY);
  } catch (error) {
    console.error("Could not load the group memory:", error);
    return null;
  }
}

export async function saveGroupMemory(memory: GroupMemory): Promise<void> {
  await setState(KEY, memory, TTL);
}

/**
 * The file people edit: one line per member between `---` lines, as "Telegram
 * id, FPL entry or -, name", then the text.
 */
export function parseGroupMemory(file: string): GroupMemory {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(file.replace(/\r\n/g, "\n"));
  if (!match || !match[2].trim()) throw new Error("Expected member lines between two --- lines, then the text.");
  const members = match[1].split("\n").filter((line) => line.trim()).map((line) => {
    const parts = /^(\d+)\s+(\d+|-)\s+(.+)$/.exec(line.trim());
    if (!parts) throw new Error(`Can't read this member line: "${line}"`);
    return { userId: Number(parts[1]), entry: parts[2] === "-" ? null : Number(parts[2]), name: parts[3].trim() };
  });
  return { members, text: match[2].trim() };
}

export function formatGroupMemory({ members, text }: GroupMemory): string {
  return `---\n${members.map((m) => `${m.userId} ${m.entry ?? "-"} ${m.name}`).join("\n")}\n---\n\n${text}\n`;
}
