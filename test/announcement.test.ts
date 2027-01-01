import { beforeEach, expect, it, vi } from "vitest";
import { resetMemoryClaims } from "@/lib/bot-state";
import { queueAnnouncement, sendAnnouncement } from "@/services/announcement";

beforeEach(() => resetMemoryClaims());

const now = new Date("2027-01-01T12:00:00Z");
const message = { id: "hello", html: "Hello", expiresAt: "2027-01-01T18:30:00Z" };

it("sends a queued message once", async () => {
  const send = vi.fn(async () => {});
  expect(await sendAnnouncement(now, send)).toBe("not-due");
  await queueAnnouncement(message);
  expect(await sendAnnouncement(now, send)).toBe("sent");
  expect(await sendAnnouncement(now, send)).toBe("not-due");
  expect(send.mock.calls).toEqual([["Hello"]]);
});

it("does not repeat a message that is queued twice", async () => {
  const send = vi.fn(async () => {});
  await queueAnnouncement(message);
  await Promise.all([sendAnnouncement(now, send), sendAnnouncement(now, send)]);
  await queueAnnouncement(message);
  await sendAnnouncement(now, send);
  expect(send).toHaveBeenCalledTimes(1);
});

it("tries again after a failed send, and drops an expired message", async () => {
  const fail = vi.fn(async () => { throw new Error("down"); });
  vi.spyOn(console, "error").mockImplementation(() => {});
  await queueAnnouncement(message);
  expect(await sendAnnouncement(now, fail)).toBe("failed");
  const send = vi.fn(async () => {});
  expect(await sendAnnouncement(new Date("2027-01-01T18:30:00Z"), send)).toBe("not-due");
  expect(send).not.toHaveBeenCalled();
});
