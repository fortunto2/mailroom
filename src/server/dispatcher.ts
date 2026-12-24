import { DurableObject, env } from "cloudflare:workers";
import { and, asc, eq, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import { suppressedAmong } from "./address-checks";
import { bareAddress } from "./aws/mime";
import { SesError } from "./aws/ses";
import { broadcastContent } from "./broadcasts";
import { ALL_BROADCASTS_GROUP } from "./contacts";
import { bump } from "./counters";
import { batch, db, schema } from "./db";
import { retrying } from "./db/retry";
import { maxSendRate } from "./env";
import { gzipJson } from "./gzip";
import { domainFor, orgContext } from "./org";
import { paceFor } from "./org-aws";
import {
	deliver,
	MAX_QUEUED_BYTES,
	markRefused,
	markSent,
	type Prepared,
	storedContents,
} from "./send";
import { dayOf, iso } from "./time";
import { unsubscribedAmong } from "./unsubscribes";
import { emitEvent } from "./webhooks";

/**
 * One per deployment. It keeps the AWS account's send rate (MAX_SEND_RATE a second, across every
 * Worker) and drains the queue of batch, scheduled and retried emails with its alarm: each run
 * sends up to PER_RUN of what's due and sets the next run (at once if more is waiting, else at
 * the next scheduled email). The queue itself lives in D1 (emails with status queued/scheduled),
 * so nothing is lost if this object restarts; the cron kicks it every minute as a safety net.
 */

/**
 * Emails per alarm run. Each is one call to SES and one or two D1 queries (plus one per
 * organization), well inside Workers Paid's 1,000 of each per invocation; at the account's rate a
 * run takes a few seconds, and the next starts at once.
 */
const PER_RUN = 100;
/** A claimed email not settled in this time was left by a run that died: claimable again. */
const CLAIM_MS = 5 * 60_000;
/** Storage keys of emails a provider took and D1 couldn't record: their message id, by email id. */
const TAKEN = "taken:";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Dispatcher extends DurableObject {
	/** When the next send may go, per SES account (each rate's token bucket, in memory). */
	private nextFree = new Map<string, number>();

	/**
	 * Milliseconds to wait before one more send at an account's rate: the deployment's
	 * ("default", MAX_SEND_RATE) or an organization's own (org-aws.ts, paceFor).
	 */
	async reserve(key = "default", perSecond = maxSendRate()): Promise<number> {
		const now = Date.now();
		const at = Math.max(now, this.nextFree.get(key) ?? 0);
		this.nextFree.set(key, at + 1000 / perSecond);
		return at - now;
	}

	/** Something is due now: run soon. */
	async kick(): Promise<void> {
		const current = await this.ctx.storage.getAlarm();
		if (current === null || current > Date.now() + 1000)
			await this.ctx.storage.setAlarm(Date.now());
	}

	/**
	 * Records an email its provider took. It never throws: an error here is the database's, not
	 * the send's, and must not queue the email again. What D1 couldn't take is noted in this
	 * object's own storage, and the run that next claims the email records it instead of sending.
	 */
	private async recordSent(emailId: string, messageId: string): Promise<boolean> {
		try {
			await retrying(() => markSent(emailId, messageId));
			return true;
		} catch (error) {
			console.error("dispatcher: sent, but not recorded yet", emailId, error);
			await this.ctx.storage
				.put(TAKEN + emailId, messageId)
				.catch((e) => console.error("dispatcher: sent email not noted", emailId, e));
			return false;
		}
	}

	async alarm(): Promise<void> {
		const now = Date.now();
		const claimed = await claimDue(now, PER_RUN);
		const bodies = await storedContents(claimed.map((r) => r.id));
		const stopped = await stoppedBroadcasts(claimed);
		const warmupCounts = new Map<string, { sent: number; bounced: number }>();
		for (const row of claimed) {
			try {
				// Its provider already took it, only D1 didn't hear of it: recorded, not sent again.
				const taken = await this.ctx.storage.get<string>(TAKEN + row.id);
				if (taken) {
					if (await this.recordSent(row.id, taken))
						await this.ctx.storage.delete(TAKEN + row.id);
					continue;
				}
				// A broadcast canceled (or deleted) after this email was queued: it doesn't go.
				if (row.broadcast_id && stopped.has(row.broadcast_id)) {
					await cancelClaimed(row.id, now);
					continue;
				}
				const ctx = await orgContext(row.organization_id);
				const senderDomain = domainFor(ctx, bareAddress(row.from));
				// A paused brand or domain: its queue waits, looked at again every 15 minutes.
				if (ctx.paused || senderDomain?.paused) {
					await hold(row.id, now + HOLD_MS);
					continue;
				}
				// Automated domain warm-up ramp: hold queued mail when today's cap or bounce ceiling is hit.
				let warmupKey: string | null = null;
				if (senderDomain?.warmup?.enabled) {
					const { checkDomainWarmup, countDomainSentToday } = await import("./warmup");
					warmupKey = `${row.organization_id}:${senderDomain.name.toLowerCase()}`;
					let counts = warmupCounts.get(warmupKey);
					if (!counts) {
						counts = await countDomainSentToday(
							row.organization_id,
							senderDomain.name,
							now,
						);
						warmupCounts.set(warmupKey, counts);
					}
					const check = await checkDomainWarmup(
						row.organization_id,
						senderDomain.name,
						senderDomain.warmup,
						now,
						counts,
					);
					if (!check.allowed) {
						await hold(row.id, now + 60 * 60_000);
						continue;
					}
				}
				// A broadcast's emails have no body of their own: it's the broadcast's, filled per contact.
				const fromBroadcast = bodies.has(row.id) ? null : await broadcastContent(row);
				const stored =
					bodies.get(row.id) ??
					(fromBroadcast && { content: fromBroadcast, attachments: [] });
				if (!stored) throw new Error("The email's content is gone (past its retention)");
				const pace = await paceFor(ctx.id);
				const wait = await this.reserve(pace.key, pace.perSecond);
				if (wait > 0) await sleep(wait);
				// Canceled while this run sent the ones before it or waited its turn: it doesn't go.
				if ((await stoppedBroadcasts([row])).size) {
					await cancelClaimed(row.id, Date.now());
					continue;
				}
				// Unsubscribed or suppressed since it was queued: it doesn't go either.
				const left = row.broadcast_id ? await leftSince(row) : null;
				if (left) {
					await suppressClaimed(row, left, Date.now());
					continue;
				}
				const messageId = await deliver(ctx, row, stored.content);
				const recorded = await this.recordSent(row.id, messageId);
				if (warmupKey) {
					const c = warmupCounts.get(warmupKey);
					if (c) c.sent += 1;
				}
				// Attachments were only kept to send: the dashboard needs the rest.
				if (recorded && stored.content.attachments?.length)
					await dropAttachments(row.id, stored.content);
			} catch (error) {
				const outcome = await markRefused(row, error, now);
				if (outcome === "retry") {
					console.warn("dispatcher: transient send failure, retrying", row.id, error);
				} else {
					console.error("dispatcher: send failed", row.id, error);
				}
			}
		}
		const next = claimed.length === PER_RUN ? Date.now() : await nextDue();
		if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
	}
}

const HOLD_MS = 15 * 60_000;

/**
 * Puts a claimed email back in the queue for later, unchanged (cancel and unsend take queued
 * emails too, so one scheduled for later can still be called back while it waits here).
 */
async function hold(emailId: string, until: number) {
	const e = schema.emails;
	await db
		.update(e)
		.set({ status: "queued", send_at: iso(until), locked_until: null })
		.where(and(eq(e.id, emailId), eq(e.status, "sending")));
}

/** A claimed email of a stopped broadcast: canceled instead of sent. */
async function cancelClaimed(emailId: string, now: number) {
	const e = schema.emails;
	await db
		.update(e)
		.set({
			status: "canceled",
			send_at: null,
			locked_until: null,
			last_event: "canceled",
			last_event_at: iso(now),
		})
		.where(and(eq(e.id, emailId), eq(e.status, "sending")));
}

type EmailRow = typeof schema.emails.$inferSelect;

/**
 * Why a broadcast's email no longer goes to its contact: suppressed, or out of its topic or of
 * every broadcast, since it was queued (a local-time send waits up to a day, a paused brand
 * longer). Read fresh; null when it still goes.
 */
async function leftSince(row: EmailRow): Promise<string | null> {
	const address = bareAddress(row.to[0] ?? "").toLowerCase();
	const groups = [
		...new Set([row.unsubscribe_group ?? ALL_BROADCASTS_GROUP, ALL_BROADCASTS_GROUP]),
	];
	const [suppressed, ...out] = await Promise.all([
		suppressedAmong(row.organization_id, [address]),
		...groups.map((g) => unsubscribedAmong(row.organization_id, g, [address])),
	]);
	const group = groups.find((_, i) => out[i]?.has(address));
	return suppressed[address] ?? (group ? `unsubscribed (${group})` : null);
}

/** A claimed email whose recipient left: recorded as suppressed, the same as one never queued. */
async function suppressClaimed(row: EmailRow, reason: string, now: number) {
	const e = schema.emails;
	const address = bareAddress(row.to[0] ?? "").toLowerCase();
	const error = `${address}: ${reason}`;
	const [done] = await db
		.update(e)
		.set({
			status: "suppressed",
			dropped: { [address]: reason },
			error,
			send_at: null,
			locked_until: null,
			last_event: "suppressed",
			last_event_at: iso(now),
		})
		.where(and(eq(e.id, row.id), eq(e.status, "sending")))
		.returning({ id: e.id });
	if (!done) return;
	await batch(bump(row.organization_id, dayOf(now), row.from, "suppressed"));
	await emitEvent(row.organization_id, "email.suppressed", row.id, { reason: error }, now);
}

/** Of the claimed emails' broadcasts, those canceled or deleted since (read fresh, not cached). */
async function stoppedBroadcasts(rows: { broadcast_id: string | null }[]): Promise<Set<string>> {
	const ids = [...new Set(rows.flatMap((r) => (r.broadcast_id ? [r.broadcast_id] : [])))];
	if (!ids.length) return new Set();
	const b = schema.broadcasts;
	const live = await db.select({ id: b.id, status: b.status }).from(b).where(inArray(b.id, ids));
	const going = new Set(live.filter((x) => x.status !== "canceled").map((x) => x.id));
	return new Set(ids.filter((id) => !going.has(id)));
}

/** Claims due emails (queued or scheduled, or left claimed by a dead run) in one statement. */
export async function claimDue(now: number, limit: number) {
	const e = schema.emails;
	const due = db
		.select({ id: e.id })
		.from(e)
		.where(
			and(
				or(
					sql`${e.status} IN ('queued', 'scheduled')`,
					sql`${e.status} = 'sending' AND ${e.locked_until} < ${iso(now)}`,
				),
				isNotNull(e.send_at),
				lte(e.send_at, iso(now)),
			),
		)
		.orderBy(asc(e.send_at))
		.limit(limit);
	return db
		.update(e)
		.set({ status: "sending", locked_until: iso(now + CLAIM_MS) })
		.where(inArray(e.id, due))
		.returning();
}

/** When the next scheduled email is due (null: nothing waiting). */
async function nextDue(): Promise<number | null> {
	const e = schema.emails;
	const row = await db
		.select({ at: sql<string | null>`MIN(${e.send_at})` })
		.from(e)
		.where(sql`${e.status} IN ('queued', 'scheduled')`)
		.get();
	return row?.at ? Date.parse(row.at) : null;
}

/**
 * An immediate send refused for now is retried from its stored body, which was recorded without
 * its attachments: they're added before it's queued. Too large to store, it can't be retried
 * whole, so the error comes back as final: better failed than sent without them.
 */
export async function keepForRetry(p: Prepared, error: unknown): Promise<unknown> {
	const final = error instanceof SesError && !error.transient && !error.credentials;
	if (!p.files.length || final) return error;
	const bytes = await gzipJson({ ...p.content, attachments: p.files });
	if (bytes.byteLength > MAX_QUEUED_BYTES) {
		const message = error instanceof Error ? error.message : String(error);
		return new SesError(
			400,
			"AttachmentsTooLarge",
			`${message} (its attachments are too large to keep for a retry; send it again)`,
		);
	}
	await retrying(() =>
		db
			.update(schema.emailBodies)
			.set({ content: Buffer.from(bytes) })
			.where(eq(schema.emailBodies.email_id, p.row.id as string)),
	);
	return error;
}

async function dropAttachments(emailId: string, content: { attachments?: unknown }) {
	const { attachments: _sent, ...rest } = content;
	await db
		.update(schema.emailBodies)
		.set({ content: Buffer.from(await gzipJson(rest)) })
		.where(eq(schema.emailBodies.email_id, emailId));
}

const stub = () => {
	const ns = (env as unknown as { DISPATCHER: DurableObjectNamespace<Dispatcher> }).DISPATCHER;
	return ns.get(ns.idFromName("dispatcher"));
};

/**
 * Wakes the Dispatcher (after queueing emails, and from the cron). Never throws: the emails are
 * already in the queue (D1) and the cron kicks every minute, so a refused call (the object
 * "overloaded", restarting) must not fail the request that queued them, which its caller might
 * then send again. One retry, then a warning.
 */
export async function kickDispatcher(): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await stub().kick();
			return;
		} catch (error) {
			if (attempt >= 1) {
				console.warn("dispatcher: kick failed, the cron will pick the queue up", error);
				return;
			}
			await sleep(250);
		}
	}
}

/** Waits for one send's turn at the rate of the account the brand sends through. */
export async function rateGate(brandId?: string) {
	const pace = brandId ? await paceFor(brandId) : { key: "default", perSecond: maxSendRate() };
	const wait = await stub().reserve(pace.key, pace.perSecond);
	if (wait > 0) await sleep(wait);
}
