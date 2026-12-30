import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { appendFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "../src/server/recorder";
import { currentRates, emptyUsage, rateStamp, readCostState, readUsage } from "../src/server/usage";
import { dollars, effortName, pricingGap, usageCost } from "../src/client/lib/format";
import type { UsageSummary } from "../src/shared/types";
import { removeTestDirectory } from "./helpers";

function record(id: string, extra: Record<string, unknown> = {}) {
  return {
    type: "assistant", uuid: `uuid-${id}`, sessionId: "session-a", requestId: `request-${id}`,
    cwd: "C:\\work\\orbit", timestamp: "2026-09-20T12:00:00Z",
    message: { id: `msg-${id}`, role: "assistant", model: "claude-sonnet-4-5-20250929", content: `Response ${id}`,
      usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 400 } },
    ...extra,
  };
}

function sample(model: string, usage: Record<string, unknown>, extra = {}) {
  return readUsage(record("sample", { message: { model, usage }, ...extra }), "source", "event");
}

/** A recorded request with its own `usage`, and other `message` fields such as `model` or `stop_reason`. */
function request(id: string, usage: Record<string, unknown>, message: Record<string, unknown> = {}) {
  const entry = record(id);
  return { ...entry, message: { ...entry.message, usage, ...message } };
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "blackbox-usage-"));
  const data = join(root, "claude"), project = join(data, "projects", "test"), state = join(root, "state");
  await mkdir(project, { recursive: true });
  let recorder: Recorder | undefined;
  cleanup.push(async () => { await recorder?.close(); await removeTestDirectory(root); });
  return {
    project, state, data,
    write: async (name: string, records: unknown[]) => {
      const file = join(project, `${name}.jsonl`);
      await writeFile(file, records.map(value => JSON.stringify(value)).join("\n") + "\n");
      return file;
    },
    open: async () => recorder = await Recorder.open(data, state),
  };
}

