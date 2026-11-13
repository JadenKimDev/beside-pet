// `repeat` 의 지출 집계와 상한 판단. API 로 쓴 돈의 누계는 2달러를 넘기지 않는다(사용자 결정 2026-11-12).
//
// - 집계는 sandbox DB 의 `llm_call_costs` 뷰(비용은 DB 가 단가표로 구한다)에서 시작 시각 뒤의 행을 공급자·모델·종류별로
//   센다(`arc-db.ts` 의 `spendSince`). 본문 칸은 llm_calls 에 없고, 쿼리도 수와 토큰과 비용만 고른다.
// - 누계 기록(`outputs/chat-eval/api-spend.jsonl`)은 한 줄에 `{"at", "label", "usd"}` 이고 덧붙이기만 한다. 고치거나 지우지 않는다.
// - 판단 함수는 순수하다. 실행기(S5)가 결과를 보고 멈추고 종료 코드를 정한다.

import { appendFileSync, existsSync, readFileSync } from "node:fs";

/** API 로 쓴 돈의 누계 상한(USD). 사용자 결정 2026-11-12. */
export const CUMULATIVE_LIMIT_USD = 2;

/** 상한으로 멈출 때의 종료 코드(PRD "`repeat`"). */
export const BUDGET_EXIT_CODE = 2;

/** 비용이 붙는 공급자. 이 공급자의 행만 누계와 상한에 든다. */
export const PAID_PROVIDER = "anthropic";

/** 공급자·모델·종류 하나의 집계. */
export type SpendRow = {
  provider: string;
  model: string;
  purpose: string;
  calls: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  usd: number;
};

/** 시작 시각 뒤의 호출과 지출. */
export type SpendSummary = {
  since: string;
  rows: SpendRow[];
  totalUsd: number;
  anthropicUsd: number;
  anthropicCalls: number;
};

/** `SPEND_SQL` 이 돌려주는 행. count·sum 은 bigint·numeric 이라 pg 가 문자열로 준다. */
export type SpendDbRow = {
  provider: string;
  model: string;
  purpose: string;
  calls: string | number;
  failed: string | number;
  input_tokens: string | number | null;
  output_tokens: string | number | null;
  cost_usd: string | number | null;
};

/** `$1` 은 시작 시각. 본문 칸은 고르지 않는다. */
export const SPEND_SQL = `SELECT provider, model, purpose,
       count(*) AS calls,
       count(*) FILTER (WHERE outcome <> 'ok') AS failed,
       COALESCE(sum(input_tokens), 0) AS input_tokens,
       COALESCE(sum(output_tokens), 0) AS output_tokens,
       COALESCE(sum(cost_usd), 0) AS cost_usd
  FROM llm_call_costs
 WHERE at >= $1
 GROUP BY provider, model, purpose
 ORDER BY provider, model, purpose`;

/** DB 행을 집계로 바꾼다. 같은 묶음이 여러 번 오면 더한다. */
export function summarizeSpend(rows: readonly SpendDbRow[], since: string): SpendSummary {
  const merged = new Map<string, SpendRow>();
  for (const row of rows) {
    const key = `${row.provider}\u0000${row.model}\u0000${row.purpose}`;
    const current = merged.get(key) ?? {
      provider: row.provider,
      model: row.model,
      purpose: row.purpose,
      calls: 0,
      failed: 0,
      inputTokens: 0,
      outputTokens: 0,
      usd: 0,
    };
    current.calls += Number(row.calls);
    current.failed += Number(row.failed);
    current.inputTokens += Number(row.input_tokens ?? 0);
    current.outputTokens += Number(row.output_tokens ?? 0);
    current.usd += Number(row.cost_usd ?? 0);
    merged.set(key, current);
  }
  const sorted = [...merged.values()].sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model) || a.purpose.localeCompare(b.purpose),
  );
  const paid = sorted.filter((row) => row.provider === PAID_PROVIDER);
  return {
    since,
    rows: sorted,
    totalUsd: sum(sorted.map((row) => row.usd)),
    anthropicUsd: sum(paid.map((row) => row.usd)),
    anthropicCalls: sum(paid.map((row) => row.calls)),
  };
}

