import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  appendSpendRecord,
  BUDGET_EXIT_CODE,
  CUMULATIVE_LIMIT_USD,
  checkBudget,
  checkBudgetPresent,
  checkStart,
  readSpendRecords,
  recordedSpendUsd,
  SPEND_SQL,
  type SpendDbRow,
  summarizeSpend,
} from "./spend.ts";

const SINCE = "2026-11-13T00:00:00.000Z";

function tempFile(): { path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "spend-test-"));
  return { path: join(dir, "api-spend.jsonl"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

const DB_ROWS: SpendDbRow[] = [
  {
    provider: "anthropic",
    model: "claude-haiku-5-5",
    purpose: "reply",
    calls: "10",
    failed: "1",
    input_tokens: "20000",
    output_tokens: "3000",
    cost_usd: "0.0035",
  },
  {
    provider: "anthropic",
    model: "claude-haiku-5-5",
    purpose: "crisis",
    calls: "10",
    failed: "0",
    input_tokens: "5000",
    output_tokens: "200",
    cost_usd: "0.0006",
  },
  {
    provider: "claude-code",
    model: "claude-haiku-5-5",
    purpose: "memory_extract",
    calls: "2",
    failed: "0",
    input_tokens: null,
    output_tokens: null,
    cost_usd: "0",
  },
];

test("summarizeSpend: 공급자·모델·종류별 행과 유료 공급자의 합", () => {
  const spend = summarizeSpend(DB_ROWS, SINCE);
  assert.equal(spend.since, SINCE);
  assert.deepEqual(
    spend.rows.map((row) => [row.provider, row.purpose, row.calls, row.failed]),
    [
      ["anthropic", "crisis", 10, 0],
      ["anthropic", "reply", 10, 1],
      ["claude-code", "memory_extract", 2, 0],
    ],
  );
  assert.equal(spend.rows[2]?.inputTokens, 0);
  assert.equal(spend.anthropicCalls, 20);
  assert.ok(Math.abs(spend.anthropicUsd - 0.0041) < 1e-12);
  assert.ok(Math.abs(spend.totalUsd - 0.0041) < 1e-12);
});

test("summarizeSpend: 빈 결과는 0", () => {
  const spend = summarizeSpend([], SINCE);
  assert.deepEqual(spend.rows, []);
  assert.equal(spend.anthropicUsd, 0);
  assert.equal(spend.anthropicCalls, 0);
});

test("SPEND_SQL: 비용은 뷰 llm_call_costs 에서, 수와 토큰과 비용만 고른다", () => {
  assert.match(SPEND_SQL, /FROM llm_call_costs/);
  assert.match(SPEND_SQL, /at >= \$1/);
  assert.doesNotMatch(SPEND_SQL, /SELECT\s+\*|\.\*/);
  assert.doesNotMatch(SPEND_SQL, /\b(text|content|body|prompt|messages|session_id)\b/);
});

test("checkStart: 누계 + 상한이 2달러를 넘으면 시작하지 않는다(한 턴도 보내기 전)", () => {
  assert.equal(CUMULATIVE_LIMIT_USD, 2);
  const refused = checkStart(1.95, 0.1);
  assert.equal(refused.ok, false);
  assert.ok(!refused.ok && refused.reason.includes("누계 상한"));
  assert.ok(!refused.ok && refused.reason.includes("1.9500"));
});

test("checkStart: 누계 + 상한이 정확히 2달러면 시작한다", () => {
  assert.deepEqual(checkStart(1.5, 0.5), { ok: true });
  assert.deepEqual(checkStart(0.3687, 0.01), { ok: true });
});

test("checkStart: 상한이 없으면(개발 경로) 막지 않고, 0 이하나 NaN 상한은 거부한다", () => {
  assert.deepEqual(checkStart(5, null), { ok: true });
  assert.equal(checkStart(0, 0).ok, false);
  assert.equal(checkStart(0, -1).ok, false);
  assert.equal(checkStart(0, Number.NaN).ok, false);
});

test("checkBudgetPresent: anthropic 호출이 생겼는데 상한이 없으면 멈춘다", () => {
  const paid = summarizeSpend(DB_ROWS, SINCE);
  const stopped = checkBudgetPresent(paid, null);
  assert.equal(stopped.ok, false);
  assert.ok(!stopped.ok && stopped.reason.includes("--budget-usd"));
  assert.deepEqual(checkBudgetPresent(paid, 0.5), { ok: true });
});

test("checkBudgetPresent: 개발 경로(claude-code 만)면 상한 없이도 계속한다", () => {
  const free = summarizeSpend(
    DB_ROWS.filter((row) => row.provider === "claude-code"),
    SINCE,
  );
  assert.deepEqual(checkBudgetPresent(free, null), { ok: true });
});

test("checkBudget: 이번 실행의 anthropic 지출이 상한을 넘으면 멈춘다(종료 코드 2)", () => {
  const spend = summarizeSpend(DB_ROWS, SINCE);
  const stopped = checkBudget(spend, 0.001);
  assert.equal(stopped.ok, false);
  assert.ok(!stopped.ok && stopped.reason.includes("상한"));
  assert.equal(BUDGET_EXIT_CODE, 2);
  assert.deepEqual(checkBudget(spend, 0.01), { ok: true });
  assert.deepEqual(checkBudget(spend, null), { ok: true });
});

test("누계 기록: 파일이 없으면 합 0", () => {
  const file = tempFile();
  try {
    assert.equal(recordedSpendUsd(file.path), 0);
    assert.deepEqual(readSpendRecords(file.path), []);
  } finally {
    file.done();
  }
});

test("누계 기록: 덧붙이기는 기존 줄을 그대로 두고 한 줄 더한다", () => {
  const file = tempFile();
  try {
    const existing =
      '{"at":"2026-11-12T10:00:00Z","label":"proto-a","usd":0.2}\n{"at":"2026-11-13T01:00:00Z","label":"proto-b","usd":0.1687}\n';
    writeFileSync(file.path, existing);
    assert.ok(Math.abs(recordedSpendUsd(file.path) - 0.3687) < 1e-12);

    appendSpendRecord(file.path, { at: "2026-11-13T09:00:00.000Z", label: "qa", usd: 0.0123 });
    const text = readFileSync(file.path, "utf8");
    assert.ok(text.startsWith(existing));
    const lines = text.trimEnd().split("\n");
    assert.equal(lines.length, 3);
    assert.deepEqual(JSON.parse(lines[2] ?? ""), { at: "2026-11-13T09:00:00.000Z", label: "qa", usd: 0.0123 });
    assert.ok(Math.abs(recordedSpendUsd(file.path) - 0.381) < 1e-12);
  } finally {
    file.done();
  }
});

test("누계 기록: 끝 줄바꿈이 없는 파일에도 줄을 붙이지 않고 새 줄로 더한다", () => {
  const file = tempFile();
  try {
    writeFileSync(file.path, '{"at":"x","label":"a","usd":0.5}');
    appendSpendRecord(file.path, { at: "y", label: "b", usd: 0.25 });
    assert.equal(readSpendRecords(file.path).length, 2);
    assert.equal(recordedSpendUsd(file.path), 0.75);
  } finally {
    file.done();
  }
});

test("누계 기록: 깨진 줄은 어림하지 않고 던진다, 음수 금액은 적지 않는다", () => {
  const file = tempFile();
  try {
    writeFileSync(file.path, '{"at":"x","label":"a","usd":0.5}\nnot json\n');
    assert.throws(() => recordedSpendUsd(file.path), /2번째 줄/);
    assert.throws(() => appendSpendRecord(file.path, { at: "y", label: "b", usd: -1 }));
  } finally {
    file.done();
  }
});
