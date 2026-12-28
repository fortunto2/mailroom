import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auth } from "@/server/auth";
import { db, schema } from "@/server/db";
import { applySesEvent } from "@/server/events";
import { forgetOrg } from "@/server/org";
import { isPrintedEmail } from "@/server/sentry";
import { emailEach, sendSystemEmail, systemEmailGoesTo } from "@/server/system-email";
import { saveBrandTransport } from "@/server/transports";
import { fakeOutside, seedOrg, uid } from "./helpers";

const vars = env as unknown as {
	SYSTEM_FROM?: string;
	SYSTEM_FROM_SES?: string;
	SYSTEM_EMAIL?: { send: (m: unknown) => Promise<{ messageId: string }> };
};

afterEach(() => {
	vars.SYSTEM_FROM = "";
	vars.SYSTEM_FROM_SES = "";
	delete vars.SYSTEM_EMAIL;
});

const message = {
	to: "ana@cliente.test",
	subject: "Su código",
	text: "123456",
	html: "<p>123456</p>",
};

describe("system emails", () => {
	it("go through the organization that owns SYSTEM_FROM's domain", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		vars.SYSTEM_FROM = `Mailroom <no-reply@${org.domain}>`;
		await sendSystemEmail(message);
		expect(aws.sends).toHaveLength(1);
		expect(aws.sends[0]?.body.TenantName).toBe(`mailroom-${org.slug}`);
	});

	it("go straight to SES when SES has paused that organization's tenant", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		await db
			.update(schema.orgSending)
			.set({ tenant_status: "DISABLED" })
			.where(eq(schema.orgSending.organization_id, org.id));
		forgetOrg(org.id);
		vars.SYSTEM_FROM = `Mailroom <no-reply@${org.domain}>`;
		await sendSystemEmail(message);
		expect(aws.sends).toHaveLength(1);
		expect(aws.sends[0]?.body.TenantName).toBeUndefined();
		expect(aws.sends[0]?.body.ConfigurationSetName).toBeUndefined();
		const logged = await db
			.select()
			.from(schema.emails)
			.where(eq(schema.emails.organization_id, org.id));
		expect(logged).toHaveLength(0);
	});

	it("to several people, tried again, go only to who they didn't reach", async () => {
		const aws = fakeOutside();
		vars.SYSTEM_FROM = "Mailroom <no-reply@mailroom-platform.test>";
		const to = ["a@cliente.test", "b@cliente.test", "c@cliente.test"];
		const reached = () =>
			aws.sends.map((s) => (s.body.Destination as { ToAddresses: string[] }).ToAddresses[0]);
		aws.failNext(500, "InternalFailure");
		await expect(emailEach(to, "notice-1", message)).rejects.toThrow();
		expect(reached()).toEqual(["b@cliente.test", "c@cliente.test"]);
		await emailEach(to, "notice-1", message);
		await emailEach(to, "notice-1", message);
		expect(reached()).toEqual(["b@cliente.test", "c@cliente.test", "a@cliente.test"]);
		// Refused for good: the others get it, and it isn't tried again.
		aws.failNext(400, "BadRequestException");
		await emailEach(to, "notice-2", message);
		await emailEach(to, "notice-2", message);
		expect(reached().slice(3)).toEqual(["b@cliente.test", "c@cliente.test"]);
	});

	it("go through Cloudflare's Email Sending when it's set up, without touching SES", async () => {
		const aws = fakeOutside();
		const send = vi.fn(async () => ({ messageId: "cf-1" }));
		vars.SYSTEM_EMAIL = { send };
		vars.SYSTEM_FROM = "Mailroom <no-reply@acme.test>";
		vars.SYSTEM_FROM_SES = "Mailroom <no-reply@globex.test>";
		await sendSystemEmail(message);
		expect(send).toHaveBeenCalledWith({
			from: { email: "no-reply@acme.test", name: "Mailroom" },
			to: message.to,
			subject: message.subject,
			html: message.html,
			text: message.text,
		});
		expect(aws.sends).toHaveLength(0);
	});

	it("fall back to SES from SYSTEM_FROM_SES when Cloudflare refuses", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		vi.spyOn(console, "error").mockImplementation(() => {});
		vars.SYSTEM_EMAIL = {
			send: async () => {
				throw Object.assign(new Error("sender not verified"), {
					code: "E_SENDER_NOT_VERIFIED",
				});
			},
		};
		vars.SYSTEM_FROM = "Mailroom <no-reply@acme.test>";
		vars.SYSTEM_FROM_SES = `Mailroom <no-reply@${org.domain}>`;
		await sendSystemEmail(message);
		expect(aws.sends).toHaveLength(1);
		expect(aws.sends[0]?.body.TenantName).toBe(`mailroom-${org.slug}`);
	});
});

