// Posts Whitestone social updates to beep.town, Bluesky, status.lol and WordWrap.
// 1. Queue: entries in social/posts.json whose "at" time has come.
// 2. New articles: posts in src/content/posts dated on/after START, once their date arrives.
// State lives in social/posted.json so each network gets each entry once.
// Adapted from adamdjbrett-v3's scripts/post-social-queue.mjs.
import { readFile, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import yaml from "js-yaml";

const STATE_FILE = "social/posted.json";
const START = new Date("2027-01-01T00:00:00-05:00");
const MAX_LATE_HOURS = 18; // a missed run is skipped rather than double-posted the next day
const DRY_RUN = process.env.SOCIAL_DRY_RUN === "true";
const NOW = new Date(process.env.SOCIAL_NOW || Date.now());

const {
	ATP_IDENTIFIER = "thewhitestonefoundation.org", ATP_APP_PASSWORD,
	MASTODON_INSTANCE = "https://beep.town", MASTODON_TOKEN,
	OMGLOL_USERNAME = "whitestone", OMGLOL_KEY, WORDWRAP_API_KEY
} = process.env;

const site = yaml.load(await readFile("src/_data/metadata.yaml", "utf8")).url.replace(/\/$/, "");
const state = JSON.parse(await readFile(STATE_FILE, "utf8").catch(() => "{}"));
const hoursLate = (at) => (NOW - new Date(at)) / 36e5;

// 1. Queue entries
const queue = JSON.parse(await readFile("social/posts.json", "utf8"))
	.map((p) => ({ ...p, key: `queue/${p.id}` }))
	.filter((p) => {
		const late = hoursLate(p.at);
		if (late >= MAX_LATE_HOURS && !state[p.key]) console.warn(`Skipping ${p.key}: ${late.toFixed(1)}h late.`);
		return late >= 0 && late < MAX_LATE_HOURS;
	});

// 2. New articles: no late cutoff, so an article dated in the past but committed later still goes out.
const POSTS_DIR = "src/content/posts";
for (const file of (await readdir(POSTS_DIR)).filter((f) => f.endsWith(".md"))) {
	const fm = yaml.load((await readFile(path.join(POSTS_DIR, file), "utf8")).split(/^---\s*$/m)[1]);
	const date = new Date(fm?.date);
	if (!fm?.permalink || fm.draft || !(date >= START) || date > NOW) continue;
	const url = site + fm.permalink;
	const text = [`New from Whitestone: ${fm.title}`, fm.description, url].filter(Boolean).join("\n\n");
	const short = [...text].length <= 300 ? text : `New from Whitestone: ${fm.title}\n\n${url}`; // Bluesky's limit
	queue.push({ key: `article${fm.permalink}`, url, title: fm.title, bluesky: short, mastodon: text });
}

// Bluesky needs explicit facets for links and hashtags to be clickable.
function facets(text) {
	const enc = new TextEncoder();
	const byte = (i) => enc.encode(text.slice(0, i)).length;
	const out = [];
	for (const m of text.matchAll(/https?:\/\/[^\s]+[^\s.,;:!?)]/g)) {
		out.push({ index: { byteStart: byte(m.index), byteEnd: byte(m.index + m[0].length) }, features: [{ $type: "app.bsky.richtext.facet#link", uri: m[0] }] });
	}
	for (const m of text.matchAll(/(?<=^|\s)#([A-Za-z]\w*)/g)) {
		out.push({ index: { byteStart: byte(m.index), byteEnd: byte(m.index + m[0].length) }, features: [{ $type: "app.bsky.richtext.facet#tag", tag: m[1] }] });
	}
	return out;
}

async function json(res, what) {
	const body = await res.json().catch(() => null);
	if (!res.ok) throw new Error(`${what}: ${res.status} ${JSON.stringify(body)}`);
	return body;
}

let bsky;
async function postBluesky(p) {
	if (!bsky) {
		const s = await json(await fetch("https://bsky.social/xrpc/com.atproto.server.createSession", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ identifier: ATP_IDENTIFIER, password: ATP_APP_PASSWORD })
		}), "Bluesky login");
		const pds = s.didDoc?.service?.find((x) => x.id === "#atproto_pds")?.serviceEndpoint || "https://bsky.social";
		bsky = { pds, did: s.did, auth: { Authorization: `Bearer ${s.accessJwt}` } };
	}
	const record = {
		$type: "app.bsky.feed.post",
		text: p.bluesky,
		facets: facets(p.bluesky),
		langs: ["en"],
		createdAt: new Date().toISOString(),
		// ponytail: link card without a thumbnail; add one via uploadBlob if text-only cards look thin
		...(p.url && { embed: { $type: "app.bsky.embed.external", external: { uri: p.url, title: p.title || "", description: "" } } })
	};
	const { uri } = await json(await fetch(`${bsky.pds}/xrpc/com.atproto.repo.createRecord`, {
		method: "POST",
		headers: { ...bsky.auth, "Content-Type": "application/json" },
		body: JSON.stringify({ repo: bsky.did, collection: "app.bsky.feed.post", record })
	}), "Bluesky post");
	return `https://bsky.app/profile/${bsky.did}/post/${uri.split("/").pop()}`;
}

