// Announce new posts on beep.town (@whitestone).
// Usage: node scripts/post-to-beep-town.mjs <post.md>...
// Needs WHITESTONE_API_KEY; without it, prints what it would post.
import { readFileSync } from "node:fs";
import yaml from "js-yaml";

const site = yaml.load(readFileSync("src/_data/metadata.yaml", "utf8")).url.replace(/\/$/, "");
const token = process.env.WHITESTONE_API_KEY;

for (const file of process.argv.slice(2)) {
	const fm = yaml.load(readFileSync(file, "utf8").split(/^---\s*$/m)[1]);
	if (!fm?.permalink || fm.draft) {
		console.log(`Skipping ${file}: no permalink or draft`);
		continue;
	}
	const url = site + fm.permalink;
	const status = [fm.title, fm.description, url].filter(Boolean).join("\n\n");

	if (!token) {
		console.log(`[dry run] would post:\n${status}\n`);
		continue;
	}
	const res = await fetch("https://beep.town/api/v1/statuses", {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
			// ponytail: Mastodon dedupes repeats of this key for ~1h, so a re-run deploy won't double-post right away
			"Idempotency-Key": url,
		},
		body: JSON.stringify({ status, visibility: "public", language: "en" }),
	});
	if (!res.ok) throw new Error(`beep.town ${res.status} for ${file}: ${await res.text()}`);
	console.log(`Posted ${url} -> ${(await res.json()).url}`);
}