describe("sign-in emails", () => {
	const ask = () =>
		auth().api.sendVerificationOTP({
			body: { email: "admin@mailroom.test", type: "sign-in" },
		});

	it("keep the code out of the subject, and out of the emails of who owns the domain", async () => {
		const aws = fakeOutside();
		const org = await seedOrg();
		vars.SYSTEM_FROM = `Mailroom <no-reply@${org.domain}>`;
		await ask();
		await vi.waitFor(() => expect(aws.sends).toHaveLength(1));
		const { body } = aws.sends[0] as { body: Record<string, unknown> };
		const raw = atob((body.Content as { Raw: { Data: string } }).Raw.Data);
		expect(raw).toContain("Subject: Your Mailroom sign-in code");
		// SES reports it with the domain's own configuration set: that doesn't record it either.
		expect(body.ConfigurationSetName).toBeUndefined();
		const sending = await db
			.select({ set: schema.orgSending.configuration_set })
			.from(schema.orgSending)
			.where(eq(schema.orgSending.organization_id, org.id))
			.get();
		const tags = body.EmailTags as { Name: string; Value: string }[];
		const event = {
			eventType: "Send",
			mail: {
				messageId: `0100-secret-${uid()}`,
				timestamp: new Date().toISOString(),
				destination: ["admin@mailroom.test"],
				commonHeaders: { subject: "Your Mailroom sign-in code" },
				tags: {
					"ses:configuration-set": [sending?.set],
					...Object.fromEntries((tags ?? []).map((t) => [t.Name, [t.Value]])),
				},
			},
		};
		await applySesEvent(event as never, `ev-${uid()}`);
		const recorded = () =>
			db.select().from(schema.emails).where(eq(schema.emails.organization_id, org.id));
		expect(await recorded()).toHaveLength(0);
		// The tag made up by someone sending over SMTP, or copied to another recipient, hides nothing.
		const { tags: real, ...mail } = event.mail;
		for (const forged of [
			{ ...mail, tags: { ...real, mailroom_secret: ["1"] } },
			{ ...mail, tags: real, destination: ["ana@cliente.test"] },
		])
			await applySesEvent(
				{ ...event, mail: { ...forged, messageId: `0100-${uid()}` } } as never,
				`ev-${uid()}`,
			);
		expect(await recorded()).toHaveLength(2);
	});

	it("go through the provider of who owns the domain, unrecorded too", async () => {
		const letters: { to: string[]; text: string }[] = [];
		const aws = fakeOutside({
			extra: (url, init) => {
				if (url.host !== "api.resend.com") return;
				letters.push(JSON.parse(String(init?.body)));
				return Response.json({ id: `m-${uid()}` });
			},
		});
		const org = await seedOrg();
		await saveBrandTransport(org.id, {
			provider: "resend",
			api_key: "key_123456",
			enabled: true,
		});
		vars.SYSTEM_FROM = `Mailroom <no-reply@${org.domain}>`;
		await ask();
		await vi.waitFor(() => expect(letters).toHaveLength(1));
		expect(letters[0]?.to).toEqual(["admin@mailroom.test"]);
		expect(aws.sends).toHaveLength(0);
		const kept = await db
			.select()
			.from(schema.emails)
			.where(eq(schema.emails.organization_id, org.id));
		expect(kept).toHaveLength(0);
	});

	it("are printed by a deployment with no sender only for its admins, who have no other way in", async () => {
		fakeOutside();
		const lines: string[] = [];
		const spies = (["log", "error", "warn"] as const).map((k) =>
			vi.spyOn(console, k).mockImplementation((...a) => void lines.push(a.join(" "))),
		);
		const printed = async (m: Parameters<typeof sendSystemEmail>[0]) => {
			lines.length = 0;
			await sendSystemEmail(m);
			return lines.join();
		};
		const admin = "admin@mailroom.test";
		try {
			expect(await printed(message)).toContain("123456");
			vi.stubEnv("PROD", true);
			expect(await printed({ ...message, to: admin, secret: true })).toContain("123456");
			for (const m of [
				{ ...message, secret: true },
				{ ...message, to: admin },
			]) {
				const said = await printed(m);
				expect(said).toMatch(/not sent/);
				expect(said).not.toMatch(/123456|código|@/);
			}
		} finally {
			vi.unstubAllEnvs();
			for (const x of spies) x.mockRestore();
		}
	});
});

describe("where codes go, as the sign-in page says", () => {
	it("is the logs until there's a sender, whoever asks", () => {
		expect(systemEmailGoesTo()).toBe("logs");
		vars.SYSTEM_FROM_SES = "Mailroom <no-reply@acme.test>";
		expect(systemEmailGoesTo()).toBe("inbox");
		vars.SYSTEM_FROM_SES = "";
		vars.SYSTEM_EMAIL = { send: async () => ({ messageId: "cf-1" }) };
		// The binding is always there; without an address to send from it can't.
		expect(systemEmailGoesTo()).toBe("logs");
		vars.SYSTEM_FROM = "no-reply@acme.test";
		expect(systemEmailGoesTo()).toBe("inbox");
	});

	it("prints a code only to the logs: Sentry never keeps that line", async () => {
		const printed = vi.spyOn(console, "log").mockImplementation(() => {});
		await sendSystemEmail(message);
		const line = String(printed.mock.calls[0]?.[0]);
		expect(line).toContain("123456");
		expect(isPrintedEmail(line)).toBe(true);
		expect(isPrintedEmail("system-email: something else")).toBe(false);
	});
});
