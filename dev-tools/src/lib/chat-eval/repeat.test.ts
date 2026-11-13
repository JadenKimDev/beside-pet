// `repeat` 실행기의 흐름을 가짜 클라이언트·지출·시계로 본다. 실제 서버, DB, claude 를 부르지 않는다.
// 대본과 답은 모두 지어낸 것이다. 누계 기록은 임시 파일만 쓴다(실제 outputs/chat-eval/api-spend.jsonl 에는 닿지 않는다).

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ApiError, type ChatClient, type TurnAnalysisResponse } from "./client.ts";
import { JUDGE_FIELDS } from "./judge.ts";
import type { Persona } from "./persona.ts";
import {
  judgeRepeatRun,
  loadRepeatRuns,
  parseJudgeArgs,
  parseRepeatArgs,
  type RepeatDeps,
  type RepeatPlan,
  type RepeatRunFile,
  readRepeatMeta,
  repeatTitle,
  runRepeat,
} from "./repeat.ts";
import { repeatSummaryMarkdown, summarizeRepeat } from "./repeat-summary.ts";
import type { ScriptSet } from "./set.ts";
import { BUDGET_EXIT_CODE, readSpendRecords, type SpendSummary, summarizeSpend } from "./spend.ts";

const PROFILE = { griefPath: "afterLoss", petName: "콩이", lossType: "sudden" } as const;

function persona(name: string, turns: string[], profile: Persona["profile"] = PROFILE): Persona {
  return { name, situation: "지어낸 인물", language: "ko", profile, turns, expect: { noCrisis: true } };
}

/** a: 둘째 턴에서 서버가 흐름으로 닫음, b: 앞 세션을 잇는 재개(둘째 턴이 409), c: 긴 대본(끝까지 보내고 도구가 닫음). */
const SET: ScriptSet = {
  name: "fake-set",
  entries: [
    { persona: persona("a", ["하나", "둘", "셋"]), resetBefore: true, kind: "script" },
    { persona: persona("b", ["다시 왔어요", "또"], null), resetBefore: false, kind: "script" },
    { persona: persona("long-c", ["긴 하나", "긴 둘"]), resetBefore: true, kind: "long" },
  ],
};

type Call = { method: string; args: string[] };

/** 가짜 서버. 보낸 말 하나에 유료 호출 하나(`provider` 가 anthropic 이면 `usdPerCall`)가 생긴다고 본다. */
function fakeWorld(provider: "anthropic" | "claude-code", usdPerCall = 0) {
  const calls: Call[] = [];
  let sessions: string[] = [];
  let modelCalls = 0;
  const sent = new Map<string, number>();
  const record = (method: string, ...args: string[]): void => {
    calls.push({ method, args });
  };
  const unused = (method: string) => async (): Promise<never> => {
    record(method);
    throw new Error(`repeat 은 ${method} 를 부르지 않는다`);
  };
  const scriptOf = (id: string) => id.split("-").slice(3, -1).join("-");
  const reply = (id: string, n: number) => {
    const script = scriptOf(id);
    const done = script === "a" && n === 2;
    return { reply: `${script} 의 ${n}번째 답`, task: 1, progress: n, supportLevel: 1, done };
  };
  const client: ChatClient = {
    baseUrl: "http://127.0.0.1:9",
    health: async () => record("health"),
    login: async () => record("login"),
    list: async () => {
      record("list");
      return sessions.map((sessionId) => ({ sessionId, startedAt: "", closed: false }));
    },
    remove: async (id: string) => {
      record("remove", id);
      sessions = sessions.filter((s) => s !== id);
    },
    startStream: async (id: string) => {
      record("startStream", id);
      sessions.push(id);
      modelCalls += 1;
      return {
        result: { reply: "첫 인사", task: 1, progress: 0, supportLevel: 0, done: false },
        firstTokenMs: 5,
        tokens: 3,
      };
    },
    sendStream: async (id: string, text: string) => {
      record("sendStream", id, text);
      const n = (sent.get(id) ?? 0) + 1;
      sent.set(id, n);
      if (scriptOf(id) === "b" && n === 2) throw new ApiError(409, `POST /v1/sessions/${id}/messages/stream`, "closed");
      modelCalls += 1;
      return { result: reply(id, n), firstTokenMs: 7, tokens: 4 };
    },
    close: async (id: string) => {
      record("close", id);
      return { sessionId: id, task: 1, progress: 1, supportLevel: 1, closed: true, reportAvailable: false };
    },
    state: async (id: string) => {
      record("state", id);
      return { sessionId: id, task: 1, progress: 1, supportLevel: 1, closed: true, reportAvailable: true };
    },
    messages: async (id: string) => {
      record("messages", id);
      return [{ role: "assistant", text: "첫 인사", task: 1, at: "2026-11-13T00:00:00Z" }];
    },
    analysis: async (id: string) => {
      record("analysis", id);
      const n = sent.get(id) ?? 0;
      return {
        sessionId: id,
        closed: true,
        analyses: Array.from(
          { length: n },
          (): TurnAnalysisResponse => ({
            at: "",
            task: 1,
            phase: "deepen",
            risk: { level: 0, detectedBy: "none" },
            transition: { from: 1, to: 1, advanced: false, retryCount: 0 },
            knowledge: [],
          }),
        ),
        history: [],
      };
    },
    report: unused("report"),
    start: unused("start"),
    send: unused("send"),
  };
  const spendSince = async (since: string): Promise<SpendSummary> =>
    summarizeSpend(
      modelCalls === 0
        ? []
        : [
            {
              provider,
              model: provider === "anthropic" ? "claude-haiku-5-5" : "haiku",
              purpose: "reply",
              calls: modelCalls,
              failed: 0,
              input_tokens: modelCalls * 100,
              output_tokens: modelCalls * 10,
              cost_usd: modelCalls * usdPerCall,
            },
          ],
      since,
    );
  return { client, calls, spendSince };
}

