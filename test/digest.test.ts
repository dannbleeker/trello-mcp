// Daily digest tests: renderer zones/bucketing/escaping, the DST-proof
// send-window guard, KV dedupe + retry semantics, and the Resend call.
// globalThis.fetch is mocked — no real Trello or Resend calls.

import { afterEach, describe, expect, it, vi } from "vitest";
import { renderDigest } from "../src/digest/render";
import {
	hourInTz,
	isDigestPaused,
	localDateInTz,
	noteManualSend,
	readPrevSnapshot,
	runScheduledDigest,
	sendDigestEmail,
	type DigestEnv,
} from "../src/digest/scheduler";
import type { TrelloCard } from "../src/trello/client";
import type { SnoozedCard } from "../src/trello/tools";
import { BOARD_ALIASES, LIST_ALIASES } from "../src/trello/constants";

const BOARD_ID = BOARD_ALIASES["dann-to-do"];

function card(overrides: Partial<TrelloCard> = {}): TrelloCard {
	return {
		closed: false,
		dateLastActivity: "2026-07-01T00:00:00.000Z",
		desc: "",
		due: null,
		dueComplete: false,
		dueReminder: null,
		id: "c1",
		idBoard: BOARD_ID,
		idList: LIST_ALIASES["@computer"],
		idMembers: [],
		labels: [],
		name: "Test card",
		start: null,
		url: "https://trello.com/c/x",
		...overrides,
	};
}

// Mid-day CEST: local day is 2026-07-10, whose start is 2026-07-09T22:00Z.
const NOW_SUMMER = Date.parse("2026-07-10T10:00:00Z");

describe("renderDigest", () => {
	it("subject is the fixed 'Todays Actions'", () => {
		expect(renderDigest([], NOW_SUMMER).subject).toBe("Todays Actions");
	});

	it("renders every zone and the dashboard link", () => {
		const { html } = renderDigest([card({ name: "Fix the boiler", idList: LIST_ALIASES["@home"] })], NOW_SUMMER);
		for (const expected of ["@Computer", "@Home", "@Phone", "@Errands", "@Lene", "Waiting for…", "Inbox — clarify", "Rolling big rocks", "todo.bleeker-pedersen.dk", "Fix the boiler"]) {
			expect(html).toContain(expected);
		}
	});

	it("escapes card names and drops non-http(s) links", () => {
		const { html } = renderDigest(
			[card({ name: '<script>alert("x")</script>', url: "javascript:alert(1)" })],
			NOW_SUMMER,
		);
		expect(html).not.toContain("<script>alert");
		expect(html).toContain("&lt;script&gt;");
		expect(html).not.toContain("javascript:");
	});

	it("buckets overdue vs due-today around the LOCAL (Copenhagen) midnight, not UTC", () => {
		const { html } = renderDigest(
			[
				card({ id: "o1", name: "OverdueCard", due: "2026-07-09T21:59:00.000Z" }), // 23:59 local July 9
				card({ id: "t1", name: "EarlyTodayCard", due: "2026-07-09T22:30:00.000Z" }), // 00:30 local July 10
				card({ id: "t2", name: "LateTodayCard", due: "2026-07-10T21:00:00.000Z" }), // 23:00 local July 10
				card({ id: "f1", name: "TomorrowCard", due: "2026-07-10T22:00:00.000Z" }), // 00:00 local July 11
			],
			NOW_SUMMER,
		);
		expect(html).toContain("Overdue (1)");
		expect(html).toContain("Due today (2)");
		// "Next actions" also appears in the health bar; anchor on the due
		// section's own heading and the context-zone subtitle instead.
		const dueSection = html.slice(html.indexOf("Overdue ("), html.indexOf("by context"));
		expect(dueSection).toContain("OverdueCard");
		expect(dueSection).toContain("EarlyTodayCard");
		expect(dueSection).toContain("LateTodayCard");
		expect(dueSection).not.toContain("TomorrowCard");
	});

	it("excludes dueComplete, closed, divider, and non-actionable-list cards from the due section", () => {
		const { html } = renderDigest(
			[
				card({ name: "DoneAlready", due: "2026-07-01T10:00:00.000Z", dueComplete: true }),
				card({ name: "ClosedCard", due: "2026-07-01T10:00:00.000Z", closed: true }),
				card({ name: "----", due: "2026-07-01T10:00:00.000Z" }),
				card({ name: "InDoneList", due: "2026-07-01T10:00:00.000Z", idList: LIST_ALIASES.done }),
			],
			NOW_SUMMER,
		);
		expect(html).not.toContain("Overdue (");
		expect(html).not.toContain("Due today (");
	});

	it("marks a context over its WIP limit", () => {
		const cards = Array.from({ length: 8 }, (_, i) => card({ id: `c${i}`, name: `Card ${i}` }));
		const { html } = renderDigest(cards, NOW_SUMMER);
		expect(html).toContain("8/7");
		expect(html).toContain("+1 over"); // how far over, not just that it is over
	});
});

