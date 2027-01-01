/**
 * Who is who in the group: which FPL manager each Telegram account belongs
 * to. Links are made with /iam, or by a group admin with /thisis, and kept in
 * Redis by Telegram user id. Someone without a link is guessed from their
 * Telegram name, and a guess is always presented as one: two managers share a
 * first name and several play under a nickname.
 */

import { deleteMapField, getMap, setMapField } from "@/lib/bot-state";
import { findManagers } from "@/services/ai-facts";
import { closeManagers } from "@/services/names";

const KEY = "people";
/** Longer than a season; entry ids change with each new one, so older links are useless anyway. */
const TTL = 300 * 24 * 60 * 60;

/** The parts of a Telegram account the bot reads. */
export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface Link {
  entry: number;
  /** Telegram display name, shown by /who. */
  name: string | null;
  /** Without the @. */
  username: string | null;
}

/** Links by Telegram user id. */
export type Links = Record<string, Link>;

interface Named {
  entry: number;
  player_name: string;
  entry_name: string;
}

export interface Identity<T extends Named = Named> {
  manager: T;
  /** False when it is only a guess from the Telegram name. */
  sure: boolean;
}

export function displayName(user: TelegramUser): string | null {
  return [user.first_name, user.last_name].filter(Boolean).join(" ") || null;
}

export async function loadLinks(): Promise<Links> {
  return getMap<Link>(KEY);
}

/** The Telegram user id linked to a team, other than `exceptUserId`. */
export function ownerOf(entry: number, links: Links, exceptUserId: number): string | null {
  return Object.keys(links).find((id) => links[id].entry === entry && id !== String(exceptUserId)) ?? null;
}

/** Link an account to a team, taking the team from whoever had it. */
export async function saveLink(user: TelegramUser, entry: number, links: Links): Promise<void> {
  const previous = ownerOf(entry, links, user.id);
  await setMapField<Link>(KEY, String(user.id), { entry, name: displayName(user), username: user.username ?? null }, TTL);
  if (previous) await deleteMapField(KEY, previous);
}

/** The manager behind a Telegram account: linked, or the only free one whose name sounds like theirs. */
export function identify<T extends Named>(user: TelegramUser | null, managers: T[], links: Links): Identity<T> | null {
  if (!user || user.is_bot) return null;
  const linked = managers.find((m) => m.entry === links[String(user.id)]?.entry);
  if (linked) return { manager: linked, sure: true };

  const taken = new Set(Object.values(links).map((l) => l.entry));
  // Team names are left out: they are jokes and footballers, not people.
  const free = managers.filter((m) => !taken.has(m.entry)).map((manager) => ({ manager, player_name: manager.player_name, entry_name: "" }));
  for (const name of [displayName(user), user.first_name]) {
    const hits = name ? closeManagers(name, free) : [];
    if (hits.length === 1) return { manager: hits[0].manager, sure: false };
  }
  return null;
}

/** The managers whose linked Telegram name or username `name` matches. Several play under a joke name nobody calls them by. */
export function managersKnownAs<T extends { player_name: string; entry_name: string }>(name: string, managers: T[], links: Links): T[] {
  const known = managers.flatMap((manager) => {
    const { entry } = manager as T & { entry?: number };
    const link = entry === undefined ? undefined : Object.values(links).find((l) => l.entry === entry);
    return link ? [{ manager, player_name: link.name ?? "", entry_name: link.username ?? "" }] : [];
  });
  return findManagers(name.replace(/^@/, ""), known).map((k) => k.manager);
}

/** People tagged in a message who have no @username: Telegram sends their display name and account. */
export interface Mention {
  text: string;
  user: TelegramUser;
}

/** `text` with each tagged person the bot knows replaced by their FPL name. */
export function nameMentions<T extends Named>(text: string, mentions: Mention[], managers: T[], links: Links): string {
  let named = text;
  for (const { text: tag, user } of mentions) {
    const person = identify(user, managers, links);
    if (person && tag) named = named.split(tag).join(person.manager.player_name);
  }
  return named.replace(/@(\w+)/g, (tag, username: string) => {
    const link = Object.values(links).find((l) => l.username?.toLowerCase() === username.toLowerCase());
    return managers.find((m) => m.entry === link?.entry)?.player_name ?? tag;
  });
}
