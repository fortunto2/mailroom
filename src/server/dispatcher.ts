import { DurableObject, env } from "cloudflare:workers";
import { and, asc, eq, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import { suppressedAmong } from "./address-checks";
import { bareAddress } from "./aws/mime";
import { SesError } from "./aws/ses";
import { credentialsRefused } from "./aws-health";
import { broadcastContent } from "./broadcasts";
import { ALL_BROADCASTS_GROUP } from "./contacts";
import { bump } from "./counters";
import { db, schema } from "./db";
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
	type StoredContent,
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
/**
 * Storage keys (by email id) of emails handed to a provider and not recorded yet: "" until it
 * answers, then its message id. What one run leaves, the next settles, without sending it again.
 */
const TAKEN = "taken:";
/** How soon what couldn't be recorded is tried again. */
const SETTLE_MS = 60_000;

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
		await this.wake(Date.now());
	}

	/** An email its provider took outside a run, that D1 couldn't record (send.ts): it's settled here. */
	async note(emailId: string, messageId: string): Promise<void> {
		await this.ctx.storage.put(TAKEN + emailId, messageId);
		await this.wake(Date.now() + SETTLE_MS);
	}

	/** Runs at `at`, or sooner if a run was already set. */
	private async wake(at: number): Promise<void> {
		const current = await this.ctx.storage.getAlarm();
		if (current === null || current > at + 1000) await this.ctx.storage.setAlarm(at);
	}

	/**
	 * Records an email its provider took, and lets go of the attachments kept to send it. It never
	 * throws: an error here is the database's, not the send's, and must not queue the email again.
	 */
	private async finish(emailId: string, messageId: string, content?: StoredContent) {
		try {
			await retrying(() => markSent(emailId, messageId));
			await dropAttachments(
				emailId,
				content ?? (await storedContents([emailId])).get(emailId)?.content,
			);
			await this.ctx.storage.delete(TAKEN + emailId);
		} catch (error) {
			console.error("dispatcher: sent, but not recorded yet", emailId, error);
			await this.ctx.storage
				.put(TAKEN + emailId, messageId)
				.catch((e) => console.error("dispatcher: message id not noted", emailId, e));
		}
	}

	/**
	 * What earlier runs handed over and didn't finish. With a message id, it's recorded. Without
	 * one, nobody knows whether the provider took it, so it fails rather than go twice (as an
	 * interrupted immediate send does, cron.ts); SES's event, if it comes, still moves it on.
	 */
	private async settle(now: number): Promise<void> {
		const open = await this.ctx.storage.list<string>({ prefix: TAKEN, limit: 90 });
		if (!open.size) return;
		const e = schema.emails;
		const ids = [...open.keys()].map((k) => k.slice(TAKEN.length));
		const rows = new Map(
			(await db.select().from(e).where(inArray(e.id, ids))).map((r) => [r.id, r]),
		);
		for (const id of ids) {
			const row = rows.get(id);
			const messageId = open.get(TAKEN + id);
			if (row && messageId) {
				await this.finish(id, messageId);
				continue;
			}
			if (row?.status === "sending") {
				// Another run is still at it.
				if ((row.locked_until ?? "") >= iso(now)) continue;
				const why = "Interrupted before its provider answered; check the events";
				await markRefused(row, new SesError(400, "Interrupted", why), now);
			} else if (row && !["queued", "scheduled", "failed"].includes(row.status))
				await dropAttachments(id, (await storedContents([id])).get(id)?.content);
			await this.ctx.storage.delete(TAKEN + id);
		}
	}

	async alarm(): Promise<void> {
		const now = Date.now();
		await this.settle(now).catch((e) => console.error("dispatcher: not settled yet", e));
		const claimed = await claimDue(now, PER_RUN);
		// Handed over before and not settled yet: never sent again from here. Read before the loop,
		// so if it can't be read nothing goes.
		const open = await this.ctx.storage.get<string>(claimed.map((r) => TAKEN + r.id));
		const bodies = await storedContents(claimed.map((r) => r.id));
		const stopped = await stoppedBroadcasts(claimed);
		const warmupCounts = new Map<string, { sent: number; bounced: number }>();
		for (const row of claimed) {
			if (open.has(TAKEN + row.id)) continue;
			let noted = false;
			try {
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
				// Noted before it goes: if nothing after this can be written, it still isn't resent.
				await this.ctx.storage.put(TAKEN + row.id, "");
				noted = true;
				const messageId = await deliver(ctx, row, stored.content);
				await this.finish(row.id, messageId, stored.content);
				if (warmupKey) {
					const c = warmupCounts.get(warmupKey);
					if (c) c.sent += 1;
				}
			} catch (error) {
				// It didn't go, so the note goes first (left behind, the next run clears it).
				if (noted)
					await this.ctx.storage
						.delete(TAKEN + row.id)
						.catch((e) => console.error("dispatcher: note not cleared", row.id, e));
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
		if ((await this.ctx.storage.list({ prefix: TAKEN, limit: 1 })).size)
			await this.wake(Date.now() + SETTLE_MS);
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

/**
 * A claimed email whose recipient left: recorded as suppressed, the same as one never queued. The
 * row, the counters and the webhooks go in together or not at all (then it's tried again).
 */
async function suppressClaimed(row: EmailRow, reason: string, now: number) {
	const e = schema.emails;
	const address = bareAddress(row.to[0] ?? "").toLowerCase();
	const error = `${address}: ${reason}`;
	const suppressed = db
		.update(e)
		.set({
			// Not this run's any more: a status can't be null, so nothing is written.
			status: sql`CASE WHEN ${e.status} = 'sending' THEN 'suppressed' END`,
			dropped: { [address]: reason },
			error,
			send_at: null,
			locked_until: null,
			last_event: "suppressed",
			last_event_at: iso(now),
		})
		.where(eq(e.id, row.id));
	await emitEvent(row.organization_id, "email.suppressed", row.id, { reason: error }, now, null, [
		suppressed,
		...bump(row.organization_id, dayOf(now), row.from, "suppressed"),
	]);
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
		// This email fails, but the account's keys are what's wrong: the admins hear of it.
		if (error instanceof SesError && error.credentials)
			await credentialsRefused(p.row.organization_id, message).catch((e) =>
				console.error("send: credentials error not kept", e),
			);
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

/** Attachments are only kept to send: the dashboard needs the rest. */
async function dropAttachments(emailId: string, content: StoredContent | undefined) {
	if (!content?.attachments?.length) return;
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

/** An immediate send its provider took and D1 couldn't record. Never throws: the email has gone. */
export async function noteSent(emailId: string, messageId: string): Promise<void> {
	await stub()
		.note(emailId, messageId)
		.catch((e) => console.error("send: sent, and noted nowhere", emailId, messageId, e));
}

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