describe("digest scheduler time helpers", () => {
	it("hourInTz handles CEST, CET, and both DST transition days", () => {
		expect(hourInTz(Date.parse("2026-07-10T02:00:00Z"))).toBe(4); // summer UTC+2
		expect(hourInTz(Date.parse("2026-01-15T02:00:00Z"))).toBe(3); // winter UTC+1
		expect(hourInTz(Date.parse("2026-03-29T02:30:00Z"))).toBe(4); // spring-forward day, post-01:00Z switch
		expect(hourInTz(Date.parse("2026-10-25T02:30:00Z"))).toBe(3); // fall-back day, post-01:00Z switch
	});

	it("localDateInTz uses the Copenhagen calendar day", () => {
		// 23:30Z on July 9 is already July 10 in Copenhagen.
		expect(localDateInTz(Date.parse("2026-07-09T23:30:00Z"))).toBe("2026-07-10");
	});
});

describe("runScheduledDigest", () => {
	function makeEnv(overrides: Partial<DigestEnv> = {}): DigestEnv & { kvStore: Map<string, string> } {
		const kvStore = new Map<string, string>();
		return {
			DIGEST_FROM: "Todays Actions <todo@bleeker-pedersen.dk>",
			DIGEST_TO: "dann@bleeker-pedersen.dk",
			kvStore,
			OAUTH_KV: {
				get: async (k: string) => kvStore.get(k) ?? null,
				put: async (k: string, v: string) => {
					kvStore.set(k, v);
				},
			} as unknown as KVNamespace,
			RESEND_API_KEY: "re_test_key",
			TRELLO_KEY: "k",
			TRELLO_TOKEN: "t",
			...overrides,
		};
	}

	function mockUpstreams(resendStatus = 200) {
		return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = new URL(typeof input === "string" ? input : (input as Request).url);
			if (url.hostname === "api.trello.com") {
				return new Response(JSON.stringify([card()]), {
					headers: { "Content-Type": "application/json" },
					status: 200,
				});
			}
			if (url.hostname === "api.resend.com") {
				return new Response(JSON.stringify({ id: "email_1" }), {
					headers: { "Content-Type": "application/json" },
					status: resendStatus,
				});
			}
			throw new Error(`Unexpected fetch in test: ${url.href}`);
		});
	}

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("summer: the 02:00 UTC firing (04:00 local) sends and sets the per-day flag", async () => {
		const env = makeEnv();
		const fetchSpy = mockUpstreams();
		const result = await runScheduledDigest(env, Date.parse("2026-07-10T02:00:00Z"));
		expect(result).toBe("sent");
		expect(env.kvStore.has("digest:sent:2026-07-10")).toBe(true);
		const resendCall = fetchSpy.mock.calls.find(([u]) => String(u).includes("resend"));
		const body = JSON.parse((resendCall![1] as RequestInit).body as string);
		expect(body.subject).toBe("Todays Actions");
		expect(body.to).toEqual(["dann@bleeker-pedersen.dk"]);
	});

	it("winter: the 02:00 UTC firing (03:00 local) is outside the window; 03:00 UTC (04:00 local) sends", async () => {
		const env = makeEnv();
		mockUpstreams();
		expect(await runScheduledDigest(env, Date.parse("2026-01-15T02:00:00Z"))).toBe("skipped-outside-window");
		expect(await runScheduledDigest(env, Date.parse("2026-01-15T03:00:00Z"))).toBe("sent");
	});

	it("a later firing on the same local day is deduped by the KV flag", async () => {
		const env = makeEnv();
		mockUpstreams();
		expect(await runScheduledDigest(env, Date.parse("2026-07-10T02:00:00Z"))).toBe("sent");
		expect(await runScheduledDigest(env, Date.parse("2026-07-10T03:00:00Z"))).toBe("skipped-already-sent");
	});

	it("a failed send leaves the flag unset so the next slot retries — and the retry succeeds", async () => {
		const env = makeEnv();
		const spy = mockUpstreams(500); // Resend down at 04:00 local
		expect(await runScheduledDigest(env, Date.parse("2026-07-10T02:00:00Z"))).toBe("failed");
		expect(env.kvStore.size).toBe(0);
		spy.mockRestore();
		mockUpstreams(200); // recovered by the 05:00-local slot
		expect(await runScheduledDigest(env, Date.parse("2026-07-10T03:00:00Z"))).toBe("sent");
	});

	it("missing RESEND_API_KEY fails soft (no throw, no flag)", async () => {
		const env = makeEnv({ RESEND_API_KEY: undefined });
		mockUpstreams();
		expect(await runScheduledDigest(env, Date.parse("2026-07-10T02:00:00Z"))).toBe("failed");
		expect(env.kvStore.size).toBe(0);
	});
});

