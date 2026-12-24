import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_THEME, type EmailDoc, parseDoc, renderEmail } from "@/lib/email-doc";
import { contactKeyMixups, fillOnly, toContactKeys } from "@/lib/template-fill";
import { handleApi } from "@/server/api";
import { createKey } from "@/server/api-keys";
import { createSegment, upsertContact } from "@/server/contacts";
import { db, schema } from "@/server/db";
import { storedContent } from "@/server/send";
import { addSuppression } from "@/server/suppressions";
import { fill, htmlToText } from "@/server/templates";
import { sendBroadcastTest, sendTemplateTest } from "@/server/test-sends";
import { fakeOutside, seedOrg } from "./helpers";

vi.mock("cloudflare:workers", async (original) => ({
	...(await original<typeof import("cloudflare:workers")>()),
	waitUntil: () => {},
}));

const call = (key: string, method: string, path: string, body?: unknown) =>
	handleApi(
		new Request(`https://mailroom.test/api${path}`, {
			method,
			headers: {
				authorization: `Bearer ${key}`,
				...(body !== undefined ? { "content-type": "application/json" } : {}),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
	);

async function orgWithKey() {
	const org = await seedOrg();
	const { token } = await createKey({ organizationId: org.id, name: "test", permission: "full" });
	return { ...org, token };
}

const rawOf = (send: { body: Record<string, unknown> }) =>
	new TextDecoder().decode(
		Uint8Array.from(atob((send.body.Content as { Raw: { Data: string } }).Raw.Data), (c) =>
			c.charCodeAt(0),
		),
	);

describe("templates", () => {
	it("fills placeholders, keeps unknown ones, and takes inline fallbacks", () => {
		expect(
			fill("Hi {{{NAME}}}, {{{ FIRST_NAME|there }}}! {{{RESEND_UNSUBSCRIBE_URL}}}", {
				NAME: "Ana",
			}),
		).toBe("Hi Ana, there! {{{RESEND_UNSUBSCRIBE_URL}}}");
		expect(fill("{{{contact.first_name}}}", { "contact.first_name": "Luis" })).toBe("Luis");
		expect(htmlToText('<p>Hola <b>Ana</b></p><p><a href="https://x.test/a">Ver</a></p>')).toBe(
			"Hola Ana\n\nVer (https://x.test/a)",
		);
	});

	it("fills only the given keys, keeping the rest whole with their fallbacks", () => {
		expect(
			fillOnly(
				"{{{GREETING|Hi}}} {{{contact.title|Dear Professor}}}, {{{FIRST_NAME|there}}}",
				{
					GREETING: "",
				},
			),
		).toBe("Hi {{{contact.title|Dear Professor}}}, {{{FIRST_NAME|there}}}");
	});

	it("finds contact properties written without contact. and rewrites them", () => {
		const html = "<p>{{{ email_greeting | Dear Professor }}} {{{city}}} {{{TERM}}}</p>";
		expect(contactKeyMixups([html, null], ["email_greeting", "city", "plan"])).toEqual([
			"email_greeting",
			"city",
		]);
		expect(toContactKeys(html, ["email_greeting", "city"])).toBe(
			"<p>{{{contact.email_greeting|Dear Professor}}} {{{contact.city}}} {{{TERM}}}</p>",
		);
	});

	it("keeps contact placeholders and their fallbacks when a broadcast takes a template (#8)", async () => {
		fakeOutside();
		const org = await orgWithKey();
		const made = await call(org.token, "POST", "/templates", {
			name: "Letter",
			from: `Uni <news@${org.domain}>`,
			subject: "{{{TERM}}} for {{{FIRST_NAME|you}}}",
			html: "<p>{{{contact.email_greeting|Dear Professor}}} {{{FIRST_NAME|there}}}, {{{TERM}}}</p>",
			variables: [{ key: "TERM", type: "string", fallback_value: "Fall" }],
		});
		const { id } = (await made.json()) as { id: string };
		expect((await call(org.token, "POST", `/templates/${id}/publish`)).status).toBe(200);
		const b = await call(org.token, "POST", "/broadcasts", { template: { id } });
		expect(b.status).toBe(201);
		const { id: bid } = (await b.json()) as { id: string };
		const draft = (await (await call(org.token, "GET", `/broadcasts/${bid}`)).json()) as {
			html: string;
			subject: string;
		};
		expect(draft.html).toBe(
			"<p>{{{contact.email_greeting|Dear Professor}}} {{{FIRST_NAME|there}}}, Fall</p>",
		);
		expect(draft.subject).toBe("Fall for {{{FIRST_NAME|you}}}");
	});

	it("fills a test send with the contact's own values when it goes to one (#9)", async () => {
		const aws = fakeOutside();
		const org = await orgWithKey();
		await call(org.token, "POST", "/contact-properties", {
			key: "email_greeting",
			type: "string",
		});
		await call(org.token, "POST", "/contacts", {
			email: "prof@uni.test",
			first_name: "Marie",
			properties: { email_greeting: "Dear Dr." },
		});
		const html = "<p>{{{contact.email_greeting|Dear Professor}}} {{{FIRST_NAME|there}}}</p>";
		const made = await call(org.token, "POST", "/templates", {
			name: "Letter",
			from: `Uni <news@${org.domain}>`,
			subject: "Hi {{{FIRST_NAME|there}}}",
			html,
		});
		const { id } = (await made.json()) as { id: string };
		await call(org.token, "POST", `/templates/${id}/publish`);

		const { id: toContact } = await sendTemplateTest(
			org.id,
			{ template: id, to: ["prof@uni.test"] },
			"dashboard",
		);
		const { id: toStranger } = await sendTemplateTest(
			org.id,
			{ template: id, to: ["x@else.test"] },
			"dashboard",
		);
		expect((await storedContent(toContact as string))?.content.html).toBe(
			"<p>Dear Dr. Marie</p>",
		);
		expect((await storedContent(toStranger as string))?.content.html).toBe(
			"<p>Dear Professor there</p>",
		);

		const b = await call(org.token, "POST", "/broadcasts", {
			from: `Uni <news@${org.domain}>`,
			subject: "Hi {{{FIRST_NAME|there}}}",
			html,
		});
		const { id: bid } = (await b.json()) as { id: string };
		const x = await db
			.select()
			.from(schema.broadcasts)
			.where(eq(schema.broadcasts.id, bid))
			.get();
		const to = ["prof@uni.test"];
		const { id: test } = await sendBroadcastTest(org.id, x as never, to, "dashboard");
		expect((await storedContent(test as string))?.content.html).toBe("<p>Dear Dr. Marie</p>");
		expect(rawOf(aws.sends.at(-1) as never)).toContain("Subject: [Test] Hi Marie");
	});

	it("sends each test address its own email, with nobody else's values or address", async () => {
		fakeOutside();
		const org = await orgWithKey();
		await call(org.token, "POST", "/contacts", {
			email: "marie@uni.test",
			first_name: "Marie",
		});
		const from = `Uni <news@${org.domain}>`;
		const letter = { from, subject: "Hi {{{FIRST_NAME|there}}}", html: "<p>{{{EMAIL}}}</p>" };
		const sentTo = async () =>
			(
				await db
					.select({
						to: schema.emails.to,
						subject: schema.emails.subject,
						status: schema.emails.status,
					})
					.from(schema.emails)
					.where(eq(schema.emails.organization_id, org.id))
			).sort((a, b) => String(a.to).localeCompare(String(b.to)));
		const to = ["marie@uni.test", "x@else.test"];

		const b = await call(org.token, "POST", "/broadcasts", letter);
		const x = await db
			.select()
			.from(schema.broadcasts)
			.where(eq(schema.broadcasts.id, ((await b.json()) as { id: string }).id))
			.get();
		const { id: first } = await sendBroadcastTest(org.id, x as never, to, "dashboard");
		expect(await sentTo()).toEqual([
			{ to: ["marie@uni.test"], subject: "[Test] Hi Marie", status: "sent" },
			{ to: ["x@else.test"], subject: "[Test] Hi there", status: "sent" },
		]);
		expect((await storedContent(first as string))?.content.html).toBe("<p>marie@uni.test</p>");
		await db.delete(schema.emails).where(eq(schema.emails.organization_id, org.id));

		const made = await call(org.token, "POST", "/templates", {
			name: "Letter",
			...letter,
			html: "<p>Hi {{{FIRST_NAME|there}}}</p>",
			publish: true,
		});
		const { id } = (await made.json()) as { id: string };
		await sendTemplateTest(org.id, { template: id, to }, "dashboard");
		expect(await sentTo()).toEqual([
			{ to: ["marie@uni.test"], subject: "Hi Marie", status: "sent" },
			{ to: ["x@else.test"], subject: "Hi there", status: "sent" },
		]);

		// The cap on one test's addresses still holds, and nobody is still an error.
		const many = Array.from({ length: 51 }, (_, i) => `p${i}@else.test`);
		for (const list of [many, []]) {
			await expect(sendBroadcastTest(org.id, x as never, list, "mcp")).rejects.toThrow(
				"1 to 50",
			);
			await expect(
				sendTemplateTest(org.id, { template: id, to: list }, "mcp"),
			).rejects.toThrow("1 to 50");
		}
	});

	it("tells the person testing which addresses were refused, and still sends the others", async () => {
		const aws = fakeOutside();
		const org = await orgWithKey();
		const letter = { from: `Uni <news@${org.domain}>`, subject: "Hi", html: "<p>Hi</p>" };
		const b = await call(org.token, "POST", "/broadcasts", letter);
		const x = await db
			.select()
			.from(schema.broadcasts)
			.where(eq(schema.broadcasts.id, ((await b.json()) as { id: string }).id))
			.get();
		const made = await call(org.token, "POST", "/templates", {
			name: "Letter",
			...letter,
			publish: true,
		});
		const { id } = (await made.json()) as { id: string };
		const tests = [
			(to: string[]) => sendBroadcastTest(org.id, x as never, to, "dashboard"),
			(to: string[]) => sendTemplateTest(org.id, { template: id, to }, "mcp"),
		];
		for (const send of tests) {
			aws.sends.length = 0;
			aws.failNext(400, "MessageRejected");
			await expect(send(["a@else.test", "b@else.test"])).rejects.toMatchObject({
				code: "message_rejected",
				message:
					"The test was refused for 1 of 2 addresses: a@else.test (fake MessageRejected)",
			});
			expect(aws.sends.map((s) => s.body.Destination)).toMatchObject([
				{ ToAddresses: ["b@else.test"] },
			]);

			// One address: SES's own words.
			aws.failNext(400, "MessageRejected");
			await expect(send(["a@else.test"])).rejects.toMatchObject({
				code: "message_rejected",
				message: "fake MessageRejected",
			});
		}
	});

	describe("a broadcast's test", () => {
		async function setUpTest(design?: EmailDoc) {
			const aws = fakeOutside();
			const org = await orgWithKey();
			const b = await call(org.token, "POST", "/broadcasts", {
				from: `Uni <news@${org.domain}>`,
				subject: "Hi",
				html: "<p>Hi</p>",
			});
			const { id } = (await b.json()) as { id: string };
			if (design)
				await db
					.update(schema.broadcasts)
					.set({ design, html: renderEmail(design, { title: "Hi" }) })
					.where(eq(schema.broadcasts.id, id));
			const x = await db
				.select()
				.from(schema.broadcasts)
				.where(eq(schema.broadcasts.id, id))
				.get();
			const send = (...to: string[]) =>
				sendBroadcastTest(org.id, x as never, to, "dashboard");
			return { aws, org, send };
		}

		it("goes once to a mailbox written two ways", async () => {
			const { aws, send } = await setUpTest();
			await send("alice@example.com", "Alice <Alice@example.com>");
			expect(aws.sends).toHaveLength(1);
		});

		it("says when an address is suppressed, on its own or among others", async () => {
			const { aws, org, send } = await setUpTest();
			await addSuppression(org.id, "gone@else.test");
			await expect(send("gone@else.test")).rejects.toMatchObject({
				code: "not_sent",
				message: "gone@else.test: suppressed (manual)",
			});
			await expect(send("gone@else.test", "b@else.test")).rejects.toMatchObject({
				message: expect.stringMatching(/1 of 2 addresses: gone@else.test \(.*suppressed/),
			});
			expect(aws.sends).toHaveLength(1);
		});

		it("goes on past a failure on the way, and names only the address that needs another try", async () => {
			const { aws, send } = await setUpTest();
			await db.run(
				sql`CREATE TRIGGER refuse_b BEFORE INSERT ON emails WHEN NEW.recipient = 'b@else.test' BEGIN SELECT RAISE(ABORT, 'database down'); END`,
			);
			try {
				await expect(send("a@else.test", "b@else.test", "c@else.test")).rejects.toThrow(
					/1 of 3 addresses: b@else\.test/,
				);
			} finally {
				await db.run(sql`DROP TRIGGER refuse_b`);
			}
			expect(aws.sends.map((s) => s.body.Destination)).toEqual([
				{ ToAddresses: ["a@else.test"] },
				{ ToAddresses: ["c@else.test"] },
			]);
		});

		it("doesn't call a test sent while one of its emails hasn't gone", async () => {
			const { aws, send } = await setUpTest();
			expect(await send("a@else.test")).toMatchObject({
				status: "sent",
				message: "Test sent",
			});
			aws.failNext(500, "InternalFailure");
			const open = await send("b@else.test", "c@else.test");
			expect(open.status).toBe("queued");
			expect(open.message).toMatch(/Not confirmed yet/);
			// The page it opens is that email's.
			const row = await db
				.select({ to: schema.emails.to })
				.from(schema.emails)
				.where(eq(schema.emails.id, open.id as string))
				.get();
			expect(row?.to).toEqual(["b@else.test"]);
		});

		it("shows each address only the blocks its contact would get", async () => {
			const block = (id: string, html: string, segment?: string) => ({
				id,
				type: "text",
				html,
				align: "left",
				...(segment ? { show_if: { field: "segment", op: "eq", value: segment } } : {}),
			});
			const design = parseDoc({
				version: 1,
				theme: DEFAULT_THEME,
				blocks: [block("a", "<p>Hello all</p>"), block("b", "<p>PRO CODE</p>", "Paying")],
			}) as EmailDoc;
			const { org, send } = await setUpTest(design);
			const { id: segment } = await createSegment(org.id, { name: "Paying" });
			await upsertContact(org.id, { email: "pro@uni.test", segments: [segment] });
			await upsertContact(org.id, { email: "free@uni.test" });
			const html = async (to: string) =>
				(await storedContent((await send(to)).id as string))?.content.html;
			expect(await html("Pro <PRO@uni.test>")).toContain("PRO CODE");
			for (const to of ["free@uni.test", "stranger@uni.test"]) {
				expect(await html(to)).toContain("Hello all");
				expect(await html(to)).not.toContain("PRO CODE");
			}
		});
	});

	it("creates, publishes and sends a template with variables, by id or alias", async () => {
		const aws = fakeOutside();
		const org = await orgWithKey();
		const created = await call(org.token, "POST", "/templates", {
			name: "Welcome",
			alias: "welcome",
			from: `Hotel <hola@${org.domain}>`,
			subject: "Welcome, {{{NAME}}}",
			html: "<p>Hi {{{NAME}}}, you have {{{NIGHTS}}} nights.</p>",
			variables: [
				{ key: "NAME", type: "string" },
				{ key: "NIGHTS", type: "number", fallback_value: 1 },
			],
		});
		expect(created.status).toBe(201);
		const { id } = (await created.json()) as { id: string };

		// A draft can't be sent yet.
		const early = await call(org.token, "POST", "/emails", {
			to: "ana@guest.test",
			template: { id: "welcome", variables: { NAME: "Ana" } },
		});
		expect(early.status).toBe(422);
		expect(((await early.json()) as { message: string }).message).toContain("isn't published");

		expect((await call(org.token, "POST", `/templates/${id}/publish`)).status).toBe(200);

		const missing = await call(org.token, "POST", "/emails", {
			to: "ana@guest.test",
			template: { id: "welcome" },
		});
		expect(((await missing.json()) as { message: string }).message).toContain(
			"template.variables.NAME is required",
		);

		const sent = await call(org.token, "POST", "/emails", {
			to: "ana@guest.test",
			template: { id: "welcome", variables: { NAME: "Ana" } },
		});
		expect(sent.status).toBe(200);
		const { id: emailId } = (await sent.json()) as { id: string };
		const raw = rawOf(aws.sends[0] as never);
		expect(raw).toContain("Subject: Welcome, Ana");
		expect(raw).toContain(`From: "Hotel" <hola@${org.domain}>`);
		const stored = await storedContent(emailId);
		expect(stored?.content.html).toBe("<p>Hi Ana, you have 1 nights.</p>");
		expect(stored?.content.text).toBe("Hi Ana, you have 1 nights.");
		const row = await db
			.select({ template_id: schema.emails.template_id })
			.from(schema.emails)
			.where(eq(schema.emails.id, emailId))
			.get();
		expect(row?.template_id).toBe(id);

		// html with a template is refused; the send's own subject wins.
		const both = await call(org.token, "POST", "/emails", {
			to: "ana@guest.test",
			html: "<p>x</p>",
			template: { id },
		});
		expect(both.status).toBe(422);
		const own = await call(org.token, "POST", "/emails/batch", [
			{
				to: "luis@guest.test",
				subject: "Custom",
				template: { id, variables: { NAME: "Luis", NIGHTS: "3" } },
			},
		]);
		expect(own.status).toBe(200);
	});

	it("keeps edits in the draft until they're published", async () => {
		fakeOutside();
		const org = await orgWithKey();
		const res = await call(org.token, "POST", "/templates", {
			name: "Receipt",
			subject: "Receipt",
			html: "<p>v1</p>",
			publish: true,
		});
		const { id } = (await res.json()) as { id: string };
		await call(org.token, "PATCH", `/templates/${id}`, { html: "<p>v2</p>" });
		const t = (await (await call(org.token, "GET", `/templates/${id}`)).json()) as Record<
			string,
			unknown
		>;
		expect(t).toMatchObject({
			status: "published",
			has_unpublished_changes: true,
			html: "<p>v2</p>",
		});
		const sent = await call(org.token, "POST", "/emails", {
			from: `a@${org.domain}`,
			to: "x@guest.test",
			template: { id },
		});
		const { id: emailId } = (await sent.json()) as { id: string };
		expect((await storedContent(emailId))?.content.html).toBe("<p>v1</p>");

		const dup = await call(org.token, "POST", `/templates/${id}/duplicate`);
		expect(dup.status).toBe(201);
		const list = (await (await call(org.token, "GET", "/templates")).json()) as {
			data: { name: string; status: string }[];
		};
		expect(
			list.data
				.map((d) => [d.name, d.status])
				.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
		).toEqual([
			["Receipt", "published"],
			["Receipt (copy)", "draft"],
		]);
		expect((await call(org.token, "DELETE", `/templates/${id}`)).status).toBe(200);
		expect((await call(org.token, "GET", `/templates/${id}`)).status).toBe(404);
	});

	it("refuses reserved, repeated and taken names", async () => {
		const org = await orgWithKey();
		const reserved = await call(org.token, "POST", "/templates", {
			name: "x",
			html: "x",
			variables: [{ key: "EMAIL", type: "string" }],
		});
		expect(reserved.status).toBe(422);
		const twice = await call(org.token, "POST", "/templates", {
			name: "x",
			html: "x",
			variables: [
				{ key: "A", type: "string" },
				{ key: "A", type: "number" },
			],
		});
		expect(twice.status).toBe(422);
		await call(org.token, "POST", "/templates", { name: "a", alias: "same", html: "x" });
		const taken = await call(org.token, "POST", "/templates", {
			name: "b",
			alias: "same",
			html: "x",
		});
		expect(taken.status).toBe(409);
	});
});
