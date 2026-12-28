import { env, runInDurableObject } from "cloudflare:test";
import { and, eq, inArray, lte, or, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { localSpan, zonedInstant } from "@/lib/zoned";
import { broadcastReport } from "@/server/broadcast-report";
import {
	cancelBroadcast,
	createBroadcast,
	duplicateBroadcast,
	resendBroadcast,
	runBroadcasts,
	sendBroadcast,
	variantStats,
} from "@/server/broadcasts";
import {
	createProperty,
	createSegment,
	createTopic,
	updateContact,
	upsertContact,
} from "@/server/contacts";
import { db, schema } from "@/server/db";
import type { Dispatcher } from "@/server/dispatcher";
import { addSuppression } from "@/server/suppressions";
import { learnTimezone } from "@/server/tracking";
import { handleUnsubscribePage, unsubscribeToken } from "@/server/unsubscribes";
import { fakeOutside, seedOrg } from "./helpers";

beforeEach(async () => {
	await db.delete(schema.emails);
});

async function setUp(n: number, topic?: string) {
	const aws = fakeOutside();
	const org = await seedOrg();
	const seg = await createSegment(org.id, { name: "All" });
	for (let i = 0; i < n; i++)
		await upsertContact(org.id, {
			email: `c${String(i).padStart(3, "0")}@guest.test`,
			segments: [seg.id],
		});
	const b = await createBroadcast(org.id, org.id, {
		name: "News",
		segment_id: seg.id,
		topic_id: topic ? (await createTopic(org.id, { name: topic })).id : null,
		from: `Hotel <news@${org.domain}>`,
		subject: "Subject A",
		html: "<p>Hi</p>",
	});
	return { aws, org, seg, b };
}

const emailsOf = (id: string) =>
	db.select().from(schema.emails).where(eq(schema.emails.broadcast_id, id));

/**
 * Runs `then` as the second contact's subject is filled in (their survey link is signed), once.
 * By contact, not by count: a run may still be signing another test's emails.
 */
async function atSecondContact(brand: string, then: () => Promise<unknown>) {
	const ct = schema.contacts;
	const rows = await db
		.select({ id: ct.id })
		.from(ct)
		.where(eq(ct.organization_id, brand))
		.orderBy(ct.id);
	const link = `survey:${rows[1]?.id}`;
	const sign = crypto.subtle.sign.bind(crypto.subtle);
	let done = false;
	return vi.spyOn(crypto.subtle, "sign").mockImplementation((async (
		...a: Parameters<typeof sign>
	) => {
		if (!done && new TextDecoder().decode(a[2]) === link) {
			done = true;
			await then();
		}
		return sign(...a);
	}) as typeof crypto.subtle.sign);
}

const broadcast = (id: string) =>
	db.select().from(schema.broadcasts).where(eq(schema.broadcasts.id, id)).get();

describe("a live segment", () => {
	it("that can't be worked out again waits for the next run, rather than go to who was in it", async () => {
		const { org, b } = await setUp(2);
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		// Everyone was in it; by its rules only one is.
		await db
			.update(schema.segments)
			.set({
				rules: {
					match: "all",
					conditions: [{ type: "email", op: "contains", value: "c001" }],
				},
			})
			.where(eq(schema.segments.id, b.segment_id as string));
		await sendBroadcast(org.id, b.id, null, t0);
		await db.run(
			sql`CREATE TRIGGER refuse BEFORE UPDATE OF refreshed_at ON segments BEGIN SELECT RAISE(ABORT, 'refused'); END`,
		);
		try {
			expect(await runBroadcasts(t0, b.id)).toBe(0);
		} finally {
			await db.run(sql`DROP TRIGGER refuse`);
		}
		expect(await emailsOf(b.id)).toHaveLength(0);
		expect((await broadcast(b.id))?.error).toMatch(/Queueing stopped/);
		expect(await runBroadcasts(t0 + 60_000)).toBe(1);
		expect((await emailsOf(b.id)).map((e) => e.to[0])).toEqual(["c001@guest.test"]);
	});
});

describe("A/B tests", () => {
	it("tests the subjects on part of the segment, then sends the winner to the rest", async () => {
		const { org, b } = await setUp(60);
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		await sendBroadcast(org.id, b.id, null, t0, {
			ab_test: { subjects: ["Subject B"], metric: "opens", size: 50, wait_minutes: 60 },
		});
		await runBroadcasts(t0, b.id);
		const test = await emailsOf(b.id);
		// About half are in the test, split between A and B.
		expect(test.length).toBeGreaterThan(15);
		expect(test.length).toBeLessThan(45);
		expect(new Set(test.map((e) => e.variant))).toEqual(new Set([0, 1]));
		for (const e of test) expect(e.subject).toBe(e.variant === 0 ? "Subject A" : "Subject B");
		expect(await broadcast(b.id)).toMatchObject({
			status: "testing",
			test_ends_at: new Date(t0 + 3_600_000).toISOString(),
		});

		// B gets the opens.
		await db
			.update(schema.emails)
			.set({ sent_at: new Date(t0).toISOString() })
			.where(eq(schema.emails.broadcast_id, b.id));
		for (const e of test.filter((e) => e.variant === 1))
			await db
				.update(schema.emails)
				.set({ opened_at: new Date(t0).toISOString() })
				.where(eq(schema.emails.id, e.id));

		// Not before the test ends.
		expect(await runBroadcasts(t0 + 30 * 60_000)).toBe(0);
		await runBroadcasts(t0 + 61 * 60_000);
		const all = await emailsOf(b.id);
		expect(all).toHaveLength(60);
		const rest = all.filter((e) => e.variant === null);
		expect(rest.length).toBe(60 - test.length);
		expect(new Set(rest.map((e) => e.subject))).toEqual(new Set(["Subject B"]));
		expect(await broadcast(b.id)).toMatchObject({ status: "sent", ab_test: { winner: 1 } });
		const stats = await variantStats(b.id);
		expect(stats.find((s) => s.variant === 1)?.opened).toBe(
			test.filter((e) => e.variant === 1).length,
		);
		// The API's and the dashboard's answer: counts only.
		for (const s of stats)
			expect(Object.keys(s).sort()).toEqual([
				"clicked",
				"human_clicked",
				"human_opened",
				"opened",
				"sent",
				"total",
				"variant",
			]);
	});

	it("waits for the test to go out, then picks among the versions that did", async () => {
		const { org, b } = await setUp(60);
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const min = 60_000;
		const at = (m: number) => new Date(t0 + m * min).toISOString();
		await sendBroadcast(org.id, b.id, null, t0, {
			ab_test: { subjects: ["Subject B"], metric: "opens", size: 50, wait_minutes: 60 },
		});
		await runBroadcasts(t0, b.id);
		const test = await emailsOf(b.id);

		// The domain is paused: an hour on, nothing went out and nothing is decided.
		expect(await runBroadcasts(t0 + 61 * min)).toBe(0);
		expect(await broadcast(b.id)).toMatchObject({
			status: "testing",
			test_ends_at: at(121),
			ab_test: { winner: null },
		});

		// A's emails all fail and B's go out at 100 minutes: B gets its whole hour, and wins.
		const e = schema.emails;
		const ofVersion = (v: number) => and(eq(e.broadcast_id, b.id), eq(e.variant, v));
		await db.update(e).set({ status: "failed" }).where(ofVersion(0));
		await db
			.update(e)
			.set({ status: "sent", sent_at: at(100) })
			.where(ofVersion(1));
		expect(await runBroadcasts(t0 + 121 * min)).toBe(0);
		expect(await broadcast(b.id)).toMatchObject({ status: "testing", test_ends_at: at(160) });
		expect(await runBroadcasts(t0 + 160 * min)).toBe(60 - test.length);
		expect(await broadcast(b.id)).toMatchObject({ status: "sent", ab_test: { winner: 1 } });
	});

	it("stops, and says why, when no email of the test went out or is left to judge", async () => {
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const e = schema.emails;
		for (const gone of ["failed", "deleted"]) {
			const { org, b } = await setUp(60);
			await sendBroadcast(org.id, b.id, null, t0, {
				ab_test: { subjects: ["Subject B"], metric: "opens", size: 50, wait_minutes: 60 },
			});
			await runBroadcasts(t0, b.id);
			const ofTest = eq(e.broadcast_id, b.id);
			if (gone === "failed") await db.update(e).set({ status: "failed" }).where(ofTest);
			else await db.delete(e).where(ofTest);
			const before = (await emailsOf(b.id)).length;
			expect(await runBroadcasts(t0 + 61 * 60_000)).toBe(0);
			expect(await runBroadcasts(t0 + 24 * 60 * 60_000)).toBe(0);
			expect(await emailsOf(b.id)).toHaveLength(before);
			expect(await broadcast(b.id)).toMatchObject({
				status: "canceled",
				ab_test: { winner: null },
				error: expect.stringMatching(/no result.*send a copy/),
			});
			// The way on: a copy, a draft for the whole segment.
			expect(await duplicateBroadcast(org.id, b.id)).toMatchObject({
				status: "draft",
				segment_id: b.segment_id,
			});
		}
	});

	it("gives everyone A when nobody fell in the test", async () => {
		const { org, b } = await setUp(1);
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		await sendBroadcast(org.id, b.id, null, t0, {
			ab_test: { subjects: ["Subject B"], metric: "opens", size: 50, wait_minutes: 60 },
		});
		// Whether the one contact is in the test depends on its id: here it isn't.
		await db
			.update(schema.broadcasts)
			.set({ status: "testing", queued: 0 })
			.where(eq(schema.broadcasts.id, b.id));
		await db
			.update(schema.broadcasts)
			.set({ test_ends_at: new Date(t0).toISOString() })
			.where(eq(schema.broadcasts.id, b.id));
		await runBroadcasts(t0 + 61 * 60_000);
		expect(await broadcast(b.id)).toMatchObject({ status: "sent", ab_test: { winner: 0 } });
	});

	it("can't be combined with a local-time send", async () => {
		const { org, b } = await setUp(1);
		await expect(
			sendBroadcast(org.id, b.id, null, Date.now(), {
				ab_test: { subjects: ["B"] },
				local_time: "2030-01-01T09:00",
			}),
		).rejects.toThrow(/local time/);
	});
});

describe("a chunk that fails", () => {
	const t0 = Date.parse("2026-11-10T12:00:00Z");
	/** Every contact got exactly one email, with their own subject. */
	const expectAll = async (id: string, n: number) => {
		const emails = await emailsOf(id);
		expect(emails.map((e) => e.to[0]).sort()).toEqual(
			Array.from({ length: n }, (_, i) => `c${String(i).padStart(3, "0")}@guest.test`),
		);
		for (const e of emails) expect(e.subject).toBe(`Hi ${e.to[0]}`);
		expect(await broadcast(id)).toMatchObject({ status: "sent", queued: n, error: null });
	};

	it("while filling in the subjects skips nobody: the next run queues them all", async () => {
		const { org, b } = await setUp(3);
		await db
			.update(schema.broadcasts)
			.set({ subject: "Hi {{{EMAIL}}}" })
			.where(eq(schema.broadcasts.id, b.id));
		await sendBroadcast(org.id, b.id, null, t0);
		const spy = await atSecondContact(org.id, () =>
			Promise.reject(new Error("worker stopped")),
		);
		const queued = await runBroadcasts(t0, b.id).catch(() => "threw");
		spy.mockRestore();
		expect(await emailsOf(b.id)).toHaveLength(0);
		expect(await broadcast(b.id)).toMatchObject({ cursor: null, queued: 0 });
		expect(queued).toBe(0);
		expect((await broadcast(b.id))?.error).toMatch(/worker stopped/);
		expect(await runBroadcasts(t0 + 60_000)).toBe(3);
		await expectAll(b.id, 3);
	});

	it("while its emails go in leaves none behind, and two runs at once queue it once", async () => {
		const { org, b } = await setUp(3);
		await db
			.update(schema.broadcasts)
			.set({ subject: "Hi {{{EMAIL}}}" })
			.where(eq(schema.broadcasts.id, b.id));
		await sendBroadcast(org.id, b.id, null, t0);
		await db.run(
			sql`CREATE TRIGGER refuse BEFORE UPDATE OF cursor ON broadcasts BEGIN SELECT RAISE(ABORT, 'refused'); END`,
		);
		try {
			expect(await runBroadcasts(t0, b.id)).toBe(0);
		} finally {
			await db.run(sql`DROP TRIGGER refuse`);
		}
		expect(await emailsOf(b.id)).toHaveLength(0);
		expect(await broadcast(b.id)).toMatchObject({ cursor: null, queued: 0 });
		const both = await Promise.all([runBroadcasts(t0, b.id), runBroadcasts(t0, b.id)]);
		expect(both.sort()).toEqual([0, 3]);
		await expectAll(b.id, 3);
	});
});

describe("personal subjects", () => {
	const t0 = Date.parse("2026-11-10T12:00:00Z");
	const setSubject = (id: string, subject: string) =>
		db.update(schema.broadcasts).set({ subject }).where(eq(schema.broadcasts.id, id));

	it("reads the brand's properties once, not once per contact", async () => {
		const { org, b } = await setUp(12);
		await setSubject(b.id, "Hi {{{EMAIL}}}");
		// Years ahead: nothing is due, so the Dispatcher's own reads don't mix in.
		const later = Date.parse("2036-11-10T12:00:00Z");
		await sendBroadcast(org.id, b.id, null, later);
		// Only this brand's: a run may still be sending another test's emails.
		let reads = 0;
		const prepare = env.DB.prepare.bind(env.DB);
		const spy = vi.spyOn(env.DB, "prepare").mockImplementation((query) => {
			const statement = prepare(query);
			if (!/from "contact_properties"/.test(query)) return statement;
			const bind = statement.bind.bind(statement);
			statement.bind = (...values) => {
				if (values.includes(org.id)) reads++;
				return bind(...values);
			};
			return statement;
		});
		const queued = await runBroadcasts(later, b.id);
		spy.mockRestore();
		expect(queued).toBe(12);
		expect(reads).toBe(1);
	});

	it("too long for one statement go in several, each contact once", async () => {
		const { org, b } = await setUp(5);
		await createProperty(org.id, { key: "bio", type: "string" });
		// 5 × 39,000 characters of three bytes: 585 KB a contact, so three fit in a statement.
		await db
			.update(schema.contacts)
			.set({ properties: { bio: "€".repeat(39_000) } })
			.where(eq(schema.contacts.organization_id, org.id));
		await setSubject(b.id, "{{{contact.bio}}}".repeat(5));
		await sendBroadcast(org.id, b.id, null, t0);
		expect(await runBroadcasts(t0, b.id)).toBe(5);
		expect((await emailsOf(b.id)).map((e) => e.to[0]).sort()).toEqual(
			[0, 1, 2, 3, 4].map((i) => `c00${i}@guest.test`),
		);
		expect(await broadcast(b.id)).toMatchObject({ status: "sent", queued: 5, error: null });
	});

	it("longer than a statement takes on its own is cut, and holds nobody up", async () => {
		const { org, b } = await setUp(2);
		await createProperty(org.id, { key: "bio", type: "string" });
		await db
			.update(schema.contacts)
			.set({ properties: { bio: "€".repeat(100_000) } })
			.where(eq(schema.contacts.email, "c000@guest.test"));
		await setSubject(b.id, `Hi${"{{{contact.bio}}}".repeat(8)}`);
		await sendBroadcast(org.id, b.id, null, t0);
		expect(await runBroadcasts(t0, b.id)).toBe(2);
		const subjects = (await emailsOf(b.id)).map((e) => e.subject.length).sort((p, q) => p - q);
		expect(subjects).toEqual([2, 998]);
	});
});

describe("a reschedule while its first chunk is being prepared", () => {
	it("wins: nothing goes out until the new time, and then as asked", async () => {
		const { org, b } = await setUp(3);
		const t0 = Date.parse("2026-11-10T12:00:00Z");
		const later = "2026-11-17T12:00:00.000Z";
		await db
			.update(schema.broadcasts)
			.set({ subject: "Hi {{{EMAIL}}}" })
			.where(eq(schema.broadcasts.id, b.id));
		await sendBroadcast(org.id, b.id, null, t0);
		// It's moved while the second contact's subject is filled in.
		let moved: string | null | undefined;
		const spy = await atSecondContact(org.id, async () => {
			const x = await sendBroadcast(org.id, b.id, later, t0 + 1000, {
				ab_test: { subjects: ["B {{{EMAIL}}}"], size: 50 },
			});
			moved = x.scheduled_at;
		});
		const queued = await runBroadcasts(t0, b.id);
		spy.mockRestore();
		expect(moved).toBe(later);
		expect(queued).toBe(0);
		expect(await emailsOf(b.id)).toHaveLength(0);
		expect(await broadcast(b.id)).toMatchObject({
			status: "scheduled",
			scheduled_at: later,
			cursor: null,
			queued: 0,
			started_at: null,
			error: null,
		});
		expect(await runBroadcasts(t0 + 60_000, b.id)).toBe(0);
		await runBroadcasts(Date.parse(later), b.id);
		expect((await broadcast(b.id))?.status).toBe("testing");
	});
});

describe("local-time sends", () => {
	it("knows when a wall-clock time happens in a zone", () => {
		expect(
			new Date(zonedInstant("2026-11-10T09:00", "America/Mexico_City")).toISOString(),
		).toBe("2026-11-10T15:00:00.000Z");
		expect(new Date(zonedInstant("2026-07-10T09:00", "Europe/Madrid")).toISOString()).toBe(
			"2026-07-10T07:00:00.000Z",
		);
		const { first, last } = localSpan("2026-11-10T09:00");
		expect(new Date(first).toISOString()).toBe("2026-11-09T19:00:00.000Z");
		expect(new Date(last).toISOString()).toBe("2026-11-10T21:00:00.000Z");
	});

	it("queues each contact for their own 9:00, and those unplaced in the deployment's zone", async () => {
		const { org, b } = await setUp(3);
		await db
			.update(schema.contacts)
			.set({ timezone: "Asia/Tokyo" })
			.where(eq(schema.contacts.email, "c000@guest.test"));
		await db
			.update(schema.contacts)
			.set({ timezone: "America/Mexico_City" })
			.where(eq(schema.contacts.email, "c001@guest.test"));
		const t0 = Date.parse("2026-11-09T12:00:00Z");
		const row = await sendBroadcast(org.id, b.id, null, t0, { local_time: "2026-11-10T09:00" });
		expect(row.scheduled_at).toBe("2026-11-09T19:00:00.000Z");
		expect(await runBroadcasts(t0)).toBe(0);
		await runBroadcasts(Date.parse("2026-11-09T19:00:00Z"));
		const at = Object.fromEntries((await emailsOf(b.id)).map((e) => [e.to[0], e.send_at]));
		expect(at).toEqual({
			"c000@guest.test": "2026-11-10T00:00:00.000Z",
			"c001@guest.test": "2026-11-10T15:00:00.000Z",
			// The test deployment's TIMEZONE, or UTC.
			"c002@guest.test": new Date(
				zonedInstant("2026-11-10T09:00", process.env.TIMEZONE || "UTC"),
			).toISOString(),
		});
	});
});

describe("resends and time zones", () => {
	it("resends to those who didn't open or click", async () => {
		const { org, b } = await setUp(3);
		await sendBroadcast(org.id, b.id, null);
		await runBroadcasts(Date.now(), b.id);
		const sent = await emailsOf(b.id);
		const now = new Date().toISOString();
		await db
			.update(schema.emails)
			.set({ sent_at: now })
			.where(eq(schema.emails.broadcast_id, b.id));
		const byTo = (a: string) => sent.find((e) => e.to[0] === a)?.id as string;
		await db
			.update(schema.emails)
			.set({ opened_at: now })
			.where(eq(schema.emails.id, byTo("c000@guest.test")));
		await db
			.update(schema.emails)
			.set({ clicked_at: now })
			.where(eq(schema.emails.id, byTo("c001@guest.test")));

		expect(await broadcast(b.id)).toMatchObject({ status: "sent" });
		const again = await resendBroadcast(org.id, b.id, { subject: "Did you see this?" });
		expect(again).toMatchObject({
			status: "draft",
			resend_of: b.id,
			subject: "Did you see this?",
		});
		await sendBroadcast(org.id, again.id, null);
		await runBroadcasts(Date.now(), again.id);
		expect((await emailsOf(again.id)).map((e) => [e.to[0], e.subject])).toEqual([
			["c002@guest.test", "Did you see this?"],
		]);

		// Its time zone is kept from where they open or click.
		await learnTimezone(byTo("c002@guest.test"), "Europe/Madrid");
		const c = await db
			.select()
			.from(schema.contacts)
			.where(
				and(
					eq(schema.contacts.email, "c002@guest.test"),
					eq(schema.contacts.organization_id, org.id),
				),
			)
			.get();
		expect(c?.timezone).toBe("Europe/Madrid");
	});
});

describe("broadcast reports", () => {
	it("counts each link's clickers, hour-by-hour opens and the apps people read in", async () => {
		const { org, b } = await setUp(3);
		await sendBroadcast(org.id, b.id, null);
		await runBroadcasts(Date.now(), b.id);
		const sent = await emailsOf(b.id);
		const start = "2026-11-10T09:15:00.000Z";
		await db
			.update(schema.emails)
			.set({ sent_at: start, opened_at: "2026-11-10T10:05:00.000Z" })
			.where(eq(schema.emails.broadcast_id, b.id));
		const event = (i: number, type: string, data: Record<string, unknown>) => ({
			id: `ev-${b.id}-${i}`,
			email_id: sent[i % sent.length]?.id as string,
			organization_id: org.id,
			type,
			at: start,
			data,
		});
		await db.insert(schema.emailEvents).values([
			event(0, "email.clicked", { click: { link: "https://hotel.test/rooms" } }),
			event(3, "email.clicked", { click: { link: "https://hotel.test/rooms" } }),
			event(1, "email.clicked", { click: { link: "https://hotel.test/rooms" } }),
			event(2, "email.clicked", { click: { link: "https://hotel.test/spa" } }),
			event(4, "email.opened", {
				open: {
					userAgent:
						"Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)",
				},
			}),
			event(5, "email.opened", {
				open: {
					userAgent:
						"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
				},
			}),
		]);
		const r = await broadcastReport(b.id, start, Date.parse("2026-11-10T12:30:00Z"));
		expect(r.links).toEqual([
			{ url: "https://hotel.test/rooms", clicks: 3, people: 2 },
			{ url: "https://hotel.test/spa", clicks: 1, people: 1 },
		]);
		expect(r.timeline.map((t) => [t.hour.slice(11, 13), t.opens])).toEqual([
			["09", 0],
			["10", 3],
			["11", 0],
			["12", 0],
		]);
		expect(r.apps.map((a) => a.name).sort()).toEqual(["Apple Mail (iPhone)", "Gmail"]);
	});
});

describe("a queued broadcast on its way out", () => {
	/** Runs until nothing is due or on its way: the Dispatcher's own alarm may have taken some. */
	const dispatch = () =>
		vi.waitFor(async () => {
			await runInDurableObject(
				env.DISPATCHER.get(env.DISPATCHER.idFromName("dispatcher")),
				(o) => (o as Dispatcher).alarm(),
			);
			const e = schema.emails;
			const due = and(
				inArray(e.status, ["queued", "scheduled", "sending"]),
				lte(e.send_at, new Date().toISOString()),
			);
			const going = await db
				.select()
				.from(e)
				.where(or(due, eq(e.status, "sending")));
			expect(going).toEqual([]);
		});

	/** Queued for a local time days away: nothing goes until `makeDue`. */
	async function setUpQueued(n: number, topic?: string) {
		const s = await setUp(n, topic);
		const local_time = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 16);
		const x = await sendBroadcast(s.org.id, s.b.id, null, Date.now(), { local_time });
		expect(await runBroadcasts(Date.parse(x.scheduled_at as string), x.id)).toBe(n);
		return s;
	}

	/** Who this organization's emails went to (a run may still be sending another test's). */
	const sentBy = (s: Awaited<ReturnType<typeof setUp>>) =>
		s.aws.sends
			.filter((x) => String(x.body.FromEmailAddress).includes(s.org.domain))
			.map((x) => (x.body.Destination as { ToAddresses: string[] }).ToAddresses[0]);

	/** The local time has come for these contacts (at once, so one run claims them all). */
	const makeDue = (...contacts: number[]) =>
		db
			.update(schema.emails)
			.set({ send_at: new Date(Date.now() - 1000).toISOString() })
			.where(
				inArray(
					schema.emails.recipient,
					contacts.map((i) => `c00${i}@guest.test`),
				),
			);

	it("stops at a cancel that comes while a run is sending: only what was on its way goes", async () => {
		const s = await setUpQueued(4);
		// Three are claimed together; the fourth still waits for its time.
		await makeDue(0, 1, 2);
		const outside = vi.mocked(fetch).getMockImplementation() as typeof fetch;
		vi.mocked(fetch).mockImplementation(async (...a) => {
			const res = await outside(...a);
			if (sentBy(s).length === 1) await cancelBroadcast(s.org.id, s.b.id);
			return res;
		});
		await dispatch();
		expect(sentBy(s).length).toBeGreaterThan(0);
		expect(sentBy(s)).not.toContain("c003@guest.test");
		// Its time comes: canceled, it stays.
		await makeDue(3);
		await dispatch();
		for (const e of await emailsOf(s.b.id))
			expect(e.status).toBe(sentBy(s).includes(e.to[0] as string) ? "sent" : "canceled");
	});

	it("skips who unsubscribed, left the topic or was suppressed after it was queued", async () => {
		const s = await setUpQueued(4, "Offers");
		const queued = new Map((await emailsOf(s.b.id)).map((e) => [e.to[0], e]));
		const first = queued.get("c000@guest.test");
		expect(first?.unsubscribe_group).toMatch(/^topic:/);
		// One uses its email's link (the topic), one leaves every broadcast, one is suppressed.
		const token = await unsubscribeToken(first?.id as string, "c000@guest.test");
		const left = await handleUnsubscribePage(
			new Request(`https://mailroom.test/unsubscribe?t=${encodeURIComponent(token)}`, {
				method: "POST",
				body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }),
			}),
		);
		expect(left.status).toBe(200);
		await updateContact(s.org.id, "c001@guest.test", { unsubscribed: true });
		await addSuppression(s.org.id, "c002@guest.test");
		await makeDue(0, 1, 2, 3);
		await dispatch();
		expect(sentBy(s)).toEqual(["c003@guest.test"]);
		const after = (await emailsOf(s.b.id)).map((e) => [e.to[0], e.status, e.error]);
		expect(after.sort()).toEqual([
			[
				"c000@guest.test",
				"suppressed",
				`c000@guest.test: unsubscribed (${first?.unsubscribe_group})`,
			],
			["c001@guest.test", "suppressed", "c001@guest.test: unsubscribed (broadcasts)"],
			["c002@guest.test", "suppressed", "c002@guest.test: suppressed (manual)"],
			["c003@guest.test", "sent", null],
		]);
	});

	it("reports a late suppression, and sends nothing, even if it can't be counted", async () => {
		const s = await setUpQueued(1);
		const hook = `wh_${s.org.id}`;
		await db.insert(schema.webhooks).values({
			id: hook,
			organization_id: s.org.id,
			url: "https://hooks.test/in",
			secret: "whsec_dGVzdA==",
			events: ["email.suppressed"],
			created_at: new Date().toISOString(),
		});
		await addSuppression(s.org.id, "c000@guest.test");
		const told = () =>
			db
				.select()
				.from(schema.webhookDeliveries)
				.where(eq(schema.webhookDeliveries.webhook_id, hook));
		await db.run(
			sql`CREATE TRIGGER no_stats BEFORE INSERT ON daily_stats BEGIN SELECT RAISE(ABORT, 'database down'); END`,
		);
		try {
			await makeDue(0);
			await dispatch();
		} finally {
			await db.run(sql`DROP TRIGGER no_stats`);
		}
		expect((await emailsOf(s.b.id))[0]?.status).toBe("suppressed");
		expect(await told()).toHaveLength(1);
		expect(sentBy(s)).toEqual([]);
	});
});