describe("sendDigestEmail", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("throws with a status-only (opaque) message on Resend failure", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = new URL(typeof input === "string" ? input : (input as Request).url);
			if (url.hostname === "api.trello.com") {
				return new Response("[]", { headers: { "Content-Type": "application/json" }, status: 200 });
			}
			return new Response("secret resend internals", { status: 422 });
		});
		await expect(
			sendDigestEmail({ RESEND_API_KEY: "re_x", TRELLO_KEY: "k", TRELLO_TOKEN: "t" }, NOW_SUMMER),
		).rejects.toThrow(/HTTP 422/);
	});
});

describe("v1.14.1 bug-hunt regressions", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("render: inbox column count goes orange (over style) whenever the inbox is non-empty", () => {
		const { html } = renderDigest([card({ idList: LIST_ALIASES.inbox, name: "ClarifyMe" })], NOW_SUMMER);
		const inboxCol = html.slice(html.indexOf("Inbox — clarify"), html.indexOf("Rolling big rocks"));
		expect(inboxCol).toContain("background:#ED8936"); // the over-badge background, matching the dashboard
	});

	it("render: includes the 'Cards per list' overview panel (full-replica parity)", () => {
		const { html } = renderDigest([], NOW_SUMMER);
		expect(html).toContain("Cards per list");
	});

	it("render: strips zero-width characters from desc snippets like the dashboard", () => {
		const { html } = renderDigest([card({ desc: "​‌hello‍ world﻿" })], NOW_SUMMER);
		expect(html).toContain("hello world");
		expect(html).not.toContain("​");
	});

	it("render: long-overdue due dates carry their year; same-year dates do not", () => {
		const { html } = renderDigest(
			[
				card({ id: "old", name: "AncientCard", due: "2024-07-15T10:00:00.000Z" }),
				card({ id: "new", name: "RecentCard", due: "2026-07-09T10:00:00.000Z" }),
			],
			NOW_SUMMER,
		);
		const dueSection = html.slice(html.indexOf("Overdue ("), html.indexOf("by context"));
		expect(dueSection).toMatch(/AncientCard[\s\S]*?15 Jul 2024/);
		expect(dueSection).toMatch(/RecentCard[\s\S]*?Due: 9 Jul, \d\d:\d\d/); // no year
	});

	it("scheduler: a KV flag-write failure after a successful send still returns 'sent' (no throw, no guaranteed dup)", async () => {
		const env = {
			OAUTH_KV: {
				get: async () => null,
				put: async () => {
					throw new Error("KV transient failure");
				},
			} as unknown as KVNamespace,
			RESEND_API_KEY: "re_test_key",
			TRELLO_KEY: "k",
			TRELLO_TOKEN: "t",
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = new URL(typeof input === "string" ? input : (input as Request).url);
			const body = url.hostname === "api.trello.com" ? "[]" : JSON.stringify({ id: "e1" });
			return new Response(body, { headers: { "Content-Type": "application/json" }, status: 200 });
		});
		await expect(runScheduledDigest(env, Date.parse("2026-07-10T02:00:00Z"))).resolves.toBe("sent");
	});

	it("noteManualSend: sets the sent flag inside the 04-06 window, not outside it", async () => {
		const store = new Map<string, string>();
		const env = {
			OAUTH_KV: {
				get: async (k: string) => store.get(k) ?? null,
				put: async (k: string, v: string) => {
					store.set(k, v);
				},
			} as unknown as KVNamespace,
			TRELLO_KEY: "k",
			TRELLO_TOKEN: "t",
		};
		await noteManualSend(env, Date.parse("2026-07-10T12:00:00Z")); // 14:00 local
		expect(store.size).toBe(0);
		await noteManualSend(env, Date.parse("2026-07-10T02:30:00Z")); // 04:30 local
		expect(store.has("digest:sent:2026-07-10")).toBe(true);
	});
});

