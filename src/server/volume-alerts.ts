import { sql } from "drizzle-orm";
import { recipients } from "./alerts";
import { brandNames, orgOf } from "./brands";
import { db } from "./db";
import { appLink } from "./org-handles";
import { sendSystemEmail, systemLayout } from "./system-email";
import { iso } from "./time";

const HOUR = 3_600_000;

function spike(hours: number[], offset: number) {
	const days = Array.from({ length: 8 }, (_, i) => {
		const start = offset + i * 24;
		return hours.slice(start, start + 24).reduce((sum, n) => sum + n, 0);
	});
	const count = days[0] ?? 0;
	const median = days.slice(1).sort((a, b) => a - b)[3] ?? 0;
	return count >= 30 && count > 1.5 * median ? { count, median } : null;
}

// Fork: warns brand admins when a day's mail or sign-up confirmation requests spike; cron.ts calls it hourly.
// Bucket relative to the scheduled minute. The extra hour reconstructs the previous check.
// Count accepted send requests, including confirmations, before delivery or bounce.
export async function checkVolumeAlerts(now: number) {
	const rows = await db.all<{ brand: string; hour: number; mail: number; signups: number }>(sql`
   SELECT organization_id AS brand,
     CAST((${Math.floor(now / 1000)} - 1 - unixepoch(created_at))/3600 AS INTEGER) AS hour,
     count(*) AS mail,
     sum(CASE WHEN source='system' AND EXISTS (
       SELECT 1 FROM json_each(tags) WHERE json_extract(value,'$.name')='signup_form'
     ) THEN 1 ELSE 0 END) AS signups
   FROM emails
   WHERE created_at >= ${iso(now - 193 * HOUR)} AND created_at < ${iso(now)}
   GROUP BY 1,2`);
	const volumes = new Map<string, { mail: number[]; signups: number[] }>();
	for (const row of rows) {
		const series = volumes.get(row.brand) ?? {
			mail: Array(193).fill(0),
			signups: Array(193).fill(0),
		};
		series.mail[row.hour] = row.mail;
		series.signups[row.hour] = row.signups;
		volumes.set(row.brand, series);
	}
	const deliveries: Promise<void>[] = [];
	for (const [id, series] of volumes) {
		const lines: string[] = [];
		for (const [label, hours] of [
			["Email requests", series.mail],
			["Sign-up confirmations", series.signups],
		] as const) {
			const current = spike(hours, 0);
			if (current && !spike(hours, 1))
				lines.push(
					`${label} in the last 24 hours reached ${current.count}. The median for the previous seven days was ${current.median}.`,
				);
		}
		if (!lines.length) continue;
		deliveries.push(
			(async () => {
				const name = (await brandNames([id])).get(id) ?? id;
				const subject = `Mailroom volume increased for ${name.replace(/[\r\n]/g, " ")}`;
				const body = systemLayout({
					title: subject,
					lines,
					button: { label: "Review brand", url: await appLink(id, "/") },
				});
				const to = await recipients(await orgOf(id));
				await Promise.all(
					to.map((address) => sendSystemEmail({ to: address, subject, ...body })),
				);
			})(),
		);
	}
	const results = await Promise.allSettled(deliveries);
	for (const result of results) if (result.status === "rejected") throw result.reason;
}