describe("usage extraction and pricing", () => {
  test("retains explicit effort and normalizes model identities without inferring effort", () => {
    const original = record("effort");
    for (const entry of [
      { ...original, effort: " HIGH " },
      { ...original, message: { ...original.message, effort: "high" } },
      { ...original, output_config: { effort: "high" } },
      { ...original, message: { ...original.message, output_config: { effort: "high" } } },
    ]) {
      expect(readUsage(entry, "source", "event")).toMatchObject({ model: "claude-sonnet-4-5", effort: "high" });
      expect(readUsage(entry, "source", "event")?.cost).toBe(readUsage(original, "source", "event")?.cost);
    }
    expect(sample("claude-opus-4-5", { output_tokens: 50000, speed: "fast" }, { thinking: { budget_tokens: 10000 } })?.effort).toBeNull();
    expect(sample("claude-opus-4-5", { input_tokens: 3 }, { effort: { level: "high" } })?.effort).toBeNull();
    expect(sample("claude-opus-4-5", { input_tokens: 3 }, { effort: " ", output_config: { effort: "max" } })?.effort).toBe("max");
    expect(effortName(null)).toBe("Not recorded");
    expect(effortName("xhigh")).toBe("Extra high");
    expect(effortName("future-effort")).toBe("future-effort");
  });

  test("prices input, output and both cache durations without double counting writes", () => {
    const usage = sample("claude-sonnet-4-5", {
      input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 400,
      cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
    })!;
    expect(usage.cacheCreation).toBe(300);
    expect(usage.cost).toBeCloseTo(0.007695, 9);
    expect(usage.recorded).toBe(false);
    expect(sample("claude-sonnet-4-5", { cache_creation: { ephemeral_1h_input_tokens: 200 } })?.cacheCreation).toBe(200);
  });

  test("prefers recorded costs including zero, preserves unknown-model tokens", () => {
    expect(sample("unknown-model", { input_tokens: 123 }, { costUSD: 0.75 })?.cost).toBe(0.75);
    expect(sample("claude-opus-4-5", { input_tokens: 123 }, { costUSD: 0 })?.cost).toBe(0);
    expect(sample("unknown-model", { input_tokens: 123 })).toMatchObject({ input: 123, cost: null, recorded: false });
    expect(sample("__proto__", { input_tokens: 123 })?.cost).toBeNull();
    expect(sample("claude-sonnet-future", { output_tokens: 25 })?.cost).toBeNull();
  });

  test("handles known aliases and rejects missing, synthetic and invalid usage", () => {
    for (const model of ["claude-sonnet-4-5-20250929", "claude-sonnet-4-5[1m]", "us.anthropic.claude-sonnet-4-5-20250929-v1:0"]) {
      expect(sample(model, { input_tokens: 1000 })?.cost).toBe(0.003);
    }
    expect(sample("claude-sonnet-4-5", {})).toBeNull();
    expect(sample("<synthetic>", { output_tokens: 5 })).toBeNull();
    expect(sample("claude-sonnet-4-5", { input_tokens: -1, output_tokens: "100" })).toBeNull();
    expect(sample("claude-sonnet-4-5", { input_tokens: Infinity, output_tokens: 5 })).toMatchObject({ input: 0, output: 5 });
    expect(sample("claude-sonnet-4-5", { input_tokens: 5 }, { type: "user" })).toBeNull();
  });

  test("accounts for legacy long context, fast mode and US inference when recorded", () => {
    expect(sample("claude-sonnet-4-5", { input_tokens: 200001, output_tokens: 100 })?.cost).toBeCloseTo(1.202256, 9);
    expect(sample("claude-sonnet-4-5", { input_tokens: 1, cache_read_input_tokens: 200000 })?.cost).toBeCloseTo(0.120006, 9);
    expect(sample("claude-sonnet-4-6", { input_tokens: 200001 })?.cost).toBeCloseTo(0.600003, 9);
    expect(sample("claude-opus-5", { input_tokens: 1000, speed: "fast" })?.cost).toBe(0.01);
    expect(sample("claude-sonnet-4-5", { input_tokens: 1000, speed: "fast" })?.cost).toBeNull();
    expect(sample("claude-opus-5", { input_tokens: 1000, inference_geo: "us" })?.cost).toBeCloseTo(0.0055, 9);
  });

  test("prices current models, Haiku 5.5 prompt-length tiers and gateway model names", () => {
    expect(sample("claude-sonnet-5-5", { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 1000 })?.cost).toBeCloseTo(0.0031, 9);
    expect(sample("claude-haiku-5-5", { input_tokens: 100000, output_tokens: 1000 })?.cost).toBeCloseTo(0.0105, 9);
    expect(sample("claude-haiku-5-5", { input_tokens: 1, cache_read_input_tokens: 100000, output_tokens: 1000 })?.cost).toBeCloseTo(0.0075005, 9);
    expect(sample("claude-haiku-5-5", { input_tokens: 1, cache_read_input_tokens: 100000, output_tokens: 1000, inference_geo: "us" })?.cost).toBeCloseTo(0.00825055, 9);
    expect(sample("anthropic/claude-fable-5.1", { input_tokens: 1000 })).toMatchObject({ model: "claude-fable-5-1", cost: 0.01 });
    expect(sample("anthropic/claude-opus-5.5", { input_tokens: 1000 })).toMatchObject({ model: "claude-opus-5-5", cost: 0.004 });
    for (const model of ["glm-4.6", "z-ai/glm-4.6", "gemini-2.5-pro"]) expect(sample(model, { input_tokens: 1000 })?.model).toBe(model);
  });

  test("separates models without rates from fast mode without a known rate and from no model", () => {
    expect(sample("future-model", { input_tokens: 10 })).toMatchObject({ cost: null, reason: "model" });
    expect(sample("", { input_tokens: 10 })).toMatchObject({ cost: null, reason: "unnamed" });
    expect(sample("claude-sonnet-4-5", { input_tokens: 10, speed: "fast" })).toMatchObject({ cost: null, reason: "fast" });
    expect(sample("future-model", { input_tokens: 10 }, { costUSD: 1 })).toMatchObject({ cost: 1, reason: null });
    expect(sample("claude-opus-5", { input_tokens: 10 })?.reason).toBeNull();
  });

  // Claude Code's tracker never reads `service_tier` and only copies `fallback_credit`. The API bills priority above
  // standard and batch below it, and decides what a credit covers, so the estimate leaves both out and says why.
  test("leaves requests on another service tier or with a fallback credit unpriced and states why", () => {
    const standard = sample("claude-opus-5", { input_tokens: 1000 })!;
    expect(standard.cost).toBeCloseTo(0.005, 12);
    for (const service_tier of ["priority", "batch", "flex"]) {
      expect(sample("claude-opus-5", { input_tokens: 1000, service_tier })).toMatchObject({ input: 1000, cost: null, recorded: false, reason: "tier" });
    }
    for (const fallback_credit of [{ grant: "synthetic" }, "synthetic", 0, false]) {
      expect(sample("claude-opus-5", { input_tokens: 1000, fallback_credit })).toMatchObject({ input: 1000, cost: null, reason: "credit" });
    }
    for (const fields of [{ service_tier: "standard" }, { service_tier: null }, { fallback_credit: null }, { service_tier: null, fallback_credit: null, speed: null, iterations: [] }]) {
      expect(sample("claude-opus-5", { input_tokens: 1000, ...fields })).toMatchObject({ cost: standard.cost, reason: null, rates: rateStamp("claude-opus-5") });
    }
    // A missing or unrated model outranks a credit, so it keeps its flag and its name in the note; a credit outranks a
    // tier, either outranks an advisor without rates, and a recorded cost outranks them all.
    expect(sample("future-model", { input_tokens: 1, service_tier: "priority", fallback_credit: {} })?.reason).toBe("model");
    expect(sample("", { input_tokens: 1, service_tier: "priority", fallback_credit: {} })?.reason).toBe("unnamed");
    expect(sample("claude-opus-5", { input_tokens: 1, service_tier: "priority", fallback_credit: {} })?.reason).toBe("credit");
    expect(sample("claude-opus-5", { input_tokens: 1, service_tier: "priority", iterations: [{ type: "advisor_message", model: "future-advisor", input_tokens: 1 }] })?.reason).toBe("tier");
    expect(sample("claude-opus-5", { input_tokens: 1, service_tier: "priority", fallback_credit: {} }, { costUSD: 0.5 })).toMatchObject({ cost: 0.5, recorded: true, reason: null });
    expect(sample("<synthetic>", { output_tokens: 5, service_tier: "priority", iterations: [{ type: "advisor_message", model: "claude-opus-5", output_tokens: 5 }] })).toBeNull();
  });

  // Claude Code prices the top-level usage at the request's model and adds each `advisor_message` iteration at its own
  // model's rates; the API leaves advisor tokens out of the top-level counts.
  test("adds advisor iterations' tokens and their cost at the advisor's own rates", () => {
    const top = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 400 };
    const advisor = { type: "advisor_message", model: "claude-opus-5-20260101", input_tokens: 500, output_tokens: 100, cache_creation_input_tokens: 50 };
    const advised = sample("claude-sonnet-4-5", { ...top, iterations: [{ type: "message", ...top }, advisor] })!;
    expect(advised).toMatchObject({ model: "claude-sonnet-4-5", input: 1500, output: 300, cacheCreation: 50, cacheRead: 400, recorded: false, reason: null });
    // Sonnet 4.5 at $3 and $15 with cache reads at a tenth of input, then Opus 5 at $5 and $25 with cache writes at
    // 1.25 times input.
    expect(advised.cost).toBeCloseTo((1000 * 3 + 200 * 15 + 400 * 0.3 + 500 * 5 + 100 * 25 + 50 * 6.25) / 1e6, 12);
    // Another model's rates priced part of it, so its stamp follows the whole table and stays current.
    expect(advised.rates).not.toBe(rateStamp("claude-sonnet-4-5"));
    expect(currentRates("claude-sonnet-4-5", advised.rates)).toBe(true);
    expect(currentRates("claude-sonnet-4-5", "earlier")).toBe(false);
    expect(sample("claude-sonnet-4-5", { ...top, iterations: [{ ...advisor, model: "claude-sonnet-4-5" }] })?.rates).toBe(rateStamp("claude-sonnet-4-5"));
    // An advisor without rates or without a model leaves the request unpriced, its tokens still counted; a request
    // whose own model has no rates says so first.
    for (const model of ["future-advisor", undefined]) {
      expect(sample("claude-sonnet-4-5", { ...top, iterations: [{ ...advisor, model }] })).toMatchObject({ input: 1500, output: 300, cost: null, reason: "iteration" });
    }
    expect(sample("future-model", { ...top, iterations: [{ ...advisor, model: "future-advisor" }] })?.reason).toBe("model");
    expect(sample("claude-sonnet-4-5", { ...top, iterations: [advisor] }, { costUSD: 0.02 })).toMatchObject({ input: 1500, cost: 0.02, recorded: true, reason: null });
    // An advisor is never priced at fast rates, so a model without one does not leave a fast request unpriced, and it
    // keeps its own 1-hour cache split.
    const fast = sample("claude-opus-5", { input_tokens: 1000, speed: "fast", iterations: [{ ...advisor, model: "claude-sonnet-4-5" }] })!;
    expect(fast.reason).toBeNull();
    expect(fast.cost).toBeCloseTo(1000 * 5 * 2 / 1e6 + (500 * 3 + 100 * 15 + 50 * 3.75) / 1e6, 12);
    const hourly = { ...advisor, input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100 } };
    expect(sample("claude-sonnet-4-5", { input_tokens: 0, iterations: [hourly] })?.cost).toBeCloseTo(100 * 10 / 1e6, 12);
    // The request's US inference applies to the advisor's share as well.
    expect(sample("claude-sonnet-4-5", { ...top, inference_geo: "us", iterations: [advisor] })?.cost).toBeCloseTo(advised.cost! * 1.1, 12);
  });

  // With a server-side fallback Claude Code prices the request from its `fallback_message` hops, each at its own model
  // from its four counts, and still adds its advisors. It files the top-level counts under the model that served the
  // request, and charges nothing for the last `fallback_message` when the reply still refused.
  test("prices a server-side fallback from its hops, the last one free after a refusal", () => {
    const hops = [
      { type: "fallback_message", model: "claude-opus-5", input_tokens: 2000, output_tokens: 10 },
      { type: "fallback_message", model: "claude-sonnet-4-5", input_tokens: 1000, output_tokens: 200 },
    ];
    const fallback = (stopReason: string, steps: unknown[] = hops, fields: Record<string, unknown> = {}, model = "claude-sonnet-4-5") =>
      readUsage(request("fallback", { input_tokens: 1200, output_tokens: 200, iterations: steps, ...fields }, { model, stop_reason: stopReason }), "source", "event")!;
    const opus = (2000 * 5 + 10 * 25) / 1e6, sonnet = (1000 * 3 + 200 * 15) / 1e6;
    // The tokens stay the top-level counts even where the hops add up to more.
    const served = fallback("end_turn");
    expect(served).toMatchObject({ model: "claude-sonnet-4-5", input: 1200, output: 200, reason: null });
    expect(served.cost).toBeCloseTo(opus + sonnet, 12);
    expect(currentRates("claude-sonnet-4-5", served.rates)).toBe(true);
    expect(fallback("refusal")).toMatchObject({ input: 1200, output: 200, reason: null });
    expect(fallback("refusal").cost).toBeCloseTo(opus, 12);
    const advised = fallback("refusal", [...hops, { type: "advisor_message", model: "claude-opus-5", input_tokens: 500, output_tokens: 100 }]);
    expect(advised).toMatchObject({ input: 1700, output: 300, reason: null });
    expect(advised.cost).toBeCloseTo(opus + (500 * 5 + 100 * 25) / 1e6, 12);
    // The free hop is the last `fallback_message`, even one without a model, and a refused single hop costs nothing.
    expect(fallback("refusal", [...hops, { type: "fallback_message", input_tokens: 5 }]).cost).toBeCloseTo(opus + sonnet, 12);
    expect(fallback("refusal", [hops[1]])).toMatchObject({ input: 1200, output: 200, cost: 0, reason: null });
    // A hop's cache writes are all priced at the 5-minute rate, and the request's fast mode applies to its hops.
    const cached = { ...hops[0], input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100 } };
    expect(fallback("end_turn", [cached]).cost).toBeCloseTo(100 * 6.25 / 1e6, 12);
    expect(fallback("end_turn", [hops[0]], { speed: "fast" }).cost).toBeCloseTo(opus * 2, 12);
    expect(fallback("end_turn", hops, { inference_geo: "us" }).cost).toBeCloseTo((opus + sonnet) * 1.1, 12);
    // The tracker's reducer charges only a hop with a model, so one without a model costs nothing, last or not.
    expect(fallback("end_turn", [hops[0], { type: "fallback_message", input_tokens: 5000 }]).cost).toBeCloseTo(opus, 12);
    expect(fallback("end_turn", [{ type: "fallback_message", input_tokens: 5000 }, hops[0]]).cost).toBeCloseTo(opus, 12);
    expect(fallback("end_turn", hops, { speed: "fast" })).toMatchObject({ cost: null, reason: "fast" });
    // A hop without rates leaves the request unpriced unless it is the free one.
    const unrated = [hops[0], { ...hops[1], model: "future-model" }];
    expect(fallback("end_turn", unrated, {}, "future-model")).toMatchObject({ input: 1200, cost: null, reason: "model" });
    expect(fallback("refusal", unrated, {}, "future-model").cost).toBeCloseTo(opus, 12);
    expect(fallback("end_turn", [{ ...hops[0], model: "future-model" }, hops[1]])).toMatchObject({ cost: null, reason: "iteration" });
    // A fallback iteration without a model is not a hop: the request is priced at its own model from its top-level
    // counts.
    expect(fallback("end_turn", [{ ...hops[1], model: undefined, input_tokens: 5000 }]))
      .toMatchObject({ input: 1200, reason: null, cost: sample("claude-sonnet-4-5", { input_tokens: 1200, output_tokens: 200 })!.cost });
  });

  test("keeps the larger of a top-level count and the sum of the iterations other than an advisor's", () => {
    const summed = sample("claude-opus-5", { input_tokens: 100, output_tokens: 50, iterations: [
      { type: "message", input_tokens: 100, output_tokens: 20 }, { type: "message", input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 1000 },
    ] })!;
    expect(summed).toMatchObject({ input: 300, output: 50, cacheRead: 1000, reason: null });
    expect(summed.cost).toBe(sample("claude-opus-5", { input_tokens: 300, output_tokens: 50, cache_read_input_tokens: 1000 })!.cost);
    expect(summed.rates).toBe(rateStamp("claude-opus-5"));
    // The top-level 1-hour cache split survives a larger iteration sum of cache writes.
    expect(sample("claude-opus-5", { cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100 }, iterations: [{ type: "message", cache_creation_input_tokens: 300 }] })?.cost)
      .toBeCloseTo((100 * 10 + 200 * 6.25) / 1e6, 12);
    for (const iterations of [[{ type: "message", input_tokens: 40 }], [null, "step", { type: "message", input_tokens: -5 }], { type: "message", input_tokens: 500 }, [{ type: "fallback_message", input_tokens: 400 }]]) {
      expect(sample("claude-opus-5", { input_tokens: 100, iterations })).toMatchObject({ input: 100, cost: 0.0005 });
    }
  });

  test("distinguishes missing, unpriced, zero, fractional and partial cost displays", () => {
    expect(usageCost(emptyUsage())).toBe("Not recorded");
    expect(usageCost({ ...emptyUsage(), requests: 1, unpricedRequests: 1 })).toBe("Unavailable");
    expect(usageCost({ ...emptyUsage(), requests: 1 })).toBe("$0.00");
    expect(dollars(0.00004)).toBe("<$0.01");
    expect(usageCost({ ...emptyUsage(), requests: 2, unpricedRequests: 1, costUSD: 1.23 })).toBe("$1.23+");
  });

  test("explains unpriced requests by cause and names unrecognized models", () => {
    const usage = (unpricedRequests: number, reasons: Partial<UsageSummary>) => ({ ...emptyUsage(), requests: 240, unpricedRequests, ...reasons });
    const unknown = "this version of Claude Blackbox has no rates for yet";
    expect(pricingGap(usage(14, { unratedRequests: 14 }), ["claude-sonnet-6"])).toBe(`Cost is incomplete: 14 of 240 requests use a model ${unknown}: claude-sonnet-6. Their tokens are still included, and a release that adds its rates will price them.`);
    expect(pricingGap(usage(1, { unratedRequests: 1 }), [])).toBe(`Cost is incomplete: 1 of 240 requests uses a model ${unknown}. Its tokens are still included, and a release that adds its rates will price it.`);
    expect(pricingGap(usage(15, { unratedRequests: 12, fastRequests: 3 }), ["claude-sonnet-6", "claude-haiku-6"])).toBe(`Cost is incomplete: 15 of 240 requests have no estimate. 12 use models ${unknown}: claude-sonnet-6 and claude-haiku-6. 3 used fast mode without a known rate for their model. Their tokens are still included, and a release that adds their rates will price 12 of them.`);
    expect(pricingGap(usage(2, { unratedRequests: 1, unnamedRequests: 1 }), ["claude-sonnet-6"])).toBe(`Cost is incomplete: 2 of 240 requests have no estimate. 1 uses a model ${unknown}: claude-sonnet-6. 1 recorded no model. Their tokens are still included, and a release that adds its rates will price 1 of them.`);
    // One reason that covers fewer requests than have no estimate still opens with the whole count.
    expect(pricingGap(usage(3, { unratedRequests: 2 }), ["claude-sonnet-6"])).toBe(`Cost is incomplete: 3 of 240 requests have no estimate. 2 use a model ${unknown}: claude-sonnet-6. Their tokens are still included, and a release that adds its rates will price 2 of them.`);
    expect(pricingGap(usage(3, { fastRequests: 3 }), [])).toBe("Cost is incomplete: 3 of 240 requests used fast mode without a known rate for their model. Their tokens are still included.");
    expect(pricingGap(usage(1, { fastRequests: 1 }), [])).toBe("Cost is incomplete: 1 of 240 requests used fast mode without a known rate for its model. Its tokens are still included.");
    expect(pricingGap(usage(1, { unnamedRequests: 1 }), [])).toBe("Cost is incomplete: 1 of 240 requests recorded no model. Its tokens are still included.");
  });

  test("states service tiers, fallback credits and advisor or fallback models in plain English", () => {
    const usage = (unpricedRequests: number, reasons: Partial<UsageSummary>) => ({ ...emptyUsage(), requests: 240, unpricedRequests, ...reasons });
    const tier = "used a service tier other than standard, which this version of Claude Blackbox has no rates for.";
    const credit = "presented a fallback credit, so the API decides what it is billed.";
    const step = "ran an advisor or fallback step on a model this version of Claude Blackbox has no rates for, or an advisor that named no model.";
    expect(pricingGap(usage(2, { tierRequests: 2 }), [])).toBe(`Cost is incomplete: 2 of 240 requests ${tier} Their tokens are still included.`);
    expect(pricingGap(usage(1, { creditRequests: 1 }), [])).toBe(`Cost is incomplete: 1 of 240 requests ${credit} Its tokens are still included.`);
    expect(pricingGap(usage(2, { creditRequests: 2 }), [])).toBe("Cost is incomplete: 2 of 240 requests presented a fallback credit, so the API decides what they are billed. Their tokens are still included.");
    // An advisor that named no model shares the reason, so no release is promised to price these.
    expect(pricingGap(usage(1, { unratedIterationRequests: 1 }), [])).toBe(`Cost is incomplete: 1 of 240 requests ${step} Its tokens are still included.`);
    expect(pricingGap(usage(3, { unratedIterationRequests: 3 }), [])).toBe(`Cost is incomplete: 3 of 240 requests ${step} Their tokens are still included.`);
    expect(pricingGap(usage(3, { tierRequests: 2, creditRequests: 1 }), [])).toBe(`Cost is incomplete: 3 of 240 requests have no estimate. 2 ${tier} 1 ${credit} Their tokens are still included.`);
    expect(pricingGap(usage(3, { tierRequests: 2 }), [])).toBe(`Cost is incomplete: 3 of 240 requests have no estimate. 2 ${tier} Their tokens are still included.`);
    expect(pricingGap(usage(7, { unratedRequests: 1, unratedIterationRequests: 1, fastRequests: 1, unnamedRequests: 1, tierRequests: 2, creditRequests: 1 }), ["claude-sonnet-6"])).toBe(
      `Cost is incomplete: 7 of 240 requests have no estimate. 1 uses a model this version of Claude Blackbox has no rates for yet: claude-sonnet-6. 1 ${step} 1 used fast mode without a known rate for its model. 1 recorded no model. 2 ${tier} 1 ${credit} Their tokens are still included, and a release that adds its rates will price 1 of them.`);
    // A count no reason covers, such as a total from a server older than the reasons, still reads as a sentence.
    expect(pricingGap(usage(1, {}), [])).toBe("Cost is incomplete: 1 of 240 requests has no estimate. Its tokens are still included.");
  });
});