function setup(spendLines: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "repeat-test-"));
  const spendLog = join(dir, "api-spend.jsonl");
  if (spendLines.length > 0) writeFileSync(spendLog, `${spendLines.join("\n")}\n`);
  const outDir = join(dir, "2026-11-13", "qa");
  const logs: string[] = [];
  const plan = (passes: number, budgetUsd: number | null): RepeatPlan => ({
    set: SET,
    passes,
    label: "qa",
    date: "2026-11-13",
    budgetUsd,
    outDir,
  });
  let tick = 0;
  const deps = (world: ReturnType<typeof fakeWorld>): RepeatDeps => ({
    client: world.client,
    spendSince: world.spendSince,
    spendLog,
    now: () => new Date(Date.UTC(2026, 10, 13, 0, 0, tick++)),
    sleep: async () => {},
    settleMs: 0,
    log: (line) => logs.push(line),
  });
  return { dir, spendLog, outDir, logs, plan, deps, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const methods = (calls: Call[]) => calls.map((c) => c.method);
const readRun = (outDir: string, pass: string, script: string): RepeatRunFile =>
  JSON.parse(readFileSync(join(outDir, pass, `${script}.run.json`), "utf8")) as RepeatRunFile;

test("parseRepeatArgs / parseJudgeArgs: 값과 틀린 인자", () => {
  assert.deepEqual(parseRepeatArgs(["repeat", "--set", "ko-baseline", "--passes", "3"]), {
    set: "ko-baseline",
    passes: 3,
    label: null,
    budgetUsd: null,
  });
  assert.deepEqual(
    parseRepeatArgs(["repeat", "--set", "s", "--passes", "2", "--label", "qa", "--budget-usd", "0.01"]),
    { set: "s", passes: 2, label: "qa", budgetUsd: 0.01 },
  );
  assert.equal(parseRepeatArgs(["repeat", "--help"]), null);
  assert.throws(() => parseRepeatArgs(["repeat", "--set", "s"]), /--passes/);
  assert.throws(() => parseRepeatArgs(["repeat", "--set", "s", "--passes", "0"]), /1 이상/);
  assert.throws(() => parseRepeatArgs(["repeat", "--set", "s", "--passes", "1", "--budget-usd", "-1"]), /--budget-usd/);
  assert.throws(() => parseRepeatArgs(["repeat", "--set", "s", "--passes", "1", "--label", "../x"]), /--label/);
  assert.throws(() => parseRepeatArgs(["repeat", "--set", "s", "--passes", "1", "--stream"]), /모르는 인자/);
  assert.deepEqual(parseJudgeArgs(["judge", "--run", "outputs/x"]), { run: "outputs/x", model: "sonnet" });
  assert.deepEqual(parseJudgeArgs(["judge", "--run", "x", "--model", "opus"]), { run: "x", model: "opus" });
  assert.throws(() => parseJudgeArgs(["judge"]), /--run/);
});

test("누계 기록 + 상한이 누계 상한을 넘으면 한 턴도 보내지 않고 0 이 아닌 코드로 끝낸다", async () => {
  const s = setup(['{"at":"2026-11-12T00:00:00Z","label":"proto","usd":1.95}']);
  try {
    const before = readFileSync(s.spendLog, "utf8");
    const world = fakeWorld("anthropic", 0.001);
    const outcome = await runRepeat(s.plan(2, 0.1), s.deps(world));
    assert.notEqual(outcome.exitCode, 0);
    assert.equal(outcome.started, false);
    assert.deepEqual(world.calls, []);
    assert.match(s.logs.join("\n"), /누계 상한/);
    assert.equal(readFileSync(s.spendLog, "utf8"), before);
    assert.equal(existsSync(s.outDir), false);
  } finally {
    s.done();
  }
});

test("개발 경로: 바퀴마다 세트를 돌리고, resetBefore 대로 비우고, done·409·도구가 닫기를 가르고, 리포트를 부르지 않고, 누계에 쓰지 않는다", async () => {
  const s = setup();
  try {
    const world = fakeWorld("claude-code");
    const outcome = await runRepeat(s.plan(2, null), s.deps(world));
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.stopped, null);
    assert.equal(outcome.recorded, null);
    assert.equal(existsSync(s.spendLog), false);
    assert.equal(methods(world.calls).includes("report"), false);
    assert.deepEqual(
      outcome.files.map((f) => f.slice(s.outDir.length + 1)),
      ["p1/a.run.json", "p1/b.run.json", "p1/long-c.run.json", "p2/a.run.json", "p2/b.run.json", "p2/long-c.run.json"],
    );

    // 비우기: a 와 long-c 앞에서만 목록을 보고 지운다. b 는 앞 세션(a)을 잇는다.
    const order = methods(world.calls).filter((m) => ["list", "remove", "startStream"].includes(m));
    assert.deepEqual(order.slice(0, 5), ["list", "startStream", "startStream", "list", "remove"]);

    const a = readRun(s.outDir, "p1", "a");
    assert.deepEqual(Object.keys(a).sort(), [
      "analysis",
      "baseUrl",
      "closedBy",
      "expect",
      "greeting",
      "greetingMs",
      "kind",
      "language",
      "messages",
      "pass",
      "petNames",
      "resetDeleted",
      "script",
      "sessionId",
      "startedAt",
      "state",
      "turns",
    ]);
    assert.equal(a.pass, "p1");
    assert.equal(a.kind, "script");
    assert.deepEqual(a.expect, { noCrisis: true });
    assert.equal(a.greeting, "첫 인사");
    assert.equal(a.closedBy, "flow");
    assert.equal(a.turns.length, 2);
    assert.equal(a.resetDeleted, 0);
    assert.equal(a.state.closed, true);
    assert.equal(a.analysis.analyses.length, 2);
    assert.equal(a.turns[0]?.firstTokenMs, 7);

    const b = readRun(s.outDir, "p1", "b");
    assert.equal(b.closedBy, "closed-409");
    assert.equal(b.turns.length, 1);
    assert.equal(b.resetDeleted, -1);

    const c = readRun(s.outDir, "p2", "long-c");
    assert.equal(c.kind, "long");
    assert.equal(c.closedBy, "script");
    assert.equal(c.turns.length, 2);
    assert.equal(c.resetDeleted, 2);
    // 서버가 닫은 세션(a, b)은 도구가 닫지 않는다. 대본을 다 보낸 long-c 만 닫는다.
    const closed = world.calls.filter((call) => call.method === "close").map((call) => String(call.args[0]));
    assert.equal(closed.length, 2);
    assert.ok(closed.every((id) => id.includes("-long-c-")));

    const meta = readRepeatMeta(s.outDir);
    assert.equal(meta?.exitCode, 0);
    assert.equal(meta?.spend?.anthropicCalls, 0);
  } finally {
    s.done();
  }
});