describe("v1.16.0 additions", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function hcMock(resendStatus = 200) {
		const pinged: string[] = [];
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = new URL(typeof input === "string" ? input : (input as Request).url);
			if (url.hostname === "hc-ping.example") {
				pinged.push(url.href);
				return new Response("OK", { status: 200 });
			}
			const body = url.hostname === "api.trello.com" ? "[]" : JSON.stringify({ id: "e1" });
			return new Response(body, {
				headers: { "Content-Type": "application/json" },
				status: url.hostname === "api.resend.com" ? resendStatus : 200,
			});
		});
		return { pinged, spy };
	}

	function hcEnv(): DigestEnv {
		const store = new Map<string, string>();
		return {
			HEARTBEAT_URL: "https://hc-ping.example/digest",
			OAUTH_KV: {
				get: async (k: string) => store.get(k) ?? null,
				put: async (k: string, v: string) => {
					store.set(k, v);
				},
			} as unknown as KVNamespace,
			RESEND_API_KEY: "re_x",
			TRELLO_KEY: "k",
			TRELLO_TOKEN: "t",
		};
	}

	it("heartbeat: pinged after a successful cron send", async () => {
		const { pinged } = hcMock();
		expect(await runScheduledDigest(hcEnv(), Date.parse("2026-07-10T02:00:00Z"))).toBe("sent");
		expect(pinged).toHaveLength(1);
	});

	it("heartbeat: NOT pinged when the send fails", async () => {
		const { pinged } = hcMock(500);
		expect(await runScheduledDigest(hcEnv(), Date.parse("2026-07-10T02:00:00Z"))).toBe("failed");
		expect(pinged).toHaveLength(0);
	});

	it("paused: nothing is sent, no flag is written, and the heartbeat is still pinged", async () => {
		const { pinged, spy } = hcMock();
		const env = { ...hcEnv(), DIGEST_PAUSED: "true" };
		const put = vi.spyOn(env.OAUTH_KV, "put");
		expect(await runScheduledDigest(env, Date.parse("2026-07-10T02:00:00Z"))).toBe("skipped-paused");
		expect(pinged).toHaveLength(1);
		expect(spy.mock.calls.filter(([u]) => !String(u).includes("hc-ping.example"))).toHaveLength(0);
		expect(put).not.toHaveBeenCalled();
	});

	it("paused: a firing outside the window still reports the window, and pings nothing", async () => {
		const { pinged } = hcMock();
		const env = { ...hcEnv(), DIGEST_PAUSED: "true" };
		expect(await runScheduledDigest(env, Date.parse("2026-01-15T02:00:00Z"))).toBe("skipped-outside-window");
		expect(pinged).toHaveLength(0);
	});

	it("paused: only \"true\" pauses; \"false\", empty and unset all send", async () => {
		expect(isDigestPaused({ DIGEST_PAUSED: "true" })).toBe(true);
		expect(isDigestPaused({ DIGEST_PAUSED: " TRUE " })).toBe(true);
		expect(isDigestPaused({ DIGEST_PAUSED: "false" })).toBe(false);
		expect(isDigestPaused({ DIGEST_PAUSED: "" })).toBe(false);
		expect(isDigestPaused({})).toBe(false);
		hcMock();
		const env = { ...hcEnv(), DIGEST_PAUSED: "false" };
		expect(await runScheduledDigest(env, Date.parse("2026-07-10T02:00:00Z"))).toBe("sent");
	});

	it("paused: the manual send still goes out", async () => {
		const { spy } = hcMock();
		const env = { ...hcEnv(), DIGEST_PAUSED: "true" };
		await sendDigestEmail(env, Date.parse("2026-07-10T10:00:00Z"));
		expect(spy.mock.calls.some(([u]) => String(u).includes("api.resend.com"))).toBe(true);
	});

	it("Friday digest includes the weekly-review section with stale waiting items; other days omit it", () => {
		// 2026-07-10 is a Friday (Copenhagen). Stale = untouched 7+ days.
		const friday = Date.parse("2026-07-10T10:00:00Z");
		const saturday = Date.parse("2026-07-11T10:00:00Z");
		const cards = [
			card({ id: "w1", name: "StaleWaiting", idList: LIST_ALIASES.waiting, dateLastActivity: "2026-06-20T00:00:00.000Z" }),
			card({ id: "w2", name: "FreshWaiting", idList: LIST_ALIASES.waiting, dateLastActivity: "2026-07-09T00:00:00.000Z" }),
		];
		const fri = renderDigest(cards, friday).html;
		expect(fri).toContain("Weekly review");
		const section = fri.slice(fri.indexOf("Weekly review"), fri.indexOf("Cards per list"));
		expect(section).toContain("StaleWaiting");
		expect(section).not.toContain("FreshWaiting");
		expect(section).toContain("Could-do (Personal)");
		expect(renderDigest(cards, saturday).html).not.toContain("Weekly review");
	});

	it("the Friday horizons cover every Could-do list, SSF included", () => {
		// SSF became its own sphere — own label, own Could-do list — but the
		// horizons listed only Personal / BESTSELLER / DBP Invest, so cards
		// parked there were invisible on the one day Dann reviews horizons.
		const friday = Date.parse("2026-07-10T10:00:00Z");
		const html = renderDigest(
			[card({ id: "s1", name: "RekrutteringProject", idList: LIST_ALIASES["could-ssf"] })],
			friday,
		).html;
		const section = html.slice(html.indexOf("Weekly review"), html.indexOf("Cards per list"));
		for (const h of ["Could-do (Personal)", "Could-do (BESTSELLER)", "Could-do (DBP Invest)", "Could-do (SSF)", "Someday maybe"]) {
			expect(section).toContain(h);
		}
		// and the SSF horizon counts its card rather than reading zero
		expect(/Could-do \(SSF\)<\/b> 1/.test(section)).toBe(true);
	});
});