describe("indexed usage", () => {
  test("catalog reuses workspace usage until an index or group invalidation", async () => {
    const setup = await fixture();
    const file = await setup.write("original", [record("original", { costUSD: 1 })]);
    await setup.write("clone", [record("clone", { cwd: "C:\\work\\clone", costUSD: 2 })]);
    const recorder = await setup.open();
    const query = spyOn(recorder.db, "query");
    const aggregations = () => query.mock.calls.filter(([sql]) => sql.includes("PARTITION BY coalesce(coalesce(gp.group_id, gr.group_id), s.root)")).length;
    try {
      const first = await recorder.queries.catalog();
      expect((await recorder.queries.catalog()).workspaces).toEqual(first.workspaces);
      expect(aggregations()).toBe(1);
      await appendFile(file, JSON.stringify(record("appended", { costUSD: 3 })) + "\n");
      await recorder.scan();
      expect((await recorder.queries.catalog()).workspaces.find(workspace => workspace.name === "orbit")?.usage.costUSD).toBe(4);
      expect(aggregations()).toBe(2);
      const group = recorder.queries.saveGroup({ name: "Cached group", paths: ["C:\\work\\orbit", "C:\\work\\clone"] });
      expect((await recorder.queries.catalog()).workspaces[0].usage.costUSD).toBe(6);
      expect(aggregations()).toBe(3);
      await recorder.queries.catalog();
      expect(aggregations()).toBe(3);
      recorder.queries.deleteGroup(group.id);
      expect((await recorder.queries.catalog()).workspaces).toHaveLength(2);
      expect(aggregations()).toBe(4);
    } finally { query.mockRestore(); }
  });

  test("catalog costs cover each workspace and deduplicate copied requests within a group", async () => {
    const setup = await fixture();
    const shared = record("shared", { costUSD: 10 });
    await setup.write("original", [shared]);
    await setup.write("same-folder-copy", [shared]);
    await setup.write("clone", [{ ...shared, cwd: "C:\\work\\clone" }, record("unique", { cwd: "C:\\work\\clone", costUSD: 3 })]);
    await setup.write("outside", [{ ...shared, cwd: "C:\\work\\outside" }]);
    const recorder = await setup.open();
    const ungrouped = (await recorder.queries.catalog()).workspaces;
    expect(ungrouped.find(workspace => workspace.name === "orbit")).toMatchObject({ count: 2, usage: { requests: 1, costUSD: 10 } });
    expect(ungrouped.find(workspace => workspace.name === "clone")?.usage.costUSD).toBe(13);
    for (const workspace of ungrouped) expect(workspace.usage).toEqual(recorder.queries.list(new URLSearchParams({ workspace: workspace.id })).usage);
    const group = recorder.queries.saveGroup({ name: "Orbit together", paths: ["C:\\work\\orbit", "C:\\work\\clone"] });
    const grouped = (await recorder.queries.catalog()).workspaces;
    expect(grouped).toHaveLength(2);
    expect(grouped.find(workspace => workspace.id === group.id)).toMatchObject({ count: 3, usage: { requests: 2, costUSD: 13 } });
    expect(grouped.find(workspace => workspace.name === "outside")?.usage.costUSD).toBe(10);
    for (const workspace of grouped) expect(workspace.usage).toEqual(recorder.queries.list(new URLSearchParams({ workspace: workspace.id, limit: "1" })).usage);
    recorder.queries.deleteGroup(group.id);
    expect((await recorder.queries.catalog()).workspaces).toEqual(ungrouped);
  });

  test("catalog preserves missing, unpriced, partial and zero costs and refreshes after indexing", async () => {
    const setup = await fixture();
    await setup.write("missing", [record("missing", { cwd: "/work/missing", message: { role: "assistant", content: "No usage" } })]);
    await setup.write("unpriced", [record("unknown", { cwd: "/work/unpriced", message: { model: "future-model", usage: { input_tokens: 10 } } })]);
    const zeroFile = await setup.write("zero", [record("zero", { cwd: "/work/zero", costUSD: 0 })]);
    await setup.write("no-directory", [record("no-directory", { cwd: "", costUSD: 2 })]);
    const recorder = await setup.open();
    const catalog = await recorder.queries.catalog();
    expect(catalog.workspaces.find(workspace => workspace.name === "missing")?.usage).toEqual(emptyUsage());
    expect(catalog.workspaces.find(workspace => workspace.name === "unpriced")?.usage).toMatchObject({ requests: 1, unpricedRequests: 1, costUSD: 0 });
    expect(catalog.workspaces.find(workspace => workspace.name === "zero")?.usage).toMatchObject({ requests: 1, unpricedRequests: 0, costUSD: 0 });
    expect(catalog.workspaces.find(workspace => workspace.id === "unknown")?.usage.costUSD).toBe(2);
    const group = recorder.queries.saveGroup({ name: "Partial", paths: ["/work/unpriced", "/work/zero"] });
    await appendFile(zeroFile, JSON.stringify(record("added", { cwd: "/work/zero", costUSD: 4 })) + "\n");
    await recorder.scan();
    expect((await recorder.queries.catalog()).workspaces.find(workspace => workspace.id === group.id)?.usage).toMatchObject({ requests: 3, unpricedRequests: 1, costUSD: 4 });
  });

  test("model and effort expenses use each request and reconcile across grouped folders and pages", async () => {
    const setup = await fixture();
    const high = record("opus-high"), low = record("opus-low");
    await setup.write("session-a", [
      { ...high, message: { ...high.message, model: "claude-opus-4-5-20251101", effort: "high" } },
      { ...low, message: { ...low.message, model: "claude-opus-4-5", effort: "low" } },
      record("sonnet-missing-effort"),
    ]);
    await setup.write("session-b", [record("unknown-model", { cwd: "C:\\work\\clone", message: { model: "future-model", effort: "high", usage: { input_tokens: 40 } } })]);
    const recorder = await setup.open();
    const group = recorder.queries.saveGroup({ name: "Expenses", paths: ["C:\\work\\orbit", "C:\\work\\clone"] });
    const params = new URLSearchParams({ workspace: group.id, limit: "1" });
    const page = recorder.queries.list(params);
    expect(page.modelUsage).toHaveLength(4);
    expect(page.modelUsage.map(row => [row.model, row.effort])).toContainEqual(["claude-opus-4-5", "high"]);
    expect(page.modelUsage.map(row => [row.model, row.effort])).toContainEqual(["claude-opus-4-5", "low"]);
    expect(page.modelUsage.map(row => [row.model, row.effort])).toContainEqual(["claude-sonnet-4-5", null]);
    expect(page.modelUsage.find(row => row.model === "future-model")?.usage.unpricedRequests).toBe(1);
    for (const key of ["requests", "totalTokens", "inputTokens", "outputTokens", "cacheCreationTokens", "cacheReadTokens", "unpricedRequests", "costUSD"] as const) {
      expect(page.modelUsage.reduce((sum, row) => sum + row.usage[key], 0)).toBeCloseTo(page.usage[key], 9);
    }
    expect(page.modelUsage.map(row => row.usage.costUSD)).toEqual(page.modelUsage.map(row => row.usage.costUSD).toSorted((left, right) => right - left));
    params.set("offset", "1");
    expect(recorder.queries.list(params).modelUsage).toEqual(page.modelUsage);
    params.set("cwd", "C:\\work\\clone");
    expect(recorder.queries.list(params).modelUsage).toHaveLength(1);
    expect(recorder.queries.list(new URLSearchParams({ q: "sonnet-missing-effort" })).modelUsage).toHaveLength(3);
    expect(recorder.queries.list(new URLSearchParams({ q: "no-such-request" })).modelUsage).toEqual([]);
  });

  test("a later copy without a model is priced and flagged as the copy that named the model", async () => {
    const setup = await fixture();
    const known = record("known"), unknown = record("unknown");
    const named = [known, { ...unknown, message: { ...unknown.message, model: "future-model" } }];
    const file = await setup.write("session-a", named);
    const recorder = await setup.open();
    const copies = named.map(entry => {
      const message: Record<string, unknown> = { ...entry.message, usage: { ...entry.message.usage, output_tokens: 800 } };
      delete message.model;
      return JSON.stringify({ ...entry, uuid: `${entry.uuid}-unnamed`, message });
    });
    await appendFile(file, copies.join("\n") + "\n");
    await recorder.scan();
    const rows = recorder.queries.list(new URLSearchParams()).modelUsage;
    expect(rows.find(row => row.model === "claude-sonnet-4-5")?.usage).toMatchObject({ requests: 1, unpricedRequests: 0, unratedRequests: 0, outputTokens: 800 });
    expect(rows.find(row => row.model === "claude-sonnet-4-5")?.usage.costUSD).toBeCloseTo(readUsage(JSON.parse(copies[0]), "source", "event", "claude-sonnet-4-5")!.cost!, 12);
    expect(rows.find(row => row.model === "future-model")?.usage).toMatchObject({ requests: 1, unpricedRequests: 1, unratedRequests: 1, outputTokens: 800 });
  });

  test("deduplicates model aliases and copied requests while keeping recorded effort", async () => {
    const setup = await fixture();
    const original = record("shared");
    await setup.write("session-a", [original]);
    await setup.write("session-b", [{ ...original, cwd: "C:\\work\\clone", message: { ...original.message, model: "claude-sonnet-4-5", effort: "high" } }]);
    const recorder = await setup.open();
    const page = recorder.queries.list(new URLSearchParams());
    expect(page.usage.requests).toBe(1);
    expect(page.modelUsage).toEqual([{ model: "claude-sonnet-4-5", effort: "high", usage: page.usage }]);
  });

  test("streamed usage retains effort when larger updates omit it or smaller updates add it", async () => {
    const setup = await fixture();
    const original = record("streaming");
    const file = await setup.write("session-a", [original]);
    const recorder = await setup.open();
    const metadata = { ...original, uuid: "smaller-update", effort: "high", message: { ...original.message, usage: { ...original.message.usage, output_tokens: 10 } } };
    await appendFile(file, JSON.stringify(metadata) + "\n");
    await recorder.scan();
    expect(recorder.queries.list(new URLSearchParams()).modelUsage[0]).toMatchObject({ effort: "high", usage: { totalTokens: 1900 } });
    const larger = { ...original, uuid: "larger-update", message: { ...original.message, usage: { ...original.message.usage, output_tokens: 800 } } };
    await appendFile(file, JSON.stringify(larger) + "\n");
    await recorder.scan();
    expect(recorder.queries.list(new URLSearchParams()).modelUsage[0]).toMatchObject({ effort: "high", usage: { requests: 1, totalTokens: 2500 } });
  });

  test("upgrades version 3 usage indexes and backfills per-request model and effort", async () => {
    const setup = await fixture();
    const file = await setup.write("session-a", [record("backfill", { effort: "medium" })]);
    const original = await Bun.file(file).text();
    const before = await setup.open();
    const expected = before.queries.list(new URLSearchParams());
    before.queries.bookmark(expected.items[0].id, true);
    before.db.exec("DROP INDEX usage_efforts; ALTER TABLE usage_records DROP COLUMN model; ALTER TABLE usage_records DROP COLUMN effort; PRAGMA user_version=3;");
    await before.close();
    const after = await setup.open();
    const page = after.queries.list(new URLSearchParams());
    expect(page.usage).toEqual(expected.usage);
    expect(page.modelUsage).toEqual(expected.modelUsage);
    expect(page.modelUsage[0].effort).toBe("medium");
    expect(page.items[0].bookmarked).toBe(true);
    expect(await Bun.file(file).text()).toBe(original);
  });

  test("deduplicates streaming updates, stays idempotent and follows appended usage", async () => {
    const setup = await fixture();
    const original = record("first");
    const file = await setup.write("session-a", [original, { ...original, uuid: "duplicate" }]);
    const recorder = await setup.open();
    expect(recorder.queries.list(new URLSearchParams()).usage).toMatchObject({ requests: 1, totalTokens: 1900 });
    const final = { ...original, uuid: "final", message: { ...original.message, usage: { ...original.message.usage, output_tokens: 800 } } };
    await appendFile(file, JSON.stringify(final) + "\n" + JSON.stringify(record("second")) + "\n");
    await recorder.scan();
    await recorder.scan();
    const page = recorder.queries.list(new URLSearchParams());
    expect(page.usage).toMatchObject({ requests: 2, totalTokens: 4400, outputTokens: 1000 });
    expect(page.items[0].usage).toEqual(page.usage);
    expect(recorder.queries.getSession(page.items[0].id)?.usage).toEqual(page.usage);
    expect(page.sessionsWithUsage).toBe(1);
  });

  test("totals span all pages and respect folder, group, search and bookmark filters", async () => {
    const setup = await fixture();
    await setup.write("session-a", [record("first")]);
    await setup.write("session-b", [record("second", { cwd: "C:\\work\\orbit-clone", sessionId: "session-b" })]);
    await setup.write("session-c", [record("third", { cwd: "C:\\work\\elsewhere", sessionId: "session-c" })]);
    const recorder = await setup.open();
    const group = recorder.queries.saveGroup({ name: "Orbit", paths: ["C:\\work\\orbit", "C:\\work\\orbit-clone"] });
    const grouped = recorder.queries.list(new URLSearchParams({ workspace: group.id, limit: "1" }));
    expect(grouped.items).toHaveLength(1);
    expect(grouped.usage).toMatchObject({ requests: 2, totalTokens: 3800 });
    expect(grouped.directories).toHaveLength(2);
    expect(recorder.queries.list(new URLSearchParams({ workspace: group.id, offset: "1", limit: "1" })).usage).toEqual(grouped.usage);
    expect(recorder.queries.list(new URLSearchParams({ workspace: group.id, cwd: "C:\\work\\orbit" })).usage.requests).toBe(1);
    expect(recorder.queries.list(new URLSearchParams({ q: "second" })).usage.requests).toBe(1);
    recorder.queries.bookmark(grouped.items[0].id, true);
    expect(recorder.queries.list(new URLSearchParams({ bookmarked: "1" })).usage.requests).toBe(1);
    expect(recorder.queries.list(new URLSearchParams({ after: "2026-09-21" })).usage).toEqual(emptyUsage());
    recorder.queries.deleteGroup(group.id);
    expect(recorder.queries.list(new URLSearchParams()).usage.requests).toBe(3);
  });

  test("deduplicates copied requests across folders, preserves independent subagent requests", async () => {
    const setup = await fixture();
    await setup.write("session-a", [record("shared")]);
    await setup.write("session-b", [record("shared", { cwd: "C:\\clone" }), record("distinct", { cwd: "C:\\clone" })]);
    await setup.write("agent-subtask", [record("agent", { cwd: "C:\\clone", isSidechain: true })]);
    const recorder = await setup.open();
    const page = recorder.queries.list(new URLSearchParams({ agents: "1" }));
    expect(page.usage.requests).toBe(3);
    expect(page.directories.reduce((sum, directory) => sum + directory.usage.requests, 0)).toBe(3);
    expect(page).toMatchObject({ total: 3, hiddenAgents: 0, sessionsWithUsage: 3 });
    expect(recorder.queries.list(new URLSearchParams({ cwd: "C:\\clone", agents: "1" })).usage.requests).toBe(3);
    expect(recorder.queries.list(new URLSearchParams({ agents: "only" }))).toMatchObject({ total: 1, hiddenAgents: 0, sessionsWithUsage: 1, usage: { requests: 1 } });
  });

  test("a request copied into a hidden subagent counts once, on the main session's side", async () => {
    const setup = await fixture();
    const shared = record("shared", { costUSD: 5 });
    await setup.write("session-a", [shared]);
    await setup.write("agent-copy", [{ ...shared, isSidechain: true }, record("agent-only", { isSidechain: true, costUSD: 1 })]);
    const recorder = await setup.open();
    const hidden = recorder.queries.list(new URLSearchParams());
    expect(hidden).toMatchObject({ total: 1, hiddenAgents: 1, usage: { requests: 2, costUSD: 6 }, hiddenAgentUsage: { requests: 1, costUSD: 1 } });
    expect(recorder.queries.list(new URLSearchParams({ agents: "1" })).usage).toEqual(hidden.usage);
  });

  test("hidden subagents still count toward every usage total, folder and model breakdown", async () => {
    const setup = await fixture();
    await setup.write("session-a", [record("main", { costUSD: 1 })]);
    await setup.write("session-b", [record("other", { cwd: "C:\\work\\other", sessionId: "session-b", costUSD: 8 })]);
    await setup.write("agent-subtask", [record("agent", { isSidechain: true, costUSD: 2, message: { ...record("agent").message, model: "claude-opus-4-5" } })]);
    await setup.write("agent-worktree", [record("worktree-agent", { cwd: "C:\\work\\orbit-worktree", isSidechain: true, costUSD: 4 })]);
    const recorder = await setup.open();
    const shown = recorder.queries.list(new URLSearchParams({ agents: "1" }));
    const hidden = recorder.queries.list(new URLSearchParams());
    expect(shown).toMatchObject({ total: 4, hiddenAgents: 0, sessionsWithUsage: 4, usage: { requests: 4, costUSD: 15 }, hiddenAgentUsage: emptyUsage() });
    expect(hidden).toMatchObject({ total: 2, hiddenAgents: 2, sessionsWithUsage: 4, usage: { requests: 4, costUSD: 15 }, hiddenAgentUsage: { requests: 2, costUSD: 6, totalTokens: 3800 } });
    expect(hidden.items.map(session => session.isAgent)).toEqual([false, false]);
    expect(hidden.usage).toEqual(shown.usage);
    expect(hidden.directories).toEqual(shown.directories);
    expect(hidden.modelUsage).toEqual(shown.modelUsage);
    expect(hidden.directories.map(directory => directory.cwd).toSorted()).toEqual(["C:\\work\\orbit", "C:\\work\\orbit-worktree", "C:\\work\\other"]);
    expect(hidden.modelUsage.map(row => row.model).toSorted()).toEqual(["claude-opus-4-5", "claude-sonnet-4-5"]);
    const catalog = await recorder.queries.catalog();
    for (const workspace of catalog.workspaces) {
      for (const agents of ["0", "1"]) expect(recorder.queries.list(new URLSearchParams({ workspace: workspace.id, agents })).usage).toEqual(workspace.usage);
    }
    const worktree = recorder.queries.list(new URLSearchParams({ workspace: "C:\\work\\orbit-worktree" }));
    expect(worktree).toMatchObject({ total: 0, hiddenAgents: 1, sessionsWithUsage: 1, usage: { requests: 1, costUSD: 4 } });
    expect(worktree.hiddenAgentUsage).toEqual(worktree.usage);
    expect(recorder.queries.list(new URLSearchParams({ q: "worktree-agent" }))).toMatchObject({ total: 0, hiddenAgents: 1, usage: { costUSD: 4 } });
    expect(recorder.queries.list(new URLSearchParams({ q: "no-such-request" }))).toMatchObject({ total: 0, hiddenAgents: 0, usage: emptyUsage(), hiddenAgentUsage: emptyUsage() });
    expect(recorder.queries.list(new URLSearchParams({ agents: "only" }))).toMatchObject({ total: 2, hiddenAgents: 0, sessionsWithUsage: 2, usage: { requests: 2, costUSD: 6 }, hiddenAgentUsage: emptyUsage() });
    expect(recorder.queries.list(new URLSearchParams({ agents: "only", cwd: "C:\\work\\orbit" })).usage.costUSD).toBe(2);
  });

  test("tracks missing pricing and does not treat recordings without usage as free", async () => {
    const setup = await fixture();
    await setup.write("session-a", [record("known"), record("unknown", { message: { model: "future", usage: { input_tokens: 42 } } })]);
    await setup.write("session-b", [{ type: "user", message: { content: "No usage data" } }]);
    const recorder = await setup.open();
    const page = recorder.queries.list(new URLSearchParams());
    expect(page.usage).toMatchObject({ requests: 2, unpricedRequests: 1, unratedRequests: 1, totalTokens: 1942 });
    expect(page.sessionsWithUsage).toBe(1);
    expect(page.total).toBe(2);
    expect(page.items.find(session => session.title === "No usage data")?.usage).toEqual(emptyUsage());
  });

  test("rebuilds usage after truncation and replacement, and keeps it with a recording whose file is gone until that is removed", async () => {
    const setup = await fixture();
    const file = await setup.write("session-a", [record("one"), record("two")]);
    const recorder = await setup.open();
    await writeFile(file, JSON.stringify(record("replacement")) + "\n");
    await recorder.scan();
    expect(recorder.queries.list(new URLSearchParams()).usage.requests).toBe(1);
    const kept = recorder.queries.list(new URLSearchParams()).usage;
    await rm(file);
    await recorder.scan();
    expect(recorder.queries.list(new URLSearchParams()).usage).toEqual(kept);
    recorder.queries.remove(recorder.queries.list(new URLSearchParams()).items[0].id);
    expect(recorder.queries.list(new URLSearchParams()).usage).toEqual(emptyUsage());
  });

  test("migrates existing indexes without touching sources, bookmarks or groups", async () => {
    const setup = await fixture();
    const file = await setup.write("session-a", [record("one")]);
    await setup.write("session-b", [record("two", { cwd: "C:\\work\\clone" })]);
    const original = await Bun.file(file).text();
    const before = await setup.open();
    const id = before.queries.list(new URLSearchParams()).items[0].id;
    before.queries.bookmark(id, true);
    const group = before.queries.saveGroup({ name: "Work", paths: ["C:\\work\\orbit", "C:\\work\\clone"] });
    before.db.exec("DROP TABLE usage_records; PRAGMA user_version=2;");
    await before.close();
    const after = await setup.open();
    expect(after.queries.getSession(id)?.bookmarked).toBe(true);
    expect(after.queries.groups()[0].id).toBe(group.id);
    expect(after.queries.list(new URLSearchParams()).usage.requests).toBe(2);
    expect(await Bun.file(file).text()).toBe(original);
  });

  test("re-indexes only the recordings whose models were indexed with other rates, keeping bookmarks and sources", async () => {
    const setup = await fixture();
    const file = await setup.write("sonnet", [record("sonnet")]);
    await setup.write("opus", [record("opus", { cwd: "C:\\work\\opus", message: { ...record("opus").message, model: "claude-opus-5" } })]);
    const original = await Bun.file(file).text();
    const first = await setup.open();
    const items = first.queries.list(new URLSearchParams()).items;
    const sonnet = items.find(session => session.cwd === "C:\\work\\orbit")!, opus = items.find(session => session.cwd === "C:\\work\\opus")!;
    first.queries.bookmark(sonnet.id, true);
    first.db.exec("UPDATE usage_records SET cost=cost*10");
    await first.close();
    const current = await setup.open();
    expect(current.queries.getSession(sonnet.id)?.usage.costUSD).toBeCloseTo(sonnet.usage.costUSD * 10, 9);
    current.db.exec("UPDATE usage_records SET rates='earlier' WHERE model='claude-sonnet-4-5'");
    await current.close();
    const repriced = await setup.open();
    expect(repriced.queries.getSession(sonnet.id)).toMatchObject({ bookmarked: true, usage: sonnet.usage });
    expect(repriced.queries.getSession(opus.id)?.usage.costUSD).toBeCloseTo(opus.usage.costUSD * 10, 9);
    const stamps = repriced.db.query<{ model: string; rates: string }, []>("SELECT model, rates FROM usage_records ORDER BY model").all();
    expect(stamps).toEqual(["claude-opus-5", "claude-sonnet-4-5"].map(model => ({ model, rates: rateStamp(model) })));
    expect(await Bun.file(file).text()).toBe(original);
  });

  test("prices requests an older build indexed without their rates", async () => {
    const setup = await fixture();
    const newer = record("newer"), future = record("future");
    const file = await setup.write("session-a", [{ ...newer, message: { ...newer.message, model: "claude-sonnet-5-5" } }, { ...future, message: { ...future.message, model: "future-model" } }]);
    const original = await Bun.file(file).text();
    const before = await setup.open();
    const expected = before.queries.list(new URLSearchParams());
    before.queries.bookmark(expected.items[0].id, true);
    before.db.exec("ALTER TABLE usage_records DROP COLUMN rates; ALTER TABLE usage_records DROP COLUMN unrated; UPDATE usage_records SET cost=NULL;");
    await before.close();
    const after = await setup.open();
    const page = after.queries.list(new URLSearchParams());
    expect(page.usage).toEqual(expected.usage);
    expect(page.usage).toMatchObject({ requests: 2, unpricedRequests: 1, unratedRequests: 1 });
    expect(page.items[0].bookmarked).toBe(true);
    expect(await Bun.file(file).text()).toBe(original);
  });

  test("counts why requests have no estimate in session, page, catalog and model totals", async () => {
    const setup = await fixture();
    const top = { input_tokens: 1000, output_tokens: 200 };
    const advisor = { type: "advisor_message", model: "claude-opus-5", input_tokens: 500, output_tokens: 100 };
    await setup.write("session-a", [
      record("standard"),
      request("priority", { ...top, service_tier: "priority" }),
      request("batch", { ...top, service_tier: "batch" }),
      request("credit", { ...top, service_tier: "standard", fallback_credit: { grant: "synthetic" } }),
      request("advised", { ...top, iterations: [{ type: "message", ...top }, advisor] }),
      request("advisor-unrated", { ...top, iterations: [{ ...advisor, model: "future-advisor" }] }),
      request("fast", { ...top, speed: "fast" }),
      request("unnamed", top, { model: undefined }),
    ]);
    const recorder = await setup.open();
    const page = recorder.queries.list(new URLSearchParams());
    expect(page.usage).toMatchObject({
      requests: 8, unpricedRequests: 6, unratedRequests: 0, unratedIterationRequests: 1, unnamedRequests: 1, fastRequests: 1, tierRequests: 2, creditRequests: 1,
      inputTokens: 1000 * 8 + 500 * 2, outputTokens: 200 * 8 + 100 * 2,
    });
    expect(page.usage.costUSD).toBeCloseTo(readUsage(record("standard"), "source", "event")!.cost! + sample("claude-sonnet-4-5", top)!.cost! + (500 * 5 + 100 * 25) / 1e6, 12);
    expect(page.items[0].usage).toEqual(page.usage);
    expect(recorder.queries.getSession(page.items[0].id)?.usage).toEqual(page.usage);
    expect((await recorder.queries.catalog()).workspaces[0].usage).toEqual(page.usage);
    // The advisor's share stays on the request's own model; the request without a model has its own row.
    const sonnet = page.modelUsage.find(row => row.model === "claude-sonnet-4-5")!;
    expect(sonnet.usage).toMatchObject({ requests: 7, unpricedRequests: 5, unratedIterationRequests: 1, unnamedRequests: 0, inputTokens: 8000 });
    expect(page.modelUsage.find(row => row.model === "")?.usage).toMatchObject({ requests: 1, unpricedRequests: 1, unnamedRequests: 1 });
    const rows = recorder.db.query<{ request_key: string; reason: string | null; unrated: number }, []>("SELECT request_key, reason, unrated FROM usage_records ORDER BY request_key").all();
    expect(rows.map(row => [JSON.parse(row.request_key)[1], row.reason, row.unrated])).toEqual([
      ["msg-advised", null, 0], ["msg-advisor-unrated", "iteration", 0], ["msg-batch", "tier", 0], ["msg-credit", "credit", 0],
      ["msg-fast", "fast", 0], ["msg-priority", "tier", 0], ["msg-standard", null, 0], ["msg-unnamed", "unnamed", 0],
    ]);
    expect(pricingGap(page.usage, [])).toContain("2 used a service tier other than standard, which this version of Claude Blackbox has no rates for.");
  });

  test("reopening an index whose requests another model priced in part marks nothing for re-reading", async () => {
    const setup = await fixture();
    await setup.write("session-a", [
      request("advised", { input_tokens: 10, iterations: [{ type: "advisor_message", model: "claude-opus-5", input_tokens: 5 }] }),
      request("fallback", { input_tokens: 10, iterations: [{ type: "fallback_message", model: "claude-opus-5", input_tokens: 10 }] }),
    ]);
    const first = await setup.open();
    const stamps = first.db.query<{ model: string; rates: string }, []>("SELECT model, rates FROM usage_records").all();
    expect(stamps).toHaveLength(2);
    expect(stamps.every(row => row.rates !== rateStamp(row.model) && currentRates(row.model, row.rates))).toBe(true);
    await first.close();
    const reopened = await Recorder.open(setup.data, setup.state, { scan: false });
    try {
      expect(reopened.db.query("SELECT id FROM sessions WHERE mtime=0 OR identity=''").all()).toEqual([]);
    } finally { await reopened.close(); }
  });

  test("a later copy keeps a stated reason coherent with the model and cost it counts", async () => {
    const setup = await fixture();
    const file = await setup.write("session-a", [request("tier", { input_tokens: 10 }), request("unrated", { input_tokens: 10 }, { model: "future-model" })]);
    const recorder = await setup.open();
    // Larger copies: one moves the request to the priority tier, one names no model, and one carries a recorded cost.
    await appendFile(file, [
      { ...request("tier", { input_tokens: 20, service_tier: "priority" }), uuid: "tier-copy" },
      { ...request("unrated", { input_tokens: 20 }, { model: undefined }), uuid: "unrated-copy" },
    ].map(value => JSON.stringify(value)).join("\n") + "\n");
    await recorder.scan();
    const reasons = () => recorder.db.query<{ model: string; reason: string | null; unrated: number; cost: number | null }, []>("SELECT model, reason, unrated, cost FROM usage_records ORDER BY request_key").all();
    expect(reasons()).toEqual([
      { model: "claude-sonnet-4-5", reason: "tier", unrated: 0, cost: null },
      { model: "future-model", reason: "model", unrated: 1, cost: null },
    ]);
    await appendFile(file, JSON.stringify({ ...request("unrated", { input_tokens: 30 }, { model: undefined }), uuid: "recorded-copy", costUSD: 0.25 }) + "\n");
    await recorder.scan();
    expect(reasons()[1]).toEqual({ model: "future-model", reason: null, unrated: 0, cost: 0.25 });
  });

  test("states the reasons an earlier build knew until the next scan re-prices its requests by the current rules", async () => {
    const setup = await fixture();
    const file = await setup.write("session-a", [
      request("priority", { input_tokens: 1000, service_tier: "priority" }), request("fast", { input_tokens: 1000, speed: "fast" }),
      request("unrated", { input_tokens: 1000 }, { model: "future-model" }), request("unnamed", { input_tokens: 1000 }, { model: undefined }),
    ]);
    const original = await Bun.file(file).text();
    const before = await setup.open();
    const expected = before.queries.list(new URLSearchParams());
    before.queries.bookmark(expected.items[0].id, true);
    // As the previous rules left them: no reason column, an earlier stamp, the priority request at standard rates, and
    // the unrated model unmarked, as a build before `rates` left it.
    before.db.exec(`ALTER TABLE usage_records DROP COLUMN reason; UPDATE usage_records SET rates='revision-1';
      UPDATE usage_records SET rates='', unrated=0 WHERE model='future-model';
      UPDATE usage_records SET cost=0.003 WHERE request_key LIKE '%msg-priority%'`);
    await before.close();
    const opened = await Recorder.open(setup.data, setup.state, { scan: false });
    expect(opened.queries.list(new URLSearchParams()).usage).toMatchObject({ requests: 4, unpricedRequests: 3, unratedRequests: 1, fastRequests: 1, unnamedRequests: 1, tierRequests: 0, costUSD: 0.003 });
    await opened.close();
    const after = await setup.open();
    const page = after.queries.list(new URLSearchParams());
    expect(page.usage).toEqual(expected.usage);
    expect(page.usage).toMatchObject({ unpricedRequests: 4, unratedRequests: 1, fastRequests: 1, unnamedRequests: 1, tierRequests: 1, costUSD: 0 });
    expect(after.db.query<{ rates: string; model: string }, []>("SELECT rates, model FROM usage_records").all().every(row => currentRates(row.model, row.rates))).toBe(true);
    expect(page.items[0].bookmarked).toBe(true);
    // Any open fills a reason that is missing, not only the one that adds the column.
    after.db.exec("UPDATE usage_records SET reason=NULL WHERE model='future-model'");
    await after.close();
    expect((await setup.open()).queries.list(new URLSearchParams()).usage).toEqual(page.usage);
    expect(await Bun.file(file).text()).toBe(original);
  });
});