const postMastodon = async (p) => (await json(await fetch(`${MASTODON_INSTANCE}/api/v1/statuses`, {
	method: "POST",
	headers: { Authorization: `Bearer ${MASTODON_TOKEN}`, "Content-Type": "application/json", "Idempotency-Key": p.key },
	body: JSON.stringify({ status: p.mastodon, visibility: "public", language: "en" })
}), "Mastodon post")).url;

// status.lol reuses the shorter Bluesky text; WordWrap reuses the Mastodon text.
const textFor = (p, net) => p[net] ?? (net === "statuslog" ? p.bluesky : p.mastodon);

async function omglol(url, key, payload, what) {
	const { response } = await json(await fetch(url, {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify(payload)
	}), what);
	return response;
}

// skip_mastodon_post / mastodon:false: beep.town already gets its own post.
const postStatuslog = async (p) => (await omglol(`https://api.omg.lol/address/${OMGLOL_USERNAME}/statuses/`, OMGLOL_KEY,
	{ emoji: p.emoji || "📣", content: textFor(p, "statuslog"), skip_mastodon_post: true }, "Statuslog post")).url;

const postWordwrap = async (p) => (await omglol(`https://wordwrap.lol/_/api/address/${OMGLOL_USERNAME}/entries`, WORDWRAP_API_KEY,
	{ text: textFor(p, "wordwrap"), published: true, mastodon: false }, "Wordwrap post")).entry.url;

// Second value is the credential that has to be set for the network to post.
const networks = {
	mastodon: [postMastodon, MASTODON_TOKEN],
	bluesky: [postBluesky, ATP_APP_PASSWORD],
	statuslog: [postStatuslog, OMGLOL_KEY],
	wordwrap: [postWordwrap, WORDWRAP_API_KEY]
};
for (const [net, [, ready]] of Object.entries(networks)) if (!ready) console.warn(`${net}: credentials not set, skipping.`);

let failed = 0;
console.log(`${DRY_RUN ? "DRY RUN: " : ""}${queue.length} due entr${queue.length === 1 ? "y" : "ies"} at ${NOW.toISOString()}.`);

for (const p of queue) {
	state[p.key] ??= {};
	for (const [net, [post, ready]] of Object.entries(networks)) {
		if (state[p.key][net]) continue;
		if (DRY_RUN) {
			console.log(`Would post ${p.key} to ${net}:\n${textFor(p, net)}\n`);
			continue;
		}
		if (!ready) continue;
		try {
			state[p.key][net] = await post(p);
			console.log(`Posted ${p.key} to ${net}: ${state[p.key][net]}`);
			await writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
		} catch (error) {
			failed++;
			console.error(`Failed ${p.key} on ${net}: ${error.message}`);
		}
	}
	if (!Object.keys(state[p.key]).length) delete state[p.key];
}

if (failed) process.exit(1);
