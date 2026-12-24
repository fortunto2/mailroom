/**
 * Test sends of a broadcast or a template, shared by the dashboard and the MCP. Sent to one of the
 * brand's contacts, they carry that contact's names and properties as the real send would;
 * to anyone else, blank names, so each placeholder shows its fallback. Each address gets
 * an email of its own: nobody sees another's values or address.
 */
import { fill, htmlToText } from "../lib/template-fill";
import { type Broadcast, escapeHtml } from "./broadcasts";
import { contactValuesAt } from "./contacts";
import { kickDispatcher, rateGate } from "./dispatcher";
import { baseUrl } from "./env";
import { ApiError } from "./errors";
import { brandForSend, createEmails, parseSend, type SendOptions } from "./send";
import { applyTemplate } from "./templates";

type Source = SendOptions["source"];

/**
 * One email per test address, sent now (a batch would be queued, and a refusal known only later);
 * the first one's id. An address that's refused doesn't stop the others: the error names it.
 * `make` fills the content for the first of the addresses it's given.
 */
async function sendEach(
	organizationId: string,
	to: string[],
	make: (to: string[]) => Promise<ReturnType<typeof parseSend>>,
	source: Source,
) {
	// The list as a whole is checked first: 1 to 50 valid addresses.
	await make(to);
	const inputs = [];
	for (const address of new Set(to)) inputs.push(await make([address]));
	const brand = await brandForSend(organizationId, inputs);
	const results = [];
	for (const input of inputs) {
		const [r] = await createEmails(brand, [input], {
			source,
			kick: kickDispatcher,
			gate: rateGate,
		});
		results.push({ to: input.to.join(", "), id: r?.id, error: r?.error });
	}
	const refused = results.flatMap((r) => (r.error ? [{ to: r.to, error: r.error }] : []));
	const [first] = refused;
	if (first && results.length === 1) throw first.error;
	if (first)
		throw new ApiError(
			first.error.status,
			first.error.code,
			`The test was refused for ${refused.length} of ${results.length} addresses: ${refused
				.map((r) => `${r.to} (${r.error.message})`)
				.join("; ")}`,
		);
	return results[0]?.id ?? null;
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
	const html = x.html ? fill(x.html, escaped) : undefined;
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