// Claude Code 2.1.27x and later write their own running total into the recording as a `cost-state` record at the end of
// each turn, filed last-wins. It counts the session's subagents and the requests Claude Code bills but never records,
// so it is the figure to show beside the estimate, never a replacement for it.
describe("Claude Code's recorded totals", () => {
  const costState = (totalCostUSD: unknown, extra: Record<string, unknown> = {}) => ({ type: "cost-state", sessionId: "session-a", totalCostUSD, ...extra });

  test("reads the running total with its model keys normalized and merged", () => {
    const recorded = readCostState(costState(1.27, {
      startTime: Date.UTC(2026, 8, 20, 12), hasUnknownModelCost: true,
      modelUsage: {
        "claude-opus-5[1m]": { inputTokens: 2, outputTokens: 275, thinkingTokens: 40, cacheReadInputTokens: 100, cacheCreationInputTokens: 94_896, webSearchRequests: 1, costUSD: 0.6 },
        "claude-opus-5": { inputTokens: 1, outputTokens: 1, costUSD: 0.4 },
        "claude-haiku-4-5-20251001": { inputTokens: 1000, costUSD: 0.07 },
        "@preset/claude-code-default-opus-model": { inputTokens: 5, costUSD: 0.2 },
        "bad\u0000model": { costUSD: 9 },
      },
    }))!;
    expect(recorded).toMatchObject({ costUSD: 1.27, startedAt: "2026-09-20T12:00:00.000Z", unknownModelCost: true });
    expect(Object.keys(recorded.models)).toEqual(["claude-opus-5", "claude-haiku-4-5", "@preset/claude-code-default-opus-model"]);
    expect(recorded.models["claude-opus-5"]).toMatchObject({ inputTokens: 3, outputTokens: 276, thinkingTokens: 40, cacheCreationTokens: 94_896, cacheReadTokens: 100, webSearchRequests: 1 });
    expect(recorded.models["claude-opus-5"].costUSD).toBeCloseTo(1, 9);
    expect(recorded.models["claude-haiku-4-5"]).toEqual({ inputTokens: 1000, outputTokens: 0, thinkingTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, webSearchRequests: 0, costUSD: 0.07 });
    expect(readCostState(costState(0.5, { startTime: "2026-09-20T12:00:00Z" }))).toEqual({ costUSD: 0.5, startedAt: "2026-09-20T12:00:00.000Z", unknownModelCost: false, models: {}, apiDurationMs: null, toolDurationMs: null });
    expect(readCostState(costState(0.5, { startTime: "soon", modelUsage: "none" }))).toMatchObject({ startedAt: "", models: {} });
    expect(readCostState(costState(0))?.costUSD).toBe(0);
    for (const total of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, "1.27"]) expect(readCostState(costState(total))).toBeNull();
    expect(readCostState({ type: "last-prompt", totalCostUSD: 1 })).toBeNull();
  });

  // The tracker also measures the time its API requests and tools took; `totalDuration` is left out because the clock
  // behind it is restored across resumes, so it can exceed the recording's own span.
  test("reads the measured API and tool time within Claude Code's own bounds", () => {
    expect(readCostState(costState(1, { totalAPIDuration: 450_000, totalToolDuration: 132_000.5, totalDuration: 9_000_000 }))).toMatchObject({ apiDurationMs: 450_000, toolDurationMs: 132_000.5 });
    expect(readCostState(costState(1, { totalAPIDuration: 0, totalToolDuration: 1e15 }))).toMatchObject({ apiDurationMs: 0, toolDurationMs: 1e15 });
    for (const bad of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, 1e15 + 1, "450000", null]) {
      expect(readCostState(costState(1, { totalAPIDuration: bad, totalToolDuration: bad }))).toMatchObject({ apiDurationMs: null, toolDurationMs: null });
    }
  });

  test("indexes the last total of each recording, follows appended ones and sums them over a selection", async () => {
    const setup = await fixture();
    // Each turn ends with two `cost-state` records, as Claude Code 2.1.278 writes them; the later one is the total so far.
    const turn = (id: string, total: number) => [record(id),
      costState(total / 2, { modelUsage: { "claude-sonnet-4-5-20250929": { outputTokens: 100, costUSD: total / 2 } } }),
      costState(total, { modelUsage: { "claude-sonnet-4-5-20250929": { outputTokens: 200, costUSD: total } } })];
    const file = await setup.write("session-a", [...turn("first", 0.5), ...turn("second", 1.25)]);
    await setup.write("session-b", [record("other", { sessionId: "session-b", cwd: "C:\work\elsewhere" })]);
    await mkdir(join(setup.project, "session-a", "subagents"), { recursive: true });
    await writeFile(join(setup.project, "session-a", "subagents", "agent-helper.jsonl"), JSON.stringify(record("agent", { isSidechain: true })) + "\n");
    const recorder = await setup.open();
    const page = recorder.queries.list(new URLSearchParams());
    const costed = page.items.find(item => item.sessionId === "session-a" && !item.isAgent)!;
    expect(costed.recordedCost).toEqual({ costUSD: 1.25, startedAt: "", unknownModelCost: false, apiDurationMs: null, toolDurationMs: null,
      models: { "claude-sonnet-4-5": { inputTokens: 0, outputTokens: 200, thinkingTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, webSearchRequests: 0, costUSD: 1.25 } } });
    expect(page.items.find(item => item.sessionId === "session-b")!.recordedCost).toBeNull();
    // The selection's total spans the same recordings as its usage: hidden subagents add nothing unless they carry one.
    expect(page).toMatchObject({ total: 2, hiddenAgents: 1, recordedCost: { costUSD: 1.25, recordings: 1 } });
    expect(recorder.queries.list(new URLSearchParams({ agents: "1" })).recordedCost).toEqual({ costUSD: 1.25, recordings: 1 });
    expect(recorder.queries.list(new URLSearchParams({ agents: "only" })).recordedCost).toEqual({ costUSD: 0, recordings: 0 });
    expect(recorder.queries.list(new URLSearchParams({ cwd: "C:\work\elsewhere" })).recordedCost).toEqual({ costUSD: 0, recordings: 0 });
    // A later turn's total replaces the stored one, measured time included; a turn without one keeps it.
    await appendFile(file, [...turn("third", 2), costState(2, { totalAPIDuration: 450_000, totalToolDuration: 132_000 }), record("fourth")].map(value => JSON.stringify(value)).join("\n") + "\n");
    await recorder.scan();
    expect(recorder.queries.getSession(costed.id)?.recordedCost).toMatchObject({ costUSD: 2, apiDurationMs: 450_000, toolDurationMs: 132_000 });
    expect(recorder.queries.list(new URLSearchParams()).recordedCost).toEqual({ costUSD: 2, recordings: 1 });
    // The estimate still covers only the requests the recording holds.
    expect(recorder.queries.getSession(costed.id)?.usage.requests).toBe(4);
  });
});