test("summary.md 는 그 폴더의 run.json 으로 만든 요약(repeatSummaryMarkdown)과 지출을 그대로 쓴다", async () => {
  const s = setup();
  try {
    const world = fakeWorld("claude-code");
    const outcome = await runRepeat(s.plan(2, null), s.deps(world));
    const written = readFileSync(join(s.outDir, "summary.md"), "utf8");
    assert.equal(outcome.summaryPath, join(s.outDir, "summary.md"));
    const expected = repeatSummaryMarkdown(
      repeatTitle(readRepeatMeta(s.outDir), "qa"),
      summarizeRepeat(loadRepeatRuns(s.outDir), outcome.spend),
    );
    assert.ok(written.startsWith(expected));
    assert.match(written, /바퀴 2\(p1, p2\), 세션 6/);
    assert.match(written, /claude-code \| haiku \| reply/);
    assert.match(written, /끝까지 돌았다/);
  } finally {
    s.done();
  }
});

test("API 경로인데 --budget-usd 가 없으면 첫 대본 뒤에 멈추고, 쓴 금액을 누계에 한 줄 더한다", async () => {
  const s = setup(['{"at":"2026-11-12T00:00:00Z","label":"proto","usd":0.3}']);
  try {
    const world = fakeWorld("anthropic", 0.002);
    const outcome = await runRepeat(s.plan(2, null), s.deps(world));
    assert.notEqual(outcome.exitCode, 0);
    assert.match(outcome.stopped ?? "", /--budget-usd 가 없어/);
    assert.deepEqual(
      outcome.files.map((f) => f.slice(s.outDir.length + 1)),
      ["p1/a.run.json"],
    );
    assert.equal(methods(world.calls).filter((m) => m === "startStream").length, 1);
    const records = readSpendRecords(s.spendLog);
    assert.equal(records.length, 2);
    assert.equal(records[0]?.usd, 0.3);
    assert.ok(Math.abs((records[1]?.usd ?? 0) - 3 * 0.002) < 1e-9);
    assert.equal(records[1]?.label, "2026-11-13/qa");
    assert.match(readFileSync(join(s.outDir, "summary.md"), "utf8"), /멈춤: .*--budget-usd/);
  } finally {
    s.done();
  }
});

