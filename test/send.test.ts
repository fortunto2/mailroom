import { env, runInDurableObject } from "cloudflare:test";
import { eq, inArray, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultCredentialsError } from "@/server/aws-health";
import { settleQuery } from "@/server/cron";
import { db, schema } from "@/server/db";
import { claimDue, type Dispatcher } from "@/server/dispatcher";
import { applySesEvent } from "@/server/events";
import { createEmails, MAX_ATTEMPTS, markRefused, parseSend, storedContent } from "@/server/send";
import { setSetting } from "@/server/settings";
import { addSuppression } from "@/server/suppressions";
import * as transports from "@/server/transports";
import { fakeOutside, seedOrg, uid } from "./helpers";

const rawOf = (send: { body: Record<string, unknown> }) =>
	new TextDecoder().decode(
		Uint8Array.from(atob((send.body.Content as { Raw: { Data: string } }).Raw.Data), (c) =>
			c.charCodeAt(0),
		),
	);

const emailRow = (id: string) =>
	db.select().from(schema.emails).where(eq(schema.emails.id, id)).get();

const dispatcher = () => env.DISPATCHER.get(env.DISPATCHER.idFromName("dispatcher"));

/**
 * Runs the Dispatcher's alarm until nothing is queued or being sent. Its own alarms (it sets the
 * next run at once while more is waiting) run alongside: claims keep them from sending twice.
 */
async function drain(max = 100) {
	for (let i = 0; i < max; i++) {
		await runInDurableObject(dispatcher(), (o: Dispatcher) => o.alarm());
		const left = await db
			.select({ id: schema.emails.id })
			.from(schema.emails)
			.where(inArray(schema.emails.status, ["queued", "sending"]))
			.limit(1);
		if (!left.length) break;
		await new Promise((r) => setTimeout(r, 10));
	}
	await runInDurableObject(dispatcher(), (_o: Dispatcher, state) => state.storage.deleteAlarm());
}

// The queue is the whole emails table: each test starts with it empty.
beforeEach(async () => {
	await db.delete(schema.emailBodies);
	await db.delete(schema.emails);
});

