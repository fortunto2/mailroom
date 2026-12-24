import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { bareAddress, buildMime, encodeAddress, utf8Base64 } from "./aws/mime";
import { NoAnswerError, SesError, sendRaw } from "./aws/ses";
import { db, schema } from "./db";
import { aws, awsConfigured, cfg, isAdminEmail } from "./env";
import { isFinal } from "./errors";
import { orgContext, tenantSends } from "./org";
import { awsFor } from "./org-aws";
import { createEmails } from "./send";

/** On a `secret` email sent through SES: its events aren't any organization's (isSecretMail). */
const SECRET_TAG = "mailroom_secret";

/**
 * The tag's value for this recipient, signed: someone sending over SMTP can add any tag, and with
 * this one made up their emails, bounces and complaints would go unseen.
 */
async function secretMark(to: string) {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(
			`system-email:${(cfg() as { BETTER_AUTH_SECRET?: string }).BETTER_AUTH_SECRET ?? ""}`,
		),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const address = new TextEncoder().encode(bareAddress(to).toLowerCase());
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, address));
	return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether an SES event is about one of our `secret` emails. */
export async function isSecretMail(mail?: {
	destination?: string[];
	tags?: Record<string, string[]>;
}) {
	const mark = mail?.tags?.[SECRET_TAG]?.[0];
	return !!mark && mark === (await secretMark(mail?.destination?.[0] ?? ""));
}

/**
 * The platform's own emails (sign-in codes, invitations, alerts). They go first through
 * Cloudflare's Email Sending (the SYSTEM_EMAIL binding, from SYSTEM_FROM), so they don't depend on
 * SES or on any organization's tenant. If that's not set up or refuses, they go through SES from
 * SYSTEM_FROM_SES: when that address's domain belongs to an organization, like any other email of
 * it (its tenant, its logs), unless SES has paused that tenant; otherwise straight to SES. Without
 * either they're printed to the console: all of them in local development, only an admin's sign-in
 * code or link in a deployment (its first sign-in has nothing else), which says the rest weren't sent.
 * A `secret` one (a sign-in code or link) never goes through an organization: its members read its
 * emails.
 */
export async function sendSystemEmail(m: {
	to: string;
	subject: string;
	text: string;
	html: string;
	secret?: boolean;
}) {
	if (await sendThroughCloudflare(m)) return;
	const from = (cfg().SYSTEM_FROM_SES || cfg().SYSTEM_FROM)?.trim();
	if (!from || !awsConfigured()) {
		if (import.meta.env.PROD && !(m.secret && isAdminEmail(m.to))) {
			console.error("system-email: not sent, neither Cloudflare nor SES is set up for it");
			return;
		}
		const safeText = m.text.replace(/([?&](?:token|code|secret)=)[^\s&]+/gi, "$1[REDACTED]");
		console.log(`[email to ${m.to}] ${m.subject}\n${safeText}`);
		return;
	}
	const host = bareAddress(from).split("@")[1]?.toLowerCase() ?? "";
	const owners = await db
		.select({ organization_id: schema.domains.organization_id, name: schema.domains.name })
		.from(schema.domains)
		.where(eq(schema.domains.status, "verified"));
	const owner = owners.find((d) => host === d.name || host.endsWith(`.${d.name}`));
	if (
		owner &&
		!m.secret &&
		(await orgContext(owner.organization_id)).ready &&
		(await ownerSends(owner.organization_id))
	) {
		const [r] = await createEmails(
			owner.organization_id,
			[{ from, to: [m.to], subject: m.subject, text: m.text, html: m.html }],
			{ source: "system", skipDns: true },
		);
		if (r?.error) throw r.error;
		return;
	}
	if (owner && m.secret) {
		// The organization may send through Resend or Postmark, with SES still in its sandbox.
		const { sendViaExternalTransport } = await import("./transports");
		const letter = { from, to: [m.to], subject: m.subject, text: m.text, html: m.html };
		const id = crypto.randomUUID();
		if (await sendViaExternalTransport(owner.organization_id, letter, { id })) return;
	}
	await sendRaw(owner && m.secret ? await awsFor(owner.organization_id) : aws(), {
		raw: utf8Base64(
			buildMime({ from, to: [m.to], subject: m.subject, text: m.text, html: m.html }),
		),
		from: encodeAddress(from),
		to: [m.to],
		// SES uses the domain's own configuration set when none is named, and its events would
		// record it among the organization's emails (events.ts, emailOf).
		...(m.secret ? { tags: [{ name: SECRET_TAG, value: await secretMark(m.to) }] } : {}),
	});
}

