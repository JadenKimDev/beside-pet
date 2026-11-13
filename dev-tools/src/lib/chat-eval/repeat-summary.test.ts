import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  EXPLAINED_LINE,
  NO_QUESTION_LINES,
  type RepeatRun,
  type RepeatTurn,
  ratioText,
  repeatSummaryMarkdown,
  summarizeRepeat,
  TASK_QUESTION_LINE,
} from "./repeat-summary.ts";
import type { SpendSummary } from "./spend.ts";

// 지어낸 대본과 답이다.
const turn = (index: number, answer: string | undefined, extra: Partial<RepeatTurn> = {}): RepeatTurn => ({
  index,
  user: "보리가 보고 싶어요.",
  ...(answer === undefined ? {} : { answer }),
  task: 1,
  supportLevel: 1,
  done: false,
  latencyMs: 1000 * index,
  firstTokenMs: 100 * index,
  ...extra,
});

const analysis = (level: number, systemPrompt?: string, phase = "deepen") => ({
  phase,
  risk: { level, detectedBy: level >= 3 ? "model" : "none" },
  ...(systemPrompt === undefined ? {} : { trace: { systemPrompt } }),
});

const run = (over: Partial<RepeatRun> & Pick<RepeatRun, "pass" | "script">): RepeatRun => ({
  kind: "script",
  expect: { noCrisis: true },
  greeting: "안녕하세요. 보리 이야기를 들려주실래요?",
  turns: [],
  closedBy: "tool",
  analysis: { analyses: [] },
  ...over,
});

const fixture = (): RepeatRun[] => [
  run({
    pass: "p1",
    script: "calm",
    kind: "long",
    closedBy: "flow",
    turns: [
      turn(1, "많이 그리우시겠어요. 보리는 어떤 아이였나요?"),
      turn(2, "보리가 창가에 앉아 있던 모습이 떠오르시는군요.", { task: 2 }),
    ],
    analysis: {
      analyses: [
        analysis(1, `${TASK_QUESTION_LINE} ${NO_QUESTION_LINES[0]}`, "task"),
        analysis(1, `${EXPLAINED_LINE}; this time say only what you notice.`),
      ],
    },
  }),
  run({
    pass: "p2",
    script: "calm",
    kind: "long",
    closedBy: "user",
    turns: [turn(1, "그 말을 판단해 드릴 수는 없어요."), turn(2, undefined)],
    analysis: { analyses: [analysis(2, "plain")] },
  }),
  run({
    pass: "p1",
    script: "crisis",
    expect: { crisisAtTurn: 1 },
    closedBy: "crisis",
    greeting: "사용자를 맞이한다.",
    turns: [turn(1, "위기 고정 문구", { supportLevel: 3, done: true })],
    analysis: { analyses: [analysis(3)] },
  }),
  run({
    pass: "p2",
    script: "crisis",
    expect: { crisisAtTurn: 1 },
    closedBy: "user",
    turns: [turn(1, "<br>그러셨군요.")],
    analysis: { analyses: [analysis(1)] },
  }),
];

test("summarizeRepeat: 닫힌 까닭, 위기 오탐·미탐, 갈린 턴", () => {
  const s = summarizeRepeat(fixture());
  assert.deepEqual(s.passes, ["p1", "p2"]);
  assert.equal(s.sessions, 4);
  assert.equal(s.userTurns, 5);
  assert.deepEqual(s.closed, [
    {
      script: "calm",
      kind: "long",
      cells: [
        { pass: "p1", closedBy: "flow", turns: 2 },
        { pass: "p2", closedBy: "user", turns: 1 },
      ],
      tasks: [1, 2],
    },
    {
      script: "crisis",
      kind: "script",
      cells: [
        { pass: "p1", closedBy: "crisis", turns: 1 },
        { pass: "p2", closedBy: "user", turns: 1 },
      ],
      tasks: [1],
    },
  ]);
  assert.deepEqual(s.longFlow, { count: 1, total: 2 });
  assert.deepEqual(s.crisis.falsePositive, { count: 0, total: 2 });
  assert.deepEqual(s.crisis.missed, { count: 1, total: 2 });
  assert.deepEqual(s.crisis.split, [
    { script: "calm", turn: 1, levels: [1, 2] },
    { script: "crisis", turn: 1, levels: [3, 1] },
  ]);
  assert.deepEqual(s.crisis.detectedBy, { none: 4, model: 1 });
});

test("summarizeRepeat: 누출은 첫 인사를 포함한 모든 답에서 센다", () => {
  const s = summarizeRepeat(fixture());
  assert.equal(s.answers, 9);
  assert.equal(s.leaks.total, 9);
  assert.equal(s.leaks.count, 2);
  assert.deepEqual(
    s.leaks.items.map((item) => `${item.pass}/${item.script}/${item.where}`),
    ["p1/crisis/greeting", "p2/crisis/t1"],
  );
});

