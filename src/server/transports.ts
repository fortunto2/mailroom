import { eq } from "drizzle-orm";
import { z } from "zod";
import { TRANSPORT_PROVIDERS, type TransportProvider } from "../lib/transports";
import { type MimeAttachment, typeOf } from "./aws/mime";
import { NoAnswerError } from "./aws/ses";
import { db, schema } from "./db";
import { ApiError, validation } from "./errors";
import { decryptSecret, encryptSecret } from "./org-aws";
import { iso } from "./time";

/**
 * Optional pluggable sending transport per brand: Amazon SES is always the default ($0.10/1k),
 * but new self-hosted installs can plug in a Resend or Postmark API key to start sending in
 * 2 minutes while waiting for AWS SES production access approval.
 */

export type BrandTransportRow = typeof schema.brandTransports.$inferSelect;

const transportInput = z.object({
	provider: z.enum(TRANSPORT_PROVIDERS),
	api_key: z.string().trim().min(6).max(500).optional(),
	clear_key: z.boolean().optional(),
	enabled: z.boolean().optional(),
});

export function transportView(row: BrandTransportRow | null) {
	return {
		provider: (row?.provider ?? "ses") as TransportProvider,
		configured: Boolean(row?.api_key_encrypted),
		api_key_hint: row?.api_key_hint ?? null,
		enabled: Boolean(row?.enabled && row.provider !== "ses" && row.api_key_encrypted),
		updated_at: row?.updated_at ?? null,
	};
}

export async function getBrandTransport(brandId: string) {
	const row =
		(await db
			.select()
			.from(schema.brandTransports)
			.where(eq(schema.brandTransports.organization_id, brandId))
			.get()) ?? null;
	return row;
}

export async function saveBrandTransport(
	brandId: string,
	raw: unknown,
	userId: string | null = null,
	now = Date.now(),
) {
	const v = transportInput.parse(raw ?? {});
	const prev = await getBrandTransport(brandId);

	let encrypted = prev?.api_key_encrypted ?? null;
	let hint = prev?.api_key_hint ?? null;
	if (v.clear_key || v.provider === "ses") {
		if (v.clear_key) {
			encrypted = null;
			hint = null;
		}
	} else if (v.api_key) {
		encrypted = await encryptSecret(v.api_key);
		hint = `…${v.api_key.slice(-4)}`;
	}

	const enabled =
		v.provider === "ses" ? false : (v.enabled ?? (v.api_key ? true : (prev?.enabled ?? false)));
	if (enabled && !encrypted)
		throw validation(`api_key: paste your ${v.provider} API key to enable this transport`);

	const row: BrandTransportRow = {
		organization_id: brandId,
		provider: v.provider,
		api_key_encrypted: encrypted,
		api_key_hint: hint,
		enabled,
		updated_by: userId,
		updated_at: iso(now),
	};
	await db.insert(schema.brandTransports).values(row).onConflictDoUpdate({
		target: schema.brandTransports.organization_id,
		set: row,
	});
	return transportView(row);
}

export interface ExternalSendPayload {
	from: string;
	to: string[];
	cc?: string[];
	bcc?: string[];
	reply_to?: string[];
	subject: string;
	html?: string;
	text?: string;
	headers?: Record<string, string>;
	/** Base64 content; an inline image has the contentId its HTML names (cid:…). */
	attachments?: MimeAttachment[];
}

/** How long Resend is asked again for a lost answer: it knows an email's key for 24 hours. */
const RESEND_KNOWS_MS = 23 * 3_600_000;

/** Kept as the email's error while it waits to be asked for again, and read back on that try. */
const unanswered = (since: string) =>
	`Resend gave no answer, first asked ${since}: it may have gone, so only Resend is asked again`;
const unansweredSince = (error: string | null | undefined) =>
	/^Resend gave no answer, first asked (\S+Z): /.exec(error ?? "")?.[1];

/**
 * What to keep as an email's error after `error`: that Resend may have it outlives an error of
 * ours before Resend is asked again, or another provider could then send it twice.
 */
export const refusal = (kept: string | null | undefined, error: unknown): string =>
	kept && unansweredSince(kept) ? kept : error instanceof Error ? error.message : String(error);

/**
 * If the brand has an active non-SES transport (Resend or Postmark), sends via its HTTP API
 * and returns the provider's message id. Otherwise returns null so the caller uses Amazon SES.
 */