/** 판단: 계속하거나, 사유와 함께 멈춘다. */
export type SpendDecision = { ok: true } | { ok: false; reason: string };

/**
 * 시작 전: 누계 기록의 합 + 이번 상한이 누계 상한을 넘으면 시작하지 않는다(한 턴도 보내지 않는다).
 * 상한이 없으면(개발 경로로 여긴다) 막지 않는다. API 경로인데 상한이 없는 것은 첫 대본 뒤 `checkBudgetPresent` 가 막는다.
 */
export function checkStart(recordedUsd: number, budgetUsd: number | null): SpendDecision {
  if (budgetUsd === null) return { ok: true };
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) {
    return { ok: false, reason: `--budget-usd 는 0 보다 큰 금액이어야 합니다(받은 값 ${budgetUsd})` };
  }
  const planned = recordedUsd + budgetUsd;
  if (planned > CUMULATIVE_LIMIT_USD) {
    return {
      ok: false,
      reason: `API 지출 누계 ${usd(recordedUsd)} 에 이번 상한 ${usd(budgetUsd)} 를 더하면 ${usd(planned)} 로 누계 상한 ${usd(CUMULATIVE_LIMIT_USD)} 를 넘어 시작하지 않습니다`,
    };
  }
  return { ok: true };
}

/** 첫 대본 뒤: 유료 공급자의 호출이 생겼는데 상한이 없으면 멈춘다. */
export function checkBudgetPresent(spend: SpendSummary, budgetUsd: number | null): SpendDecision {
  if (budgetUsd === null && spend.anthropicCalls > 0) {
    return {
      ok: false,
      reason: `서버가 API 경로(${PAID_PROVIDER})로 ${spend.anthropicCalls}번 호출했는데 --budget-usd 가 없어 멈춥니다(이번 실행 지출 ${usd(spend.anthropicUsd)})`,
    };
  }
  return { ok: true };
}

/** 바퀴 시작 전: 이번 실행의 유료 지출이 상한을 넘었으면 멈춘다(종료 코드 `BUDGET_EXIT_CODE`). */
export function checkBudget(spend: SpendSummary, budgetUsd: number | null): SpendDecision {
  if (budgetUsd !== null && spend.anthropicUsd > budgetUsd) {
    return {
      ok: false,
      reason: `이번 실행의 API 지출 ${usd(spend.anthropicUsd)} 가 상한 ${usd(budgetUsd)} 를 넘어 멈춥니다`,
    };
  }
  return { ok: true };
}

/** 누계 기록의 한 줄. */
export type SpendRecord = { at: string; label: string; usd: number };

/** 누계 기록의 줄들. 파일이 없으면 빈 목록. 깨진 줄이 있으면 던진다(상한을 어림으로 넘기지 않으려고). */
export function readSpendRecords(path: string): SpendRecord[] {
  if (!existsSync(path)) return [];
  const records: SpendRecord[] = [];
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.trim() === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`${path} 의 ${index + 1}번째 줄이 JSON 이 아닙니다`);
    }
    const record = parsed as Partial<SpendRecord>;
    if (typeof record.usd !== "number" || !Number.isFinite(record.usd)) {
      throw new Error(`${path} 의 ${index + 1}번째 줄에 금액(usd)이 없습니다`);
    }
    records.push({ at: String(record.at ?? ""), label: String(record.label ?? ""), usd: record.usd });
  });
  return records;
}

/** 누계 기록의 합(USD). */
export function recordedSpendUsd(path: string): number {
  return sum(readSpendRecords(path).map((record) => record.usd));
}

/** 누계 기록에 한 줄 덧붙인다. 기존 줄은 건드리지 않는다. */
export function appendSpendRecord(path: string, record: SpendRecord): void {
  if (!Number.isFinite(record.usd) || record.usd < 0)
    throw new Error(`누계 기록에 적을 금액이 잘못됐습니다(${record.usd})`);
  let prefix = "";
  if (existsSync(path)) {
    const text = readFileSync(path, "utf8");
    if (text !== "" && !text.endsWith("\n")) prefix = "\n";
  }
  appendFileSync(path, `${prefix}${JSON.stringify({ at: record.at, label: record.label, usd: record.usd })}\n`);
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function usd(value: number): string {
  return `${value.toFixed(4)}달러`;
}