describe("v1.19.3 — every label on a card renders", () => {
	/** Badge text between the pill's own tags, in render order. */
	function badgeTexts(html: string): string[] {
		const card = html.slice(html.indexOf("LabelCard"));
		return [...card.matchAll(/<span style="display:inline-block;[^"]*">([^<]*)<\/span>/g)].map((m) => m[1]);
	}

	it("renders ALL of a card's labels, not just the three hardcoded names", () => {
		// The bug: badgesHtml() tested for exactly BESTSELLER / DBP Invest /
		// Please Clarify and Organize, so a card carrying anything else showed
		// one badge (or none) while Trello showed several.
		const { html } = renderDigest(
			[
				card({
					name: "LabelCard",
					labels: [
						{ color: "black", id: "l1", name: "BESTSELLER" },
						{ color: "green", id: "l2", name: "SSF" },
						{ color: "purple", id: "l3", name: "Frontline Tech" },
					],
				}),
			],
			NOW_SUMMER,
		);
		expect(badgeTexts(html)).toEqual(["BESTSELLER", "SSF", "Frontline Tech"]);
	});

	it("colours an unknown label from its Trello hue", () => {
		const { html } = renderDigest(
			[card({ name: "LabelCard", labels: [{ color: "green", id: "l1", name: "SSF" }] })],
			NOW_SUMMER,
		);
		expect(html).toContain("background:#4bce97;color:#164b35;");
	});

	it("collapses the _light / _dark palette variants onto their base hue", () => {
		const { html } = renderDigest(
			[
				card({
					name: "LabelCard",
					labels: [
						{ color: "green_dark", id: "l1", name: "Dark" },
						{ color: "green_light", id: "l2", name: "Light" },
					],
				}),
			],
			NOW_SUMMER,
		);
		expect(html.match(/background:#4bce97;/g)).toHaveLength(2);
	});

	it("falls back to a neutral pill for a colourless or unrecognised label", () => {
		const { html } = renderDigest(
			[
				card({
					name: "LabelCard",
					labels: [
						{ color: "", id: "l1", name: "NoColour" },
						{ color: "chartreuse", id: "l2", name: "NotAPaletteHue" },
					],
				}),
			],
			NOW_SUMMER,
		);
		expect(html.match(/background:#dcdfe4;/g)).toHaveLength(2);
		expect(badgeTexts(html)).toEqual(["NoColour", "NotAPaletteHue"]);
	});

	it("keeps the hand-tuned look and short name for the three original labels", () => {
		const { html } = renderDigest(
			[
				card({
					name: "LabelCard",
					labels: [
						{ color: "black", id: "l1", name: "BESTSELLER" },
						{ color: "blue", id: "l2", name: "DBP Invest" },
						{ color: "red", id: "l3", name: "Please Clarify and Organize" },
					],
				}),
			],
			NOW_SUMMER,
		);
		expect(badgeTexts(html)).toEqual(["BESTSELLER", "DBP Invest", "clarify"]);
		expect(html).toContain("background:#00254C;color:#ffffff;");
		expect(html).toContain("background:#2B6CB0;color:#ffffff;");
		expect(html).toContain("background:#FDEBDC;color:#00254C;");
	});

	it("renders a colour-only label rather than dropping it", () => {
		const { html } = renderDigest(
			[card({ name: "LabelCard", labels: [{ color: "sky", id: "l1", name: "" }] })],
			NOW_SUMMER,
		);
		expect(html).toContain("background:#6cc3e0;color:#164555;");
		expect(badgeTexts(html)).toEqual(["&middot;"]);
	});

	it("escapes a label name", () => {
		const { html } = renderDigest(
			[card({ name: "LabelCard", labels: [{ color: "red", id: "l1", name: '<img src=x onerror="alert(1)">' }] })],
			NOW_SUMMER,
		);
		expect(html).not.toContain("<img src=x");
		expect(html).toContain("&lt;img src=x");
	});
});

describe("v1.26.0 — SSF restyle and new sections", () => {
	function snoozed(overrides: Partial<SnoozedCard>): SnoozedCard {
		return {
			homeListAlias: "@computer",
			homeListId: LIST_ALIASES["@computer"],
			id: "s1",
			name: "Snoozed thing",
			overdueWake: false,
			url: "https://trello.com/c/s",
			wakeUp: "2026-07-10T16:00:00.000Z",
			...overrides,
		};
	}

	it("says how far over the WIP limit a context is, in the pill, the count and the tile", () => {
		const cards = Array.from({ length: 12 }, (_, i) => card({ id: `c${i}`, name: `Card ${i}` }));
		const { html } = renderDigest(cards, NOW_SUMMER);
		expect(html).toContain("12/7 · +5 over"); // pill
		expect(html).toContain("12/7 · +5<"); // column count
		expect(html).toContain("@Computer · +5 over"); // overview tile
	});

	it("does not mention an overflow when the context is within its limit", () => {
		const { html } = renderDigest([card()], NOW_SUMMER);
		expect(html).not.toContain("over</span>");
	});

	it("lists snoozed Waiting-for items under the Waiting-for column", () => {
		const { html } = renderDigest([], NOW_SUMMER, undefined, [
			snoozed({
				homeListAlias: "waiting",
				homeListId: LIST_ALIASES.waiting,
				name: "ChaseTheSupplier",
				wakeUp: "2026-07-14T08:00:00.000Z",
			}),
			snoozed({ name: "NotWaiting" }),
		]);
		const waiting = html.slice(html.indexOf("Waiting for…</span>"), html.indexOf("Inbox — clarify"));
		expect(waiting).toContain("Snoozed · 1");
		expect(waiting).toContain("ChaseTheSupplier");
		expect(waiting).toContain("waiting, wakes 14 Jul");
		expect(waiting).not.toContain("NotWaiting");
	});

	it("names empty context lists in one line instead of rendering a column for each", () => {
		const { html } = renderDigest([card()], NOW_SUMMER);
		expect(html).toContain("Empty lists: @Home, @Phone, @Errands, @Lene");
		const next = html.slice(html.indexOf("Next actions</div>") === -1 ? 0 : html.indexOf(">Next actions<"));
		expect(next).not.toMatch(/font-weight:600;font-size:13\.5px;color:#00254C;">@Home/);
	});

	it("links every 'Cards per list' tile to its list on the dashboard", () => {
		const { html } = renderDigest([card()], NOW_SUMMER);
		for (const key of ["computer", "home", "phone", "errands", "lene", "waiting", "inbox"]) {
			expect(html).toContain(`href="https://todo.bleeker-pedersen.dk/dashboard#list-${key}"`);
		}
	});

	it("returns the five health figures as a snapshot", () => {
		const { snapshot } = renderDigest(
			[card(), card({ id: "w", idList: LIST_ALIASES.waiting }), card({ id: "i", idList: LIST_ALIASES.inbox })],
			NOW_SUMMER,
			undefined,
			[snoozed({})],
		);
		expect(snapshot).toEqual({ inbox: 1, next: 1, rocks: 0, snoozed: 1, waiting: 1 });
	});

	it("shows the change since the previous snapshot under each figure", () => {
		const cards = [card(), card({ id: "c2" }), card({ id: "i", idList: LIST_ALIASES.inbox })];
		const prev = { inbox: 0, next: 3, rocks: 0, snoozed: 0, waiting: 0 };
		const { html } = renderDigest(cards, NOW_SUMMER, undefined, [], [], prev);
		expect(html).toContain(">+1<"); // inbox 0 → 1
		expect(html).toContain(">−1<"); // next actions 3 → 2
		expect(html).toContain(">±0<"); // unchanged
		expect(html).toContain("change since the last digest");
	});

	it("shows no change figures without a previous snapshot", () => {
		const { html } = renderDigest([card()], NOW_SUMMER);
		expect(html).not.toContain("change since the last digest");
		expect(html).not.toContain(">±0<");
	});

	it("an overdue wake is a warning, not a routine card", () => {
		const { html } = renderDigest([], NOW_SUMMER, undefined, [
			snoozed({
				homeListAlias: "done",
				homeListId: LIST_ALIASES.done,
				name: "StuckWake",
				overdueWake: true,
				wakeUp: "2026-06-25T08:00:00.000Z",
			}),
		]);
		expect(html).toContain("Wake did not fire:");
		expect(html).toContain("was due 25 Jun (15 days ago)");
		expect(html).toContain("has not returned to Done-do");
	});
});

describe("digest health snapshots", () => {
	function kvEnv(): { store: Map<string, string>; env: { OAUTH_KV: KVNamespace } } {
		const store = new Map<string, string>();
		return {
			env: {
				OAUTH_KV: {
					get: async (k: string) => store.get(k) ?? null,
					put: async (k: string, v: string) => {
						store.set(k, v);
					},
				} as unknown as KVNamespace,
			},
			store,
		};
	}

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("reads yesterday's snapshot, by local date", async () => {
		const { env, store } = kvEnv();
		store.set("digest:snapshot:2026-07-09", JSON.stringify({ inbox: 2, next: 9, rocks: 6, snoozed: 4, waiting: 1 }));
		expect(await readPrevSnapshot(env, NOW_SUMMER)).toEqual({ inbox: 2, next: 9, rocks: 6, snoozed: 4, waiting: 1 });
	});

	it("returns null when there is none, when it is malformed, or when KV is absent", async () => {
		const { env, store } = kvEnv();
		expect(await readPrevSnapshot(env, NOW_SUMMER)).toBeNull();
		store.set("digest:snapshot:2026-07-09", "{not json");
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		expect(await readPrevSnapshot(env, NOW_SUMMER)).toBeNull();
		store.set("digest:snapshot:2026-07-09", JSON.stringify({ inbox: "two" }));
		expect(await readPrevSnapshot(env, NOW_SUMMER)).toBeNull();
		expect(await readPrevSnapshot({}, NOW_SUMMER)).toBeNull();
	});

	it("a successful send stores today's snapshot; a failed send does not", async () => {
		const { env, store } = kvEnv();
		const upstream = (resendStatus: number) =>
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const url = new URL(typeof input === "string" ? input : (input as Request).url);
				if (url.hostname === "api.trello.com") {
					return new Response(JSON.stringify([card()]), { headers: { "Content-Type": "application/json" }, status: 200 });
				}
				return new Response("{}", { status: resendStatus });
			});
		const send = { ...env, RESEND_API_KEY: "re_x", TRELLO_KEY: "k", TRELLO_TOKEN: "t" };

		upstream(500);
		await expect(sendDigestEmail(send, NOW_SUMMER)).rejects.toThrow();
		expect(store.size).toBe(0);

		vi.restoreAllMocks();
		upstream(200);
		await sendDigestEmail(send, NOW_SUMMER);
		expect(JSON.parse(store.get("digest:snapshot:2026-07-10") as string)).toMatchObject({ next: 1 });
	});
});