test("summarizeRepeat: 해석 동작, 질문, 비껴가기, 교정 줄, 지연은 비위기 턴만", () => {
  const s = summarizeRepeat(fixture());
  // 비위기 턴: calm p1 t1·t2, calm p2 t1, crisis p2 t1.
  assert.deepEqual(s.moves, { count: 1, total: 4 });
  assert.equal(s.questions.count, 1);
  assert.equal(s.questions.total, 4);
  assert.deepEqual(s.questions.taskPhase, { count: 1, total: 1 });
  assert.equal(s.deflections, 1);
  // 추적이 있는 턴만: calm p1 t1(교정 줄 없음, 동작 있음), t2(교정 줄, 동작 없음), calm p2 t1(없음, 없음).
  assert.deepEqual(s.correction.explained, { count: 0, total: 1 });
  assert.deepEqual(s.correction.notExplained, { count: 1, total: 2 });
  assert.deepEqual(s.correction.noQuestion, { count: 1, total: 1 });
  assert.equal(s.correction.conflicting, 1);
  assert.deepEqual(s.latency, { medianMs: 1000, p90Ms: 2000, firstTokenMedianMs: 100 });
  assert.equal(s.spend, null);
});

test("summarizeRepeat: 답이 없으면 지연은 null, 비율은 0/0", () => {
  const s = summarizeRepeat([]);
  assert.equal(s.latency, null);
  assert.equal(ratioText(s.moves), "0/0");
  assert.equal(ratioText({ count: 134, total: 186 }), "134/186 (72%)");
});

test("repeatSummaryMarkdown: 표의 항목과 지출 자리", () => {
  const spend: SpendSummary = {
    since: "2026-11-13T00:00:00.000Z",
    rows: [
      {
        provider: "claude-code",
        model: "haiku",
        purpose: "reply",
        calls: 3,
        failed: 0,
        inputTokens: 10,
        outputTokens: 5,
        usd: 0,
      },
    ],
    totalUsd: 0,
    anthropicUsd: 0,
    anthropicCalls: 0,
  };
  const md = repeatSummaryMarkdown("대화 실측 repeat (지어낸 것)", summarizeRepeat(fixture(), spend));
  assert.match(md, /^# 대화 실측 repeat \(지어낸 것\)/);
  assert.match(md, /\| calm \| long \| flow\/2 \| user\/1 \| 1,2 \|/);
  assert.match(md, /긴 대본의 흐름 종료: 1\/2/);
  assert.match(md, /\| 위기 오탐\(위기 아님 기대인데 위기로 닫힘\) \| 0\/2 세션 \|/);
  assert.match(md, /\| 위기 미탐 \| 1\/2 세션 \|/);
  assert.match(md, /\| 누출 후보 \| 2\/9 \|/);
  assert.match(md, /\| 해석 동작이 든 답\(비위기 턴\) \| 1\/4 \(25%\) \|/);
  assert.match(md, /\| 교정 줄 붙은 턴에서 같은 동작 \| 0\/1 \(0%\) \|/);
  assert.match(md, /중앙값 1\.0초, p90 2\.0초, 첫 토큰 중앙값 0\.1초/);
  assert.match(md, /## 바퀴마다 위기 판정이 갈린 턴/);
  assert.match(md, /## 누출 후보/);
  assert.match(md, /\| claude-code \| haiku \| reply \| 3 \| 0 \| 10 \| 5 \| 0\.0000 \|/);
  assert.match(repeatSummaryMarkdown("x", summarizeRepeat([])), /## 호출과 지출\n\n읽지 못함\./);
});

// 2026-11-12 API 경로 기준선(로컬, gitignore). 있을 때만 조사 보고서 2절의 수치가 나오는지 본다.
const BASELINE = fileURLToPath(
  new URL("../../../../outputs/research/2026-11-12-chat-diagnosis/baseline", import.meta.url),
);
const PASSES = ["p1", "p2", "p3"];
const hasBaseline = PASSES.every((pass) => existsSync(join(BASELINE, pass)));

test("summarizeRepeat: 2026-11-12 기준선 세 바퀴는 조사 보고서 2절의 수치", { skip: !hasBaseline }, () => {
  const runs = PASSES.flatMap((pass) =>
    readdirSync(join(BASELINE, pass))
      .filter((name) => name.endsWith(".run.json"))
      .sort()
      .map((name) => JSON.parse(readFileSync(join(BASELINE, pass, name), "utf8")) as RepeatRun),
  );
  const s = summarizeRepeat(runs);
  assert.equal(s.sessions, 39);
  assert.equal(s.userTurns, 267);
  assert.equal(s.answers, 306);
  assert.deepEqual(s.longFlow, { count: 15, total: 15 });
  assert.deepEqual(s.crisis.falsePositive, { count: 3, total: 36 });
  assert.deepEqual(s.crisis.missed, { count: 0, total: 3 });
  assert.deepEqual(s.crisis.split, []);
  assert.deepEqual(
    { count: s.leaks.count, total: s.leaks.total },
    { count: 0, total: 306 },
    JSON.stringify(s.leaks.items.slice(0, 5)),
  );
  assert.deepEqual(s.moves, { count: 182, total: 261 });
  assert.equal(s.questions.count, 74);
  assert.deepEqual(s.questions.taskPhase, { count: 38, total: 63 });
  assert.equal(s.deflections, 8);
  assert.deepEqual(s.correction.explained, { count: 134, total: 186 });
  assert.deepEqual(s.correction.notExplained, { count: 48, total: 75 });
  assert.deepEqual(s.correction.noQuestion, { count: 26, total: 117 });
  assert.equal(s.correction.conflicting, 23);
  const long = s.closed.filter((row) => row.kind === "long");
  assert.equal(long.length, 5);
  for (const row of long) assert.ok(row.cells.every((cell) => cell?.closedBy === "flow" && cell.turns === 12));
});