export async function sendViaExternalTransport(
	brandId: string,
	payload: ExternalSendPayload,
	/**
	 * The email's id (the same on every try), what its last try left as its error, and what runs
	 * right before the provider is asked.
	 */
	o: { id: string; error?: string | null; asking?: () => Promise<void> },
): Promise<string | null> {
	const row = await getBrandTransport(brandId);
	// Resend may already have sent it: only the same account, while it knows the key, can be asked
	// without sending it twice.
	const since = unansweredSince(o.error);
	if (
		since &&
		(!row?.enabled ||
			row.provider !== "resend" ||
			row.updated_at > since ||
			Date.now() - Date.parse(since) > RESEND_KNOWS_MS)
	) {
		await o.asking?.();
		throw new NoAnswerError("Resend");
	}
	if (!row?.enabled || row.provider === "ses" || !row.api_key_encrypted) return null;

	const apiKey = await decryptSecret(row.api_key_encrypted);
	const asked = since ?? new Date().toISOString();
	await o.asking?.();
	if (row.provider === "resend") {
		const res = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: {
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
				"idempotency-key": o.id,
			},
			body: JSON.stringify({
				from: payload.from,
				to: payload.to,
				...(payload.cc?.length ? { cc: payload.cc } : {}),
				...(payload.bcc?.length ? { bcc: payload.bcc } : {}),
				...(payload.reply_to?.length ? { reply_to: payload.reply_to } : {}),
				subject: payload.subject,
				...(payload.html ? { html: payload.html } : {}),
				...(payload.text ? { text: payload.text } : {}),
				...(payload.headers && Object.keys(payload.headers).length
					? { headers: payload.headers }
					: {}),
				...(payload.attachments?.length
					? {
							attachments: payload.attachments.map((a) => ({
								filename: a.filename,
								content: a.content,
								content_type: a.contentType ?? typeOf(a.filename),
								...(a.contentId ? { content_id: a.contentId } : {}),
							})),
						}
					: {}),
			}),
		}).catch((error) => {
			console.error("transports: no answer from Resend", o.id, error);
			throw new ApiError(502, "transport_error", unanswered(asked));
		});
		if (!res.ok) {
			const msg = await res.text().catch(() => res.statusText);
			// It may have taken it all the same (or be still at it).
			if (res.status >= 500 || msg.includes("concurrent_idempotent_requests"))
				throw new ApiError(502, "transport_error", unanswered(asked));
			if (since && res.status === 429)
				throw new ApiError(502, "transport_error", unanswered(since));
			// An earlier try may have gone, whatever this one is told; or it did, as another letter.
			if (since || msg.includes("invalid_idempotent_request"))
				throw new NoAnswerError("Resend");
			throw new ApiError(
				502,
				"transport_error",
				`Resend HTTP ${res.status}: ${msg.slice(0, 240)}`,
			);
		}
		const data = (await res.json().catch(() => ({}))) as { id?: string };
		return `resend:${data.id ?? crypto.randomUUID()}`;
	}

	if (row.provider === "postmark") {
		const res = await fetch("https://api.postmarkapp.com/email", {
			method: "POST",
			headers: {
				accept: "application/json",
				"content-type": "application/json",
				"x-postmark-server-token": apiKey,
			},
			body: JSON.stringify({
				From: payload.from,
				To: payload.to.join(", "),
				...(payload.cc?.length ? { Cc: payload.cc.join(", ") } : {}),
				...(payload.bcc?.length ? { Bcc: payload.bcc.join(", ") } : {}),
				...(payload.reply_to?.[0] ? { ReplyTo: payload.reply_to[0] } : {}),
				Subject: payload.subject,
				...(payload.html ? { HtmlBody: payload.html } : {}),
				...(payload.text ? { TextBody: payload.text } : {}),
				...(payload.headers && Object.keys(payload.headers).length
					? {
							Headers: Object.entries(payload.headers).map(([Name, Value]) => ({
								Name,
								Value,
							})),
						}
					: {}),
				...(payload.attachments?.length
					? {
							Attachments: payload.attachments.map((a) => ({
								Name: a.filename,
								Content: a.content,
								ContentType: a.contentType ?? typeOf(a.filename),
								...(a.contentId ? { ContentID: `cid:${a.contentId}` } : {}),
							})),
						}
					: {}),
			}),
		}).catch((error) => {
			// Postmark has no idempotency key: asked again, it could send twice.
			throw new NoAnswerError("Postmark", error);
		});
		if (!res.ok) {
			const msg = await res.text().catch(() => res.statusText);
			throw new ApiError(
				502,
				"transport_error",
				`Postmark HTTP ${res.status}: ${msg.slice(0, 240)}`,
			);
		}
		const data = (await res.json().catch(() => ({}))) as { MessageID?: string };
		return `postmark:${data.MessageID ?? crypto.randomUUID()}`;
	}

	return null;
}
