import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
	aiSettingsView,
	clearAiSettings,
	draftReplyWithAi,
	getAiSettings,
	polishReplyWithAi,
	saveAiSettings,
	summarizeConversationWithAi,
} from "@/server/ai";
import { createAutomation, simulateAutomation } from "@/server/automations";
import { openRoomSocket } from "@/server/chat-room";
import { createProperty, upsertContact } from "@/server/contacts";
import {
	bulkUpdateConversations,
	getConversation,
	mergeConversations,
	startConversation,
} from "@/server/conversations";
import { db, schema } from "@/server/db";
import { sender } from "@/server/inbox-api";
import { notifyInboxChange } from "@/server/inbox-live";
import { memberActor } from "@/server/inboxes";
import { saveAlertChannel } from "@/server/team-alerts";
import { fakeOutside, seedOrg, uid } from "./helpers";

function actorFor(orgId: string, userId = `user_${uid()}`) {
	return memberActor({
		organizationId: orgId,
		brands: [orgId],
		userId,
		name: "Ana",
		canReply: true,
		masked: false,
	});
}

describe("Inbox upgrades, AI Copilot, and Automation dry-run", () => {
	it("starts a new outbound conversation, bulk-updates, and merges duplicates", async () => {
		fakeOutside();
		const org = await seedOrg();
		const actor = actorFor(org.id);

		const c1 = await startConversation(
			actor,
			{
				from: `support@${org.domain}`,
				to: "guest@cliente.test",
				subject: "Welcome aboard",
				text: "Let us know if you need anything!",
			},
			sender({ source: "dashboard" }),
		);
		const c2 = await startConversation(
			actor,
			{
				from: `support@${org.domain}`,
				to: "guest@cliente.test",
				subject: "Second thread",
				text: "Following up here too.",
			},
			sender({ source: "dashboard" }),
		);

		expect(c1.status).toBe("open");
		expect(c1.messages).toBe(1);

		const bulk = await bulkUpdateConversations(actor, [c1.id, c2.id], {
			add_tags: ["vip"],
			priority: "high",
		});
		expect(bulk.updated).toBe(2);
		expect(bulk.failed).toHaveLength(0);

		const merged = await mergeConversations(actor, c1.id, [c2.id]);
		expect(merged.id).toBe(c1.id);
		expect(merged.messages).toBe(2);
		expect(merged.tags).toContain("vip");

		const full = await getConversation(actor, c1.id);
		expect(full.timeline.filter((t) => t.type === "reply")).toHaveLength(2);
	});

	it("dots the digits of a new email's subject for a teammate who can't see codes", async () => {
		const org = await seedOrg();
		const join = async (masked: boolean) => {
			const userId = `user_${uid()}`;
			await db
				.insert(schema.user)
				.values({ id: userId, name: "Ana", email: `${userId}@x.test` });
			await db.insert(schema.member).values({
				id: `mem_${uid()}`,
				organizationId: org.id,
				userId,
				role: "admin",
				revokedPermissions: masked ? '["emails:unmasked"]' : null,
				createdAt: new Date(),
			});
			const res = await openRoomSocket(
				`org:${org.id}`,
				new Request("https://mailroom.test/inbox-live", {
					headers: {
						upgrade: "websocket",
						"x-chat-role": "team",
						"x-chat-user": userId,
						"x-chat-masked": masked ? "1" : "0",
						"x-chat-member": `${org.id}:${userId}`,
					},
				}),
			);
			const ws = res.webSocket as WebSocket;
			ws.accept();
			const got: { type: string; subject?: string }[] = [];
			ws.addEventListener("message", (e) => {
				got.push(JSON.parse(e.data as string));
			});
			return { ws, subject: () => got.find((e) => e.type === "inbox.changed")?.subject };
		};
		const masked = await join(true);
		const full = await join(false);
		await notifyInboxChange(org.id, {
			kind: "inbound",
			conversation_id: "conv_1",
			subject: "482913 is your code",
			unread: true,
		});
		await vi.waitFor(() => expect(full.subject()).toBe("482913 is your code"));
		await vi.waitFor(() => expect(masked.subject()).toBe("•••••• is your code"));
		masked.ws.close();
		full.ws.close();
	});

	it("has a tab that never said whose it is connect again, and shows it nothing", async () => {
		const org = await seedOrg();
		const res = await openRoomSocket(
			`org:${org.id}`,
			new Request("https://mailroom.test/inbox-live", {
				headers: { upgrade: "websocket", "x-chat-role": "team", "x-chat-masked": "0" },
			}),
		);
		const ws = res.webSocket as WebSocket;
		ws.accept();
		const seen: string[] = [];
		let closed = 0;
		ws.addEventListener("message", (e) => seen.push(JSON.parse(e.data as string).type));
		ws.addEventListener("close", (e) => {
			closed = e.code;
		});
		await notifyInboxChange(org.id, { kind: "inbound", subject: "482913 is your code" });
		// Any code but 4000 and 1008 makes the dashboard connect again (use-inbox-live.ts).
		await vi.waitFor(() => expect(closed).toBe(1012));
		expect(seen).not.toContain("inbox.changed");
	});

	it("dots the codes in what a team's alert channel gets, and keeps the rest", async () => {
		const org = await seedOrg();
		const bodies: string[] = [];
		fakeOutside({
			extra: (url, init) => {
				if (url.host !== "hooks.slack.com") return;
				bodies.push(String(init?.body));
				return new Response("ok");
			},
		});
		await saveAlertChannel(org.id, {
			name: "#support",
			webhook_url: "https://hooks.slack.com/services/T000/B000/X",
			events: ["inbox.inbound", "chat.started"],
		});
		const subject = "482913 is your code for Acme";
		for (const kind of ["inbound", "chat"] as const)
			await notifyInboxChange(org.id, { kind, subject, contact: "a@x.test", unread: true });
		expect(bodies).toHaveLength(2);
		for (const b of bodies) {
			expect(b).toContain("•••••• is your code for Acme");
			expect(b).not.toContain("482913");
		}
	});

	it("stops showing codes to a tab whose member lost that permission, and drops one who left", async () => {
		const org = await seedOrg();
		const userId = `user_${uid()}`;
		await db.insert(schema.user).values({ id: userId, name: "Ana", email: `${userId}@x.test` });
		const id = `mem_${uid()}`;
		const mine = eq(schema.member.id, id);
		await db
			.insert(schema.member)
			.values({ id, organizationId: org.id, userId, role: "admin", createdAt: new Date() });
		const res = await openRoomSocket(
			`org:${org.id}`,
			new Request("https://mailroom.test/inbox-live", {
				headers: {
					upgrade: "websocket",
					"x-chat-role": "team",
					"x-chat-masked": "0",
					"x-chat-member": `${org.id}:${userId}`,
				},
			}),
		);
		const ws = res.webSocket as WebSocket;
		ws.accept();
		const subjects: string[] = [];
		let closed = 0;
		ws.addEventListener("message", (e) => {
			const event = JSON.parse(e.data as string);
			if (event.type === "inbox.changed") subjects.push(event.subject);
		});
		ws.addEventListener("close", (e) => {
			closed = e.code;
		});
		const arrives = () =>
			notifyInboxChange(org.id, { kind: "inbound", subject: "482913 is your code" });
		await arrives();
		await vi.waitFor(() => expect(subjects).toEqual(["482913 is your code"]));
		await db
			.update(schema.member)
			.set({ revokedPermissions: '["emails:unmasked"]' })
			.where(mine);
		await arrives();
		await vi.waitFor(() => expect(subjects[1]).toBe("•••••• is your code"));
		await db.delete(schema.member).where(mine);
		await arrives();
		await vi.waitFor(() => expect(closed).toBe(1008));
		expect(subjects).toHaveLength(2);
	});

	it("encrypts BYO AI keys, drafts replies, summarizes threads, and polishes text", async () => {
		fakeOutside();
		const org = await seedOrg();
		const actor = actorFor(org.id);
		const conv = await startConversation(
			actor,
			{
				from: `support@${org.domain}`,
				to: "maya@cliente.test",
				subject: "Invoice question",
				text: "Hi Maya, checking in on your invoice.",
			},
			sender({ source: "dashboard" }),
		);

		const saved = await saveAiSettings(
			org.id,
			{
				provider: "openai",
				model: "gpt-4o-mini",
				api_key: "sk-test-secret-1234",
				copilot_enabled: true,
				auto_mode: "draft",
			},
			"user_1",
		);
		expect(saved.configured).toBe(true);
		expect(saved.api_key_hint).toBe("…1234");
		expect((await getAiSettings(org.id))?.api_key_encrypted).not.toContain("sk-test-secret");

		// Mock OpenAI responses
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("api.openai.com")) {
				return new Response(
					JSON.stringify({
						choices: [
							{
								message: {
									content: JSON.stringify({
										summary: "Customer asked about an invoice.",
										bullets: ["Invoice follow-up sent"],
										sentiment: "neutral",
									}),
								},
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response("{}", { status: 200 });
		});

		const drafted = await draftReplyWithAi(actor, conv.id);
		expect(drafted.text.length).toBeGreaterThan(5);

		const summarized = await summarizeConversationWithAi(actor, conv.id);
		expect(summarized.summary).toContain("invoice");
		expect(summarized.sentiment).toBe("neutral");

		const polished = await polishReplyWithAi(org.id, "hey here is ur invoice", "friendly");
		expect(polished.text.length).toBeGreaterThan(5);

		spy.mockRestore();
		const cleared = await clearAiSettings(org.id);
		expect(cleared.configured).toBe(false);
		expect(aiSettingsView(await getAiSettings(org.id)).configured).toBe(false);
	});

	it("dry-runs an automation for a contact without sending emails", async () => {
		const org = await seedOrg();
		await createProperty(org.id, { key: "plan", type: "string" });
		await upsertContact(org.id, {
			email: "pro@cliente.test",
			first_name: "Pro",
			properties: { plan: "pro" },
		});
		const auto = await createAutomation(org.id, {
			name: "Pro welcome",
			trigger: { type: "contact.created" },
			steps: [
				{
					type: "condition",
					property: "plan",
					equals: "pro",
					no: [
						{
							type: "email",
							from: `hi@${org.domain}`,
							subject: "Starter welcome",
							body: "Hi starter",
						},
					],
				},
				{ type: "wait", minutes: 60 },
				{
					type: "email",
					from: `hi@${org.domain}`,
					subject: "Pro welcome",
					body: "Hi pro",
				},
			],
		});

		const proRun = await simulateAutomation(org.id, auto.id, "pro@cliente.test");
		expect(proRun.contact.exists).toBe(true);
		expect(proRun.outcome).toBe("complete");
		expect(proRun.steps[0]?.outcome).toBe("branch_yes");
		expect(proRun.steps[1]?.outcome).toBe("would_wait");
		expect(proRun.steps[2]?.detail).toContain("Pro welcome");

		const unknownRun = await simulateAutomation(org.id, auto.id, "free@cliente.test");
		expect(unknownRun.contact.exists).toBe(false);
		expect(unknownRun.steps[0]?.outcome).toBe("branch_no");
		expect(unknownRun.steps[1]?.detail).toContain("Starter welcome");
	});
});