/**
 * One email to several people. What fails for one doesn't stop the others, and tried again under
 * the same key (within a day) it goes only to who it didn't reach: an address refused for good, or
 * one whose provider never answered, isn't asked again. Throws if someone is still to be tried.
 */
export async function emailEach(
	to: string[],
	key: string,
	m: { subject: string; text: string; html: string },
) {
	const { once } = await import("./inbox-workflow");
	const { sha256Hex } = await import("./aws/sigv4");
	let left: unknown;
	for (const address of new Set(to.map((a) => a.trim().toLowerCase())))
		await once("system-email", `${key}:${await sha256Hex(address)}`, key, async () => {
			await sendSystemEmail({ ...m, to: address }).catch((error) => {
				const refused = error instanceof SesError && !error.transient && !error.credentials;
				if (!refused && !isFinal(error) && !(error instanceof NoAnswerError)) throw error;
				console.error("system-email: not sent, and not tried again", key, error);
			});
			return { status: 200, body: null };
		}).catch((error) => {
			left = error ?? new Error("Not sent");
		});
	if (left) throw left;
}

interface CloudflareEmail {
	send(message: {
		from: { email: string; name?: string };
		to: string;
		subject: string;
		html: string;
		text: string;
	}): Promise<{ messageId: string }>;
}

/** Sends through Cloudflare's Email Sending; false when it isn't set up or refused the email. */
async function sendThroughCloudflare(m: {
	to: string;
	subject: string;
	text: string;
	html: string;
}) {
	const binding = (env as unknown as { SYSTEM_EMAIL?: CloudflareEmail }).SYSTEM_EMAIL;
	const from = cfg().SYSTEM_FROM?.trim();
	if (!binding || !from) return false;
	const name = from.includes("<")
		? from.slice(0, from.indexOf("<")).trim().replace(/^"|"$/g, "")
		: "";
	try {
		await binding.send({
			from: { email: bareAddress(from), ...(name ? { name } : {}) },
			to: m.to,
			subject: m.subject,
			html: m.html,
			text: m.text,
		});
		return true;
	} catch (error) {
		console.error("system-email: Cloudflare didn't send it, trying SES", error);
		return false;
	}
}

/** Whether SES still sends for the organization's tenant, as last read. */
async function ownerSends(organizationId: string) {
	const row = await db
		.select({ status: schema.orgSending.tenant_status })
		.from(schema.orgSending)
		.where(eq(schema.orgSending.organization_id, organizationId))
		.get();
	return tenantSends(row?.status);
}