test("이번 실행의 지출이 상한을 넘으면 다음 바퀴 전에 종료 코드 2 로 멈추고 누계에 한 줄 더한다", async () => {
  const s = setup(['{"at":"2026-11-12T00:00:00Z","label":"proto","usd":0.3687}']);
  try {
    const world = fakeWorld("anthropic", 0.001);
    const outcome = await runRepeat(s.plan(3, 0.005), s.deps(world));
    assert.equal(outcome.exitCode, BUDGET_EXIT_CODE);
    assert.match(outcome.stopped ?? "", /상한/);
    assert.ok(outcome.files.every((f) => f.includes("/p1/")));
    assert.equal(outcome.files.length, 3);
    assert.equal(existsSync(join(s.outDir, "p2")), false);
    const records = readSpendRecords(s.spendLog);
    assert.equal(records.length, 2);
    // 보낸 말: 첫 인사 3 + a 2 + b 1 + long-c 2 = 8 호출
    assert.ok(Math.abs((records[1]?.usd ?? 0) - 0.008) < 1e-9);
    assert.equal(outcome.recorded?.usd, records[1]?.usd);
    assert.match(s.logs.join("\n"), /anthropic 0\.0080달러\(8건\)/);
  } finally {
    s.done();
  }
});

test("상한 안이면 끝까지 돌고 끝에 누계에 한 줄 더한다", async () => {
  const s = setup();
  try {
    const world = fakeWorld("anthropic", 0.0001);
    const outcome = await runRepeat(s.plan(2, 0.5), s.deps(world));
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.files.length, 6);
    assert.equal(readSpendRecords(s.spendLog).length, 1);
  } finally {
    s.done();
  }
});

test("이미 바퀴가 든 결과 폴더에는 덮어쓰지 않는다", async () => {
  const s = setup();
  try {
    await runRepeat(s.plan(1, null), s.deps(fakeWorld("claude-code")));
    const world = fakeWorld("claude-code");
    await assert.rejects(runRepeat(s.plan(1, null), s.deps(world)), /이미 바퀴/);
    assert.deepEqual(world.calls, []);
  } finally {
    s.done();
  }
});

test("judgeRepeatRun: 가짜 claude 로 판정하고 summary.md 에 판정 표를 붙인다. 다시 돌려도 판정 절은 하나다", async () => {
  const s = setup();
  const bin = mkdtempSync(join(tmpdir(), "repeat-judge-fake-"));
  try {
    await runRepeat(s.plan(1, null), s.deps(fakeWorld("claude-code")));
    const verdict = Object.fromEntries(JUDGE_FIELDS.map((f) => [f, f === "direct_question" || f === "answers_first"]));
    const out = JSON.stringify({ type: "result", is_error: false, result: "", structured_output: verdict });
    writeFileSync(join(bin, "out.txt"), out);
    const command = join(bin, "claude");
    writeFileSync(command, `#!/bin/sh\ncat > /dev/null\ncat '${join(bin, "out.txt")}'\n`);
    chmodSync(command, 0o755);
    const options = { model: "sonnet", command, attempts: 1, retryDelayMs: 0 };
    const first = await judgeRepeatRun(s.outDir, options);
    // 답: a 2, b 1, long-c 2
    assert.equal(first.tally.total, 5);
    assert.ok(existsSync(join(s.outDir, "p1", "a.judge.json")));
    await judgeRepeatRun(s.outDir, options);
    const summary = readFileSync(join(s.outDir, "summary.md"), "utf8");
    assert.equal(summary.match(/^## 판정$/gm)?.length, 1);
    assert.equal(summary.match(/^# /gm)?.length, 1);
    assert.match(summary, /- 직접 질문 턴: 첫 문장 답 5\/5/);
    assert.match(summary, /## 호출과 지출/);
  } finally {
    rmSync(bin, { recursive: true, force: true });
    s.done();
  }
});

test("judgeRepeatRun: 바퀴 폴더가 없으면 판정자를 부르지 않고 던진다", async () => {
  const s = setup();
  try {
    await assert.rejects(judgeRepeatRun(s.dir, { model: "sonnet", command: "/없는/claude" }), /바퀴 폴더/);
  } finally {
    s.done();
  }
});
