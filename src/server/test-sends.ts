/**
 * Test sends of a broadcast or a template, shared by the dashboard and the MCP. Sent to one of the
 * brand's contacts, they carry that contact's names and properties as the real send would;
 * to anyone else, blank names, so each placeholder shows its fallback. Each address gets
 * an email of its own: nobody sees another's values or address.
 */
import { eq } from "drizzle-orm";
import { fill, htmlToText } from "../lib/template-fill";
import { bareAddress } from "./aws/mime";
import { type Broadcast, escapeHtml } from "./broadcasts";
import { contactValuesAt } from "./contacts";
import { db, schema } from "./db";
import { kickDispatcher, rateGate } from "./dispatcher";
import { baseUrl } from "./env";
import { ApiError } from "./errors";
import { brandForSend, createEmails, parseSend, type SendOptions, type SendResult } from "./send";
import { applyTemplate, htmlFor } from "./templates";

type Source = SendOptions["source"];

/**
 * One email per test address, sent now (a batch would be queued, and a refusal known only later);
 * the id and status of the first one, or of one not confirmed yet. One that doesn't go (refused, suppressed, a failure on the way) doesn't stop
 * the others: the error names each and why, so only those need another try. `make` fills the
 * content for the first of the addresses it's given.
 */
async function sendEach(
	organizationId: string,
	to: string[],
	make: (to: string[]) => Promise<ReturnType<typeof parseSend>>,
	source: Source,
) {
	// The list as a whole is checked first: 1 to 50 valid addresses.
	await make(to);
	// "Ana <ana@x.com>" and "ana@x.com" are one mailbox.
	const once = new Map(to.map((a) => [bareAddress(a).toLowerCase(), a]));
	const inputs = [];
	for (const address of once.values()) inputs.push(await make([address]));
	const brand = await brandForSend(organizationId, inputs);
	const sent: SendResult[] = [];
	const refused: { to: string; error: unknown }[] = [];
	for (const input of inputs) {
		const error = await createEmails(brand, [input], {
			source,
			kick: kickDispatcher,
			gate: rateGate,
		}).then(
			async ([r]) => {
				const why = r && (r.error ?? (await notSent(r)));
				if (r && !why) sent.push(r);
				return why;
			},
			(e) => e ?? new Error("Unknown error"),
		);
		if (error) refused.push({ to: input.to.join(", "), error });
	}
	const [first] = refused;
	if (first && inputs.length === 1) throw first.error;
	if (first)
		throw new ApiError(
			first.error instanceof ApiError ? first.error.status : 500,
			first.error instanceof ApiError ? first.error.code : "send_failed",
			`The test was refused for ${refused.length} of ${inputs.length} addresses: ${refused
				.map((r) => `${r.to} (${r.error instanceof Error ? r.error.message : r.error})`)
				.join("; ")}`,
		);
	// One that hasn't gone yet (put off, or its provider didn't answer) is the one to look at.
	const open = sent.find((r) => r.status !== "sent");
	return {
		id: (open ?? sent[0])?.id ?? null,
		status: (open ?? sent[0])?.status ?? null,
		message: open ? "Not confirmed yet: the email's page shows if it went" : "Test sent",
	};
}

/** Why an email was recorded and not sent: its address is suppressed, or takes no email. */
async function notSent(r: SendResult) {
	if (r.status !== "suppressed" && r.status !== "failed") return;
	const e = schema.emails;
	const row = await db.select({ error: e.error }).from(e).where(eq(e.id, r.id)).get();
	return new ApiError(422, "not_sent", row?.error ?? `The test was ${r.status}`);
}

/** The saved broadcast to test addresses, subject prefixed [Test]. */
export async function sendBroadcastTest(
	organizationId: string,
	x: Broadcast,
	to: string[],
	source: Source,
) {
	return sendEach(organizationId, to, (one) => broadcastTest(x, one), source);
}

async function broadcastTest(x: Broadcast, to: string[]) {
	const contact = await contactValuesAt(x.organization_id, to[0] ?? "");
	const values: Record<string, string | number> = {
		FIRST_NAME: "",
		LAST_NAME: "",
		EMAIL: to[0] ?? "",
		...contact,
		WEB_VERSION_URL: `${baseUrl()}/view/${x.id}`,
		REFERRAL_URL: "#referral-link",
		REFERRAL_PAGE_URL: "#referral-page",
		REFERRAL_COUNT: 0,
		POLL_URL: `${baseUrl()}/poll/web/${x.id}`,
		SURVEY_URL: `${baseUrl()}/s/web`,
	};
	// HTML gets the values escaped, as the real send does.
	const escaped = Object.fromEntries(
		Object.entries(values).map(([k, v]) => [k, typeof v === "string" ? escapeHtml(v) : v]),
	);
	const address = bareAddress(to[0] ?? "").toLowerCase();
	const base = await htmlFor(x, address, values);
	const html = base ? fill(base, escaped) : undefined;
	return parseSend({
		brand: x.organization_id,
		from: x.from,
		to,
		subject: `[Test] ${fill(x.subject, values)}`,
		reply_to: x.reply_to ?? undefined,
		html,
		text: x.text ? fill(x.text, values) : html ? htmlToText(html) : undefined,
	});
}

/** The published template to test addresses, with the variables given (else their fallbacks). */
export async function sendTemplateTest(
	organizationId: string,
	o: {
		template: string;
		to: string[];
		from?: string;
		variables?: Record<string, string | number>;
	},
	source: Source,
) {
	const withValues = async (to: string[], contact: Record<string, string | number>) =>
		parseSend(
			await applyTemplate(organizationId, {
				to,
				...(o.from?.trim() ? { from: o.from.trim() } : {}),
				template: { id: o.template, variables: { ...contact, ...o.variables } },
			}),
		);
	const make = async (to: string[]) => {
		const input = await withValues(to, {});
		// The brand comes from the From, so the contact is looked up once it's known.
		const contact = await contactValuesAt(
			await brandForSend(organizationId, [input]),
			to[0] ?? "",
		);
		return contact ? withValues(to, contact) : input;
	};
	return sendEach(organizationId, o.to, make, source);
}