const escapeHtml = (s: string) =>
	s.replace(
		/[&<>"]/g,
		(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string,
	);

/** A plain, well-behaved layout for the platform's emails. */
export function systemLayout(o: {
	title: string;
	lines: string[];
	code?: string;
	button?: { label: string; url: string };
}) {
	const html = `<!doctype html><html><body style="margin:0;padding:32px 16px;background:#f6f6f4;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1c1c1a">
<table role="presentation" width="100%" style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e7e6e1;border-radius:12px"><tr><td style="padding:32px">
<p style="margin:0 0 24px;font-size:15px;font-weight:600;letter-spacing:-.01em">Mailroom</p>
<h1 style="margin:0 0 12px;font-size:20px;font-weight:600">${escapeHtml(o.title)}</h1>
${o.lines.map((l) => `<p style="margin:0 0 12px;font-size:14px;line-height:1.55;color:#4a4a46">${escapeHtml(l)}</p>`).join("")}
${o.code ? `<p style="margin:20px 0;font:600 28px/1 ui-monospace,Menlo,monospace;letter-spacing:.3em">${escapeHtml(o.code)}</p>` : ""}
${o.button ? `<p style="margin:24px 0 8px"><a href="${escapeHtml(o.button.url)}" style="display:inline-block;background:#1c1c1a;color:#fff;text-decoration:none;font-size:14px;font-weight:500;padding:10px 18px;border-radius:8px">${escapeHtml(o.button.label)}</a></p>` : ""}
</td></tr></table></body></html>`;
	const text = [
		o.title,
		"",
		...o.lines,
		...(o.code ? ["", o.code] : []),
		...(o.button ? ["", `${o.button.label}: ${o.button.url}`] : []),
	].join("\n");
	return { html, text };
}

/** Multi-section layout for platform emails that summarize several organizations at once. */
export function systemSectionsLayout(o: {
	title: string;
	intro?: string;
	sections: { title: string; lines: string[]; link?: { label: string; url: string } }[];
	footer?: string;
	button?: { label: string; url: string };
}) {
	const html = `<!doctype html><html><body style="margin:0;padding:32px 16px;background:#f6f6f4;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1c1c1a">
<table role="presentation" width="100%" style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e7e6e1;border-radius:12px"><tr><td style="padding:32px">
<p style="margin:0 0 24px;font-size:15px;font-weight:600;letter-spacing:-.01em">Mailroom</p>
<h1 style="margin:0 0 12px;font-size:20px;font-weight:600">${escapeHtml(o.title)}</h1>
${o.intro ? `<p style="margin:0 0 20px;font-size:14px;line-height:1.55;color:#4a4a46">${escapeHtml(o.intro)}</p>` : ""}
${o.sections
	.map(
		(s) => `<div style="border-top:1px solid #e7e6e1;padding-top:16px;margin-top:16px">
<table role="presentation" width="100%" style="margin:0 0 8px"><tr>
<td style="font-size:15px;font-weight:600;color:#1c1c1a">${escapeHtml(s.title)}</td>
${s.link ? `<td align="right" style="font-size:13px"><a href="${escapeHtml(s.link.url)}" style="color:#1c1c1a;text-decoration:underline">${escapeHtml(s.link.label)}</a></td>` : ""}
</tr></table>
${s.lines.map((l) => `<p style="margin:0 0 8px;font-size:14px;line-height:1.55;color:#4a4a46">${escapeHtml(l)}</p>`).join("")}
</div>`,
	)
	.join("")}
${o.footer ? `<p style="margin:20px 0 0;padding-top:16px;border-top:1px solid #e7e6e1;font-size:13px;line-height:1.5;color:#6f6e69">${escapeHtml(o.footer)}</p>` : ""}
${o.button ? `<p style="margin:20px 0 8px"><a href="${escapeHtml(o.button.url)}" style="display:inline-block;background:#1c1c1a;color:#fff;text-decoration:none;font-size:14px;font-weight:500;padding:10px 18px;border-radius:8px">${escapeHtml(o.button.label)}</a></p>` : ""}
</td></tr></table></body></html>`;
	const text = [
		o.title,
		...(o.intro ? ["", o.intro] : []),
		...o.sections.flatMap((s) => [
			"",
			s.title,
			...s.lines,
			...(s.link ? [`${s.link.label}: ${s.link.url}`] : []),
		]),
		...(o.footer ? ["", o.footer] : []),
		...(o.button ? ["", `${o.button.label}: ${o.button.url}`] : []),
	].join("\n");
	return { html, text };
}