describe("sending", () => {
	it("sends one email now through the organization's tenant and configuration set", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		const [r] = await createEmails(org.id, [
			parseSend({
				from: `Reservas <reservas@${org.domain}>`,
				to: "ana@cliente.test",
				subject: "Su reserva",
				html: "<p>Hola</p>",
				tags: [{ name: "kind", value: "booking" }],
			}),
		]);
		expect(r?.status).toBe("sent");
		expect(aws.sends).toHaveLength(1);
		const body = aws.sends[0]?.body as Record<string, unknown>;
		expect(body.TenantName).toBe(`mailroom-${org.slug}`);
		expect(body.ConfigurationSetName).toBe(org.configurationSet);
		expect(body.FromEmailAddress).toBe(`"Reservas" <reservas@${org.domain}>`);
		expect(rawOf(aws.sends[0] as never)).toContain(`From: "Reservas" <reservas@${org.domain}>`);
		expect(body.EmailTags).toEqual([
			{ Name: "mailroom_id", Value: r?.id },
			{ Name: "mailroom_org", Value: org.id },
			{ Name: "kind", Value: "booking" },
		]);
		expect(rawOf(aws.sends[0] as never)).toContain("Subject: Su reserva");
		const row = await emailRow(r?.id as string);
		expect(row?.status).toBe("sent");
		expect(row?.message_id).toMatch(/^0100-fake-/);
		expect((await storedContent(row?.id as string))?.content.html).toBe("<p>Hola</p>");
	});

	it("refuses a domain the organization doesn't own or hasn't verified, and an org not set up", async () => {
		fakeOutside();
		const org = await seedOrg();
		const other = await seedOrg();
		await expect(
			createEmails(org.id, [
				parseSend({ from: `a@${other.domain}`, to: "b@c.test", subject: "s", text: "t" }),
			]),
		).rejects.toMatchObject({ status: 403, code: "invalid_from_address" });
		await db
			.update(schema.domains)
			.set({ status: "pending" })
			.where(eq(schema.domains.id, org.domainId));
		const { forgetOrg } = await import("@/server/org");
		forgetOrg(org.id);
		await expect(
			createEmails(org.id, [
				parseSend({ from: `a@${org.domain}`, to: "b@c.test", subject: "s", text: "t" }),
			]),
		).rejects.toMatchObject({ status: 403 });
		const notReady = await seedOrg({ ready: false });
		await expect(
			createEmails(notReady.id, [
				parseSend({
					from: `a@${notReady.domain}`,
					to: "b@c.test",
					subject: "s",
					text: "t",
				}),
			]),
		).rejects.toMatchObject({ code: "brand_not_ready" });
	});

	it("leaves out suppressed, misspelled and dead-domain recipients; never sends to nobody", async () => {
		const aws = fakeOutside({ deadDomains: ["no-existe.test"] });
		const org = await seedOrg();
		await addSuppression(org.id, "Rebote@Cliente.test");
		const [mixed] = await createEmails(org.id, [
			parseSend({
				from: `a@${org.domain}`,
				to: ["ok@cliente.test", "rebote@cliente.test", "ana@gmial.com"],
				cc: "x@no-existe.test",
				subject: "s",
				text: "t",
			}),
		]);
		expect(mixed?.status).toBe("sent");
		const sent = aws.sends[0]?.body.Destination as Record<string, string[]>;
		expect(sent.ToAddresses).toEqual(["ok@cliente.test"]);
		expect(sent.CcAddresses).toBeUndefined();
		const row = await emailRow(mixed?.id as string);
		expect(Object.keys(row?.dropped ?? {}).sort()).toEqual(
			["ana@gmial.com", "rebote@cliente.test", "x@no-existe.test"].sort(),
		);
		// The record keeps who it was addressed to.
		expect(row?.to).toEqual(["ok@cliente.test", "rebote@cliente.test", "ana@gmial.com"]);

		const [onlySuppressed] = await createEmails(org.id, [
			parseSend({
				from: `a@${org.domain}`,
				to: "rebote@cliente.test",
				subject: "s",
				text: "t",
			}),
		]);
		expect(onlySuppressed?.status).toBe("suppressed");
		expect(aws.sends).toHaveLength(1);
	});

	it("replays an idempotent request, refuses the key with another body, and sends once under a race", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		const input = parseSend({
			from: `a@${org.domain}`,
			to: "b@cliente.test",
			subject: "s",
			text: "t",
		});
		const key = `key-${uid()}`;
		const [first] = await createEmails(org.id, [input], { idempotencyKey: key });
		const [again] = await createEmails(org.id, [input], { idempotencyKey: key });
		expect(again?.id).toBe(first?.id);
		expect(aws.sends).toHaveLength(1);
		await expect(
			createEmails(org.id, [{ ...input, subject: "other" }], { idempotencyKey: key }),
		).rejects.toMatchObject({ status: 409 });
		// A day later the key is free again.
		const later = await createEmails(org.id, [input], {
			idempotencyKey: key,
			now: Date.now() + 86_400_000 + 60_000,
		});
		expect(later[0]?.id).not.toBe(first?.id);

		// Five requests with one key at once: one email, one send.
		const raceKey = `race-${uid()}`;
		const before = aws.sends.length;
		const results = await Promise.all(
			Array.from({ length: 5 }, () =>
				createEmails(org.id, [input], { idempotencyKey: raceKey }),
			),
		);
		expect(new Set(results.map((r) => r[0]?.id)).size).toBe(1);
		expect(aws.sends.length - before).toBe(1);
	});

	it("frees a batch's key a day later, and leaves another request's alone", async () => {
		fakeOutside();
		const org = await seedOrg();
		const inputs = (...to: string[]) =>
			to.map((n) =>
				parseSend({ from: `a@${org.domain}`, to: `${n}@x.test`, subject: "s", text: "t" }),
			);
		const key = `day-${uid()}`;
		const later = { idempotencyKey: key, now: Date.now() + 86_400_000 + 60_000 };
		const first = await createEmails(org.id, inputs("a", "b", "c"), { idempotencyKey: key });
		const [other] = await createEmails(org.id, inputs("d"), {
			idempotencyKey: `${key}#9`,
			now: later.now,
		});
		// Reused for a shorter batch, then replayed.
		const second = await createEmails(org.id, inputs("a", "b"), later);
		expect(second).toHaveLength(2);
		for (const s of second) expect(first.map((f) => f.id)).not.toContain(s.id);
		expect((await createEmails(org.id, inputs("a", "b"), later)).map((s) => s.id)).toEqual(
			second.map((s) => s.id),
		);
		for (const f of first) expect((await emailRow(f.id))?.idempotency_key).toBeNull();
		expect((await emailRow(other?.id as string))?.idempotency_key).toBe(`${key}#9`);
		// One whose first key was freed alone, as it used to be, isn't stuck.
		await db
			.update(schema.emails)
			.set({ idempotency_key: null })
			.where(eq(schema.emails.id, second[0]?.id as string));
		const next = { idempotencyKey: key, now: later.now + 86_400_000 + 60_000 };
		expect(await createEmails(org.id, inputs("a", "b"), next)).toHaveLength(2);
	});

	it("queues a batch of 150 and the Dispatcher sends each exactly once", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		const inputs = Array.from({ length: 150 }, (_, i) =>
			parseSend({
				from: `a@${org.domain}`,
				to: `cliente${i}@cliente.test`,
				subject: `Aviso ${i}`,
				text: "t",
			}),
		);
		const results = await createEmails(org.id, inputs);
		expect(results).toHaveLength(150);
		expect(results.every((r) => r.status === "queued")).toBe(true);
		expect(aws.sends).toHaveLength(0);
		await drain();
		expect(aws.sends).toHaveLength(150);
		const ids = aws.sends.map(
			(s) => (s.body.EmailTags as { Name: string; Value: string }[])[0]?.Value,
		);
		expect(new Set(ids).size).toBe(150);
		const rows = await db.select({ status: schema.emails.status }).from(schema.emails);
		expect(rows).toHaveLength(150);
		expect(rows.every((r) => r.status === "sent")).toBe(true);
	});

	it("never lets two runs claim the same email", async () => {
		fakeOutside();
		const org = await seedOrg();
		await createEmails(
			org.id,
			Array.from({ length: 120 }, (_, i) =>
				parseSend({
					from: `a@${org.domain}`,
					to: `c${i}@cliente.test`,
					subject: "s",
					text: "t",
				}),
			),
		);
		const runs = await Promise.all(Array.from({ length: 6 }, () => claimDue(Date.now(), 30)));
		const claimed = runs.flat().map((r) => r.id);
		expect(new Set(claimed).size).toBe(claimed.length);
		// Claimed ones aren't claimable again until their claim runs out.
		expect(claimed).toHaveLength(120);
		expect(await claimDue(Date.now(), 90)).toHaveLength(0);
		// A claim left by a run that died is claimable again after five minutes.
		const again = [
			...(await claimDue(Date.now() + 6 * 60_000, 90)),
			...(await claimDue(Date.now() + 6 * 60_000, 90)),
		];
		expect(again).toHaveLength(120);
	});

	it("schedules for 11:30 pm Mexico time on the 31st and sends it then", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		const now = Date.parse("2026-12-30T12:00:00-06:00");
		const [r] = await createEmails(
			org.id,
			[
				parseSend({
					from: `a@${org.domain}`,
					to: "b@cliente.test",
					subject: "Feliz año",
					text: "t",
					scheduled_at: "2026-12-31T23:30:00-06:00",
				}),
			],
			{ now },
		);
		expect(r?.status).toBe("scheduled");
		const row = await emailRow(r?.id as string);
		expect(row?.send_at).toBe("2027-01-01T05:30:00.000Z");
		expect(await claimDue(Date.parse("2026-12-31T23:29:00-06:00"), 50)).toEqual([]);
		const due = await claimDue(Date.parse("2026-12-31T23:30:00-06:00"), 50);
		expect(due.map((d) => d.id)).toContain(r?.id);
		expect(aws.sends).toHaveLength(0);
	});

	it("retries SES's transient errors with backoff and gives up on a rejection", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		aws.failNext(500, "InternalFailure");
		const [transient] = await createEmails(org.id, [
			parseSend({ from: `a@${org.domain}`, to: "b@cliente.test", subject: "s", text: "t" }),
		]);
		expect(transient?.status).toBe("queued");
		const row = await emailRow(transient?.id as string);
		expect(row?.attempts).toBe(1);
		expect(Date.parse(row?.send_at as string)).toBeGreaterThan(Date.now());

		aws.failNext(400, "MessageRejected");
		const [rejected] = await createEmails(org.id, [
			parseSend({ from: `a@${org.domain}`, to: "c@cliente.test", subject: "s", text: "t" }),
		]);
		expect(rejected?.status).toBe("failed");
		expect(rejected?.error?.code).toBe("message_rejected");
		expect(MAX_ATTEMPTS).toBeGreaterThan(1);
	});

	it("retries an immediate send with its attachments, or fails it when they're too large to keep", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		const send = (to: string, content: string, filename = "invoice.txt") =>
			createEmails(org.id, [
				parseSend({
					from: `a@${org.domain}`,
					to,
					subject: "Invoice",
					text: "t",
					attachments: [{ filename, content }],
				}),
			]);
		const invoice = btoa("Total: 120.00");
		aws.failNext(500, "InternalFailure");
		const [r] = await send("b@cliente.test", invoice);
		expect(r?.status).toBe("queued");
		await db
			.update(schema.emails)
			.set({ send_at: new Date(Date.now() - 1000).toISOString() })
			.where(eq(schema.emails.id, r?.id as string));
		await runInDurableObject(dispatcher(), (o: Dispatcher) => o.alarm());
		expect((await emailRow(r?.id as string))?.status).toBe("sent");
		expect(aws.sends).toHaveLength(1);
		expect(rawOf(aws.sends[0] as (typeof aws.sends)[0])).toContain(invoice);
		// Once sent, only the rest is kept.
		expect((await storedContent(r?.id as string))?.content.attachments).toBeUndefined();

		// Random bytes don't compress: over what a queued email may hold.
		let big = "";
		for (let i = 0; i < 32; i++)
			big += String.fromCharCode(...crypto.getRandomValues(new Uint8Array(60_000)));
		aws.failNext(500, "InternalFailure");
		const [large] = await send("c@cliente.test", btoa(big), "photo.raw");
		expect(large?.status).toBe("failed");
		expect(large?.error?.message).toContain("too large to keep for a retry");

		// Refused keys fail it as well, and are still reported as the account's problem.
		await setSetting("aws_credentials_error", "");
		aws.failNext(403, "AccessDeniedException");
		const [denied] = await send("d@cliente.test", btoa(big), "photo.raw");
		expect(denied?.status).toBe("failed");
		expect((await defaultCredentialsError())?.message).toContain("AccessDenied");
		await setSetting("aws_credentials_error", "");
	});

	it("hands attachments and inline images to Resend and Postmark", async () => {
		const posts: Record<string, unknown>[] = [];
		const aws = fakeOutside({
			extra: async (url, init) => {
				if (!["api.resend.com", "api.postmarkapp.com"].includes(url.host)) return;
				posts.push(JSON.parse(String(init?.body)));
				return Response.json({ id: "x", MessageID: "x" });
			},
		});
		const org = await seedOrg();
		const pixel =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const invoice = btoa("Total: 120.00");
		for (const provider of ["resend", "postmark"]) {
			await transports.saveBrandTransport(org.id, {
				provider,
				api_key: "key_123456",
				enabled: true,
			});
			const [r] = await createEmails(org.id, [
				parseSend({
					from: `a@${org.domain}`,
					to: "b@cliente.test",
					subject: "Invoice",
					html: '<img src="cid:logo">',
					attachments: [
						{ filename: "invoice.txt", content: invoice },
						{ filename: "logo.png", content: pixel, content_id: "logo" },
					],
				}),
			]);
			expect(r?.status).toBe("sent");
		}
		expect(aws.sends).toHaveLength(0);
		expect(posts[0]?.attachments).toEqual([
			{ filename: "invoice.txt", content: invoice, content_type: "text/plain" },
			{
				filename: "logo.png",
				content: pixel,
				content_type: "image/png",
				content_id: "logo",
			},
		]);
		expect(posts[1]?.Attachments).toEqual([
			{ Name: "invoice.txt", Content: invoice, ContentType: "text/plain" },
			{ Name: "logo.png", Content: pixel, ContentType: "image/png", ContentID: "cid:logo" },
		]);
	});

	describe("when a provider took it and the database can't record it", () => {
		const alarm = () => runInDurableObject(dispatcher(), (o: Dispatcher) => o.alarm());
		const sentTo = (aws: ReturnType<typeof fakeOutside>, to: string) =>
			aws.sends.filter((s) => JSON.stringify(s.body.Destination).includes(to)).length;
		const attached = [{ filename: "invoice.txt", content: btoa("Total: 120.00") }];

		/** While `run` goes, D1 refuses message ids and nothing else. */
		async function unrecorded<T>(run: () => Promise<T>): Promise<T> {
			await db.run(
				sql.raw(
					"CREATE TRIGGER no_message_id BEFORE UPDATE OF message_id ON emails WHEN NEW.message_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'database down'); END",
				),
			);
			try {
				return await run();
			} finally {
				await db.run(sql.raw("DROP TRIGGER no_message_id"));
			}
		}

		/** A queued email with an attachment, sent by a run that couldn't record it. */
		async function sentUnrecorded(to: string) {
			const aws = fakeOutside();
			const org = await seedOrg();
			const id = await unrecorded(async () => {
				const [r] = await createEmails(
					org.id,
					[
						parseSend({
							from: `a@${org.domain}`,
							to,
							subject: "s",
							text: "t",
							attachments: attached,
						}),
					],
					{ queue: true },
				);
				await alarm();
				return r?.id as string;
			});
			expect(sentTo(aws, to)).toBe(1);
			expect((await emailRow(id))?.status).toBe("sending");
			expect((await storedContent(id))?.content.attachments).toHaveLength(1);
			return { aws, id };
		}

		it("records it on the next run, never sends it again, and lets its files go", async () => {
			const { aws, id } = await sentUnrecorded("later@cliente.test");
			await alarm();
			const row = await emailRow(id);
			expect(row?.status).toBe("sent");
			expect(row?.message_id).toMatch(/^0100-fake-/);
			expect((await storedContent(id))?.content.attachments).toBeUndefined();
			expect(sentTo(aws, "later@cliente.test")).toBe(1);
		});

		it("lets its files go too when SES's event settled it first", async () => {
			const { id } = await sentUnrecorded("event@cliente.test");
			await db
				.update(schema.emails)
				.set({ status: "delivered", sent_at: new Date().toISOString() })
				.where(eq(schema.emails.id, id));
			await alarm();
			expect((await emailRow(id))?.status).toBe("delivered");
			expect((await storedContent(id))?.content.attachments).toBeUndefined();
		});

		it("calls it sent rather than send it twice when its message id can't be noted either", async () => {
			const refuse = await runInDurableObject(dispatcher(), (_o: Dispatcher, state) => {
				const put = state.storage.put.bind(state.storage) as (
					k: string,
					v: unknown,
				) => Promise<void>;
				return vi.spyOn(state.storage, "put").mockImplementation((async (
					k: string,
					v: unknown,
				) => {
					if (k.startsWith("unrecorded:") && v) throw new Error("storage down");
					await put(k, v);
				}) as unknown as typeof state.storage.put);
			});
			const aws = fakeOutside();
			const org = await seedOrg();
			const to = "twice@cliente.test";
			const input = parseSend({ from: `a@${org.domain}`, to, subject: "s", text: "t" });
			const id = await unrecorded(async () => {
				const [r] = await createEmails(org.id, [input], { queue: true });
				await alarm();
				return r?.id as string;
			}).finally(() => refuse.mockRestore());
			expect(await emailRow(id)).toMatchObject({ status: "sent", message_id: null });
			await alarm();
			expect(sentTo(aws, to)).toBe(1);
		});

		it("records an immediate send too, on a provider that sends no events", async () => {
			const message = `resend-${uid()}`;
			fakeOutside({
				extra: (url) =>
					url.host === "api.resend.com" ? Response.json({ id: message }) : undefined,
			});
			const org = await seedOrg();
			await transports.saveBrandTransport(org.id, {
				provider: "resend",
				api_key: "key_123456",
				enabled: true,
			});
			const [r] = await unrecorded(() =>
				createEmails(org.id, [
					parseSend({
						from: `a@${org.domain}`,
						to: "now@cliente.test",
						subject: "s",
						text: "t",
					}),
				]),
			);
			expect(r?.status).toBe("sent");
			expect((await emailRow(r?.id as string))?.status).toBe("sending");
			await alarm();
			expect(await emailRow(r?.id as string)).toMatchObject({
				status: "sent",
				message_id: `resend:${message}`,
			});
		});
	});

	describe("when the provider's answer is lost", () => {
		const alarm = () => runInDurableObject(dispatcher(), (o: Dispatcher) => o.alarm());
		const due = (id: string) =>
			db
				.update(schema.emails)
				.set({
					send_at: new Date(Date.now() - 1000).toISOString(),
					locked_until: new Date(Date.now() - 1000).toISOString(),
				})
				.where(eq(schema.emails.id, id));

		/** The cron, once SES's event has had its ten minutes. */
		const cron = () => settleQuery(Date.now() + 11 * 60_000);

		/** The next request to this host arrives, and its answer never does. */
		async function losing(host: string) {
			const outside = vi.mocked(fetch).getMockImplementation() as typeof fetch;
			let lost = false;
			vi.mocked(fetch).mockImplementation(async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				const res = await outside(input, init);
				if (lost || new URL(url).host !== host) return res;
				lost = true;
				throw new DOMException("The operation timed out", "TimeoutError");
			});
		}
		const input = (domain: string, to: string) =>
			parseSend({ from: `a@${domain}`, to, subject: "s", text: "t" });

		it("never asks SES again: it fails as unknown, and SES's event settles it", async () => {
			const aws = fakeOutside();
			await losing("email.us-east-1.amazonaws.com");
			const org = await seedOrg();
			const [r] = await createEmails(org.id, [input(org.domain, "q@cliente.test")], {
				queue: true,
			});
			const id = r?.id as string;
			await alarm();
			expect(aws.sends).toHaveLength(1);
			expect((await emailRow(id))?.status).toBe("sending");
			await alarm();
			// Written days before (scheduled, say), it still waits for the event from this try.
			await db
				.update(schema.emails)
				.set({ created_at: new Date(Date.now() - 3 * 86_400_000).toISOString() })
				.where(eq(schema.emails.id, id));
			await settleQuery(Date.now());
			expect((await emailRow(id))?.status).toBe("sending");
			await cron();
			expect(aws.sends).toHaveLength(1);
			expect(await emailRow(id)).toMatchObject({
				status: "failed",
				error: expect.stringMatching(/it may have gone/),
				message_id: null,
			});
			const event = {
				eventType: "Send",
				mail: {
					messageId: `0100-late-${uid()}`,
					timestamp: new Date().toISOString(),
					tags: { mailroom_id: [id], mailroom_org: [org.id] },
				},
			};
			await applySesEvent(event as never, `ev-${uid()}`);
			expect((await emailRow(id))?.status).toBe("sent");
		});

		it("never asks SES again either when the lost answer can't be recorded, or the object died", async () => {
			const aws = fakeOutside();
			const org = await seedOrg();
			const ids: string[] = [];
			// What the last run left: SES was asked, and nobody knows more ("taken:" is the old name).
			for (const note of ["unrecorded:", "taken:"]) {
				const [r] = await createEmails(org.id, [input(org.domain, "lost@cliente.test")], {
					queue: true,
				});
				const id = r?.id as string;
				ids.push(id);
				await db
					.update(schema.emails)
					.set({
						status: "sending",
						locked_until: new Date(Date.now() - 1000).toISOString(),
					})
					.where(eq(schema.emails.id, id));
				await runInDurableObject(dispatcher(), (_o: Dispatcher, state) =>
					state.storage.put(note + id, ""),
				);
			}
			await alarm();
			await cron();
			for (const id of ids)
				expect(await emailRow(id)).toMatchObject({
					status: "failed",
					error: expect.stringMatching(/check the events/),
				});
			expect(aws.sends).toHaveLength(0);
		});

		it("asks nobody again for one whose lost answer an older version noted", async () => {
			const { asked, id } = await viaResend(timeout);
			const row = await emailRow(id);
			// The version before wrote no settings, and gave Resend another key.
			await db
				.update(schema.emails)
				.set({ error: row?.error?.replace(/ \(settings of \S*\)/, "") })
				.where(eq(schema.emails.id, id));
			await due(id);
			await alarm();
			await cron();
			expect(await emailRow(id)).toMatchObject(mayHaveGone);
			expect(asked).toHaveLength(1);
		});

		it.each([
			["cut off", '{"Messages":[{'],
			["without a list", "{}"],
			["without an id", '{"Messages":[{}]}'],
		])("doesn't take Postmark's answer %s for never having had it", async (_, answer) => {
			let posts = 0;
			fakeOutside({
				extra: async (url) => {
					if (url.host !== "api.postmarkapp.com") return;
					if (url.pathname === "/messages/outbound") return new Response(answer);
					posts++;
					return timeout();
				},
			});
			const org = await seedOrg();
			await transports.saveBrandTransport(org.id, {
				provider: "postmark",
				api_key: "key_123456",
				enabled: true,
			});
			const [r] = await createEmails(org.id, [input(org.domain, "cut@cliente.test")], {
				queue: true,
			});
			await alarm();
			await due(r?.id as string);
			await alarm();
			expect(posts).toBe(1);
			expect((await emailRow(r?.id as string))?.status).toBe("queued");
		});

		it("takes a cut-off answer for no answer", async () => {
			const aws = fakeOutside();
			const org = await seedOrg();
			const outside = vi.mocked(fetch).getMockImplementation() as typeof fetch;
			vi.mocked(fetch).mockImplementation(async (...a) => {
				const before = aws.sends.length;
				const res = await outside(...a);
				return aws.sends.length > before ? new Response('{"MessageId":"01') : res;
			});
			const [r] = await createEmails(org.id, [input(org.domain, "cut@cliente.test")], {
				queue: true,
			});
			await alarm();
			await alarm();
			expect(aws.sends).toHaveLength(1);
			expect((await emailRow(r?.id as string))?.status).toBe("sending");
		});

		it("leaves an immediate send as sending, then failed, without a second letter", async () => {
			const aws = fakeOutside();
			await losing("email.us-east-1.amazonaws.com");
			const org = await seedOrg();
			const [r] = await createEmails(org.id, [input(org.domain, "n@cliente.test")]);
			expect(r).toMatchObject({ status: "sending" });
			const id = r?.id as string;
			await alarm();
			await settleQuery(Date.now());
			expect((await emailRow(id))?.status).toBe("sending");
			await cron();
			expect((await emailRow(id))?.status).toBe("failed");
			expect(aws.sends).toHaveLength(1);
		});

		it("asks Resend again under the same key, and Postmark whether it has it", async () => {
			const asked: { host: string; key: string | null }[] = [];
			fakeOutside({
				extra: (url, init) => {
					if (!["api.resend.com", "api.postmarkapp.com"].includes(url.host)) return;
					const key = new Headers(init?.headers).get("idempotency-key");
					asked.push({ host: url.host, key });
					// Postmark's search, by the email's id: it took the one whose answer was lost.
					if (url.pathname === "/messages/outbound")
						return Response.json({ Messages: [{ MessageID: "first" }] });
					return Response.json({ id: `m-${uid()}`, MessageID: `m-${uid()}` });
				},
			});
			const org = await seedOrg();
			const lose = async (provider: string, host: string) => {
				await transports.saveBrandTransport(org.id, {
					provider,
					api_key: "key_123456",
					enabled: true,
				});
				await losing(host);
				const [r] = await createEmails(org.id, [input(org.domain, "k@cliente.test")], {
					queue: true,
				});
				const id = r?.id as string;
				await alarm();
				await due(id);
				await alarm();
				return id;
			};
			const viaResend = await lose("resend", "api.resend.com");
			expect((await emailRow(viaResend))?.status).toBe("sent");
			expect(asked).toEqual([
				{ host: "api.resend.com", key: `mailroom/${viaResend}` },
				{ host: "api.resend.com", key: `mailroom/${viaResend}` },
			]);
			asked.length = 0;
			const viaPostmark = await lose("postmark", "api.postmarkapp.com");
			expect(await emailRow(viaPostmark)).toMatchObject({
				status: "sent",
				message_id: "postmark:first",
			});
			expect(asked).toHaveLength(2);
		});

		/** An email queued for a brand on Resend, which answers as `answer` says. */
		async function viaResend(answer: () => Response) {
			const asked: string[] = [];
			const aws = fakeOutside({
				extra: (url) => {
					if (url.host !== "api.resend.com" && url.host !== "api.postmarkapp.com") return;
					asked.push(url.host);
					return answer();
				},
			});
			const org = await seedOrg();
			const via = (provider: string) =>
				transports.saveBrandTransport(org.id, {
					provider,
					api_key: "key_123456",
					enabled: true,
				});
			await via("resend");
			const [r] = await createEmails(org.id, [input(org.domain, "z@cliente.test")], {
				queue: true,
			});
			const id = r?.id as string;
			await alarm();
			/** Its next try, and the cron after it. */
			const again = async () => {
				await due(id);
				await alarm();
				await cron();
				return emailRow(id);
			};
			return { aws, asked, via, id, again };
		}
		const timeout = () => {
			throw new DOMException("The operation timed out", "TimeoutError");
		};
		const mayHaveGone = { status: "failed", error: expect.stringMatching(/may have gone/) };

		it.each([
			["no answer", timeout],
			["a server error", () => new Response("bad gateway", { status: 502 })],
		])("after %s from Resend, no other provider sends it", async (_, answer) => {
			const { aws, asked, via, id, again } = await viaResend(answer);
			expect((await emailRow(id))?.status).toBe("queued");
			await via("postmark");
			expect(await again()).toMatchObject(mayHaveGone);
			expect(asked).toEqual(["api.resend.com"]);
			expect(aws.sends).toHaveLength(0);
		});

		it("remembers Resend wasn't heard from when something of ours fails before it's asked again", async () => {
			const { aws, asked, via, id, again } = await viaResend(timeout);
			const row = await emailRow(id);
			await db
				.update(schema.emails)
				.set({ status: "sending" })
				.where(eq(schema.emails.id, id));
			expect(await markRefused(row as never, new Error("D1_ERROR: overloaded"))).toBe(
				"retry",
			);
			await via("ses");
			expect(await again()).toMatchObject(mayHaveGone);
			expect(asked).toHaveLength(1);
			expect(aws.sends).toHaveLength(0);
		});

		it("outlasts a short outage of Resend, and gives up once Resend forgets the key", async () => {
			let up = false;
			const answer = () => (up ? Response.json({ id: `m-${uid()}` }) : timeout());
			const short = await viaResend(answer);
			expect((await short.again())?.status).toBe("queued");
			up = true;
			expect((await short.again())?.status).toBe("sent");
			expect(short.asked).toHaveLength(3);

			up = false;
			const long = await viaResend(answer);
			const error = (await emailRow(long.id))?.error as string;
			const yesterday = new Date(Date.now() - 86_400_000).toISOString();
			await db
				.update(schema.emails)
				.set({ error: error.replace(/asked \S+Z/, `asked ${yesterday}`) })
				.where(eq(schema.emails.id, long.id));
			up = true;
			expect(await long.again()).toMatchObject(mayHaveGone);
			expect(long.asked).toHaveLength(1);
		});
	});

	it("settles the others when one email's stored body can't be read", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		const sent = await createEmails(
			org.id,
			["bad", "good"].map((n) =>
				parseSend({ from: `a@${org.domain}`, to: `${n}@x.test`, subject: "s", text: "t" }),
			),
			{ queue: true },
		);
		const [bad, good] = sent.map((s) => s.id).sort() as [string, string];
		await db
			.update(schema.emailBodies)
			.set({ content: Buffer.from("not gzip") })
			.where(eq(schema.emailBodies.email_id, bad));
		await db
			.update(schema.emails)
			.set({ status: "delivered", send_at: null })
			.where(eq(schema.emails.id, bad));
		await db
			.update(schema.emails)
			.set({ status: "sending", locked_until: new Date(Date.now() - 1000).toISOString() })
			.where(eq(schema.emails.id, good));
		const left = await runInDurableObject(dispatcher(), async (o: Dispatcher, state) => {
			await state.storage.put({
				[`unrecorded:${bad}`]: `0100-${uid()}`,
				[`unrecorded:${good}`]: `0100-${uid()}`,
			});
			await o.alarm();
			return (await state.storage.list({ prefix: "unrecorded:" })).size;
		});
		expect(left).toBe(0);
		expect((await emailRow(good))?.status).toBe("sent");
		expect(aws.sends).toHaveLength(0);
	});

	it("doesn't send a scheduled email to who left since, and keeps the others on it", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		const scheduled = async (to: string[], cc?: string[]) => {
			const [r] = await createEmails(org.id, [
				parseSend({
					from: `a@${org.domain}`,
					to,
					cc,
					subject: "Offers",
					text: "t",
					unsubscribe_group: "offers",
					scheduled_at: new Date(Date.now() + 86_400_000).toISOString(),
				}),
			]);
			return r?.id as string;
		};
		const alone = await scheduled(["left@cliente.test"]);
		const several = await scheduled(
			["left@cliente.test", "in@cliente.test"],
			["bounced@cliente.test"],
		);
		const { unsubscribe } = await import("@/server/unsubscribes");
		await unsubscribe({
			organizationId: org.id,
			group: "offers",
			address: "left@cliente.test",
			emailId: alone,
		});
		await addSuppression(org.id, "bounced@cliente.test");
		await db
			.update(schema.emails)
			.set({ send_at: new Date(Date.now() - 1000).toISOString() })
			.where(eq(schema.emails.organization_id, org.id));
		await runInDurableObject(dispatcher(), (o: Dispatcher) => o.alarm());
		expect(await emailRow(alone)).toMatchObject({
			status: "suppressed",
			error: "left@cliente.test: unsubscribed (offers)",
		});
		expect(await emailRow(several)).toMatchObject({
			status: "sent",
			dropped: {
				"left@cliente.test": "unsubscribed (offers)",
				"bounced@cliente.test": "suppressed (manual)",
			},
		});
		expect(aws.sends.map((s) => s.body.Destination)).toEqual([
			{ ToAddresses: ["in@cliente.test"] },
		]);
	});

	it("validates like Resend", () => {
		expect(() => parseSend({ from: "a@b.test", to: "x", subject: "s", text: "t" })).toThrow(
			/to/,
		);
		expect(() => parseSend({ from: "a@b.test", to: "x@y.test", subject: "s" })).toThrow(
			/html or text/,
		);
		expect(() =>
			parseSend({
				from: "a@b.test",
				to: Array.from({ length: 51 }, (_, i) => `x${i}@y.test`),
				subject: "s",
				text: "t",
			}),
		).toThrow(/1 to 50/);
		const p = parseSend({
			from: "a@b.test",
			to: "x@y.test",
			subject: "s",
			text: "t",
			replyTo: "r@y.test",
			attachments: [{ filename: "a.txt", content: { type: "Buffer", data: [104, 105] } }],
		});
		expect(p.attachments?.[0]?.content).toBe("aGk=");
	});
});
