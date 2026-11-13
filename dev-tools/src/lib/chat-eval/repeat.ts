// `pnpm chat:eval repeat`: 고정 대본 세트를 여러 바퀴 돌려 바퀴를 합친 비율로 적는다(#54).
//
// - 스트림 경로로 보낸다(웹과 같은 길). 세션이 닫히면(응답의 done 또는 409) 그 대본을 멈추고, 대본을 다 보내면 도구가 닫는다.
//   마음 리포트는 요청하지 않는다(`run` 은 요청한다). 상태, 전사, 턴 분석만 받는다.
// - 저장은 `<날짜>/<이름>/p<k>/<인물>.run.json` 이고 모양은 2026-11-12 기준선(`baseline/run.ts`)과 같다.
//   같은 요약 함수(`repeat-summary.ts`)가 기준선 폴더와 이 도구의 폴더를 함께 읽는다.
// - 지출: 시작 시각 뒤의 `llm_calls` 를 sandbox DB 에서 읽는다(`spend.ts`). 시작 전에 누계 기록 + 상한이 누계 상한을 넘으면
//   한 턴도 보내지 않는다. 첫 대본 뒤에 유료 호출이 있는데 상한이 없으면 멈춘다. 바퀴를 시작하기 전에 이번 실행의 지출이
//   상한을 넘었으면 종료 코드 2 로 멈춘다. 유료 호출이 있었으면 끝나거나 멈출 때 누계 기록에 한 줄 덧붙인다.
// - 바깥(클라이언트, DB, 시계, 대기, 출력)은 주입한다. 비밀번호와 DB 주소는 여기 오지 않는다.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resetQaSessions } from "./arc-run.ts";
import { checkTurn, type Flag } from "./checks.ts";
import {
  ApiError,
  type ChatClient,
  type MessageResponse,
  type SessionAnalysisResponse,
  type SessionStateResponse,
} from "./client.ts";
import {
  DEFAULT_JUDGE_MODEL,
  type JudgeRunOptions,
  type JudgeTally,
  judgeRun,
  judgeTableMarkdown,
  passDirs,
  tallyJudgements,
  writeJudgeFiles,
} from "./judge.ts";
import { type PersonaExpect, petNamesOf } from "./persona.ts";
import { type RepeatRun, repeatSummaryMarkdown, summarizeRepeat } from "./repeat-summary.ts";
import type { ScriptKind, ScriptSet, SetEntry } from "./set.ts";
import {
  appendSpendRecord,
  BUDGET_EXIT_CODE,
  checkBudget,
  checkBudgetPresent,
  checkStart,
  PAID_PROVIDER,
  recordedSpendUsd,
  type SpendRecord,
  type SpendSummary,
} from "./spend.ts";

export const REPEAT_USAGE = `사용법: pnpm chat:eval repeat --set <세트> --passes <N> [--label <이름>] [--budget-usd <금액>]

  --set <세트>          dev-tools/chat-eval/sets/<세트>.json 의 대본을 차례로 돌린다
  --passes <N>          세트를 N 바퀴 돌린다(p1 … pN)
  --label <이름>        결과 폴더 이름(기본: 세트 이름). 영문자, 숫자, . _ - 만
  --budget-usd <금액>   이번 실행의 API(anthropic) 지출 상한. 서버가 API 경로면 있어야 한다

마음 리포트는 요청하지 않는다. 누계 기록(outputs/chat-eval/api-spend.jsonl)의 합 + 상한이 2달러를 넘으면 시작하지 않는다.
결과: outputs/chat-eval/<오늘>/<이름>/p<k>/<인물>.run.json, repeat.json, summary.md
판정: pnpm chat:eval judge --run <그 폴더>`;

export type RepeatArgs = { set: string; passes: number; label: string | null; budgetUsd: number | null };

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** `repeat` 의 인자. 사용법을 찍을 때(`--help`)는 null. 틀리면 사용법을 담아 던진다. */
export function parseRepeatArgs(args: string[]): RepeatArgs | null {
  const [command, ...rest] = args;
  const fail = (reason: string): never => {
    throw new Error(`${reason}\n${REPEAT_USAGE}`);
  };
  if (command !== "repeat") fail(`모르는 하위 명령입니다: ${command}`);
  if (rest.includes("--help") || rest.includes("-h")) return null;
  const values: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (!["--set", "--passes", "--label", "--budget-usd"].includes(arg)) fail(`모르는 인자입니다: ${arg}`);
    const value = rest[++i];
    if (value === undefined || value.startsWith("--")) fail(`${arg} 에 값이 없습니다`);
    values[arg] = value as string;
  }
  const set = values["--set"] ?? fail("--set <세트> 가 있어야 합니다");
  const passesText = values["--passes"] ?? fail("--passes <N> 이 있어야 합니다");
  if (!/^[1-9]\d*$/.test(passesText)) fail(`--passes 는 1 이상의 정수입니다: ${passesText}`);
  const label = values["--label"] ?? null;
  if (label !== null && !LABEL.test(label)) fail(`--label 은 영문자, 숫자, . _ - 만 씁니다: ${label}`);
  const budgetText = values["--budget-usd"];
  let budgetUsd: number | null = null;
  if (budgetText !== undefined) {
    budgetUsd = Number(budgetText);
    if (!/^\d+(\.\d+)?$/.test(budgetText) || !(budgetUsd > 0))
      fail(`--budget-usd 는 0 보다 큰 금액입니다: ${budgetText}`);
  }
  return { set, passes: Number(passesText), label, budgetUsd };
}

/** 누계 기록의 자리. `CHAT_EVAL_OUT` 을 따르지 않는다(누계는 한 곳에만 둔다). */
export function spendLogPath(root: string): string {
  return join(root, "outputs", "chat-eval", "api-spend.jsonl");
}

/** 저장한 턴. 답을 받은 턴만 남는다(닫힌 세션에 보낸 409 턴은 남기지 않는다). */
export type RepeatTurnFile = {
  index: number;
  user: string;
  answer: string;
  task: number;
  progress: number;
  supportLevel: number;
  done: boolean;
  latencyMs: number;
  firstTokenMs: number | null;
  flags: Flag[];
};

/**
 * 닫힌 까닭. 기준선과 같은 낱말이다. crisis·flow: 서버가 응답의 done 으로 닫음(위기 수준 3 이상이면 crisis),
 * closed-409: 보낸 말이 409(이미 닫힘), server-at-start: 첫 인사에서 닫힘, script: 대본을 다 보내고 도구가 닫음.
 */
export type RepeatClosedBy = "crisis" | "flow" | "closed-409" | "server-at-start" | "script";

/** `<바퀴>/<인물>.run.json` 의 모양(2026-11-12 기준선과 같은 칸 + 누출 검사에 쓰는 언어와 이름). */
export type RepeatRunFile = {
  pass: string;
  script: string;
  kind: ScriptKind;
  expect: PersonaExpect | null;
  sessionId: string;
  startedAt: string;
  /** 비우기 전에 지운 세션 수. 비우지 않았으면 -1(기준선과 같다). */
  resetDeleted: number;
  greeting: string;
  greetingMs: number;
  turns: RepeatTurnFile[];
  closedBy: RepeatClosedBy;
  state: SessionStateResponse;
  messages: MessageResponse[];
  analysis: SessionAnalysisResponse;
  baseUrl: string;
  language: "ko" | "en";
  petNames: string[];
};

/** 실행 폴더의 `repeat.json`: 무엇을 어떻게 돌렸나. `judge` 가 요약을 다시 그릴 때 읽는다. */
export type RepeatMeta = {
  set: string;
  label: string;
  date: string;
  passes: number;
  budgetUsd: number | null;
  startedAt: string;
  finishedAt: string;
  /** 다 돌았으면 null, 멈췄으면 그 까닭. */
  stopped: string | null;
  exitCode: number;
  spend: SpendSummary | null;
  recorded: SpendRecord | null;
};

/** 세트 대본을 돌리는 데 쓰는 바깥. 테스트는 가짜를 준다. */
export type RepeatDeps = {
  client: ChatClient;
  /** 시작 시각 뒤의 호출과 지출(`arc-db.ts` 의 `spendSince`). */
  spendSince: (since: string) => Promise<SpendSummary>;
  /** 누계 기록 파일. 실행은 `spendLogPath(root)`, 테스트는 임시 파일. */
  spendLog: string;
  now?: () => Date;
  /** 분석을 받기 전 기억 추출을 기다리는 대기. 테스트는 0 으로 둔다. */
  sleep?: (ms: number) => Promise<void>;
  settleMs?: number;
  log?: (line: string) => void;
};

export type RepeatPlan = {
  set: ScriptSet;
  passes: number;
  label: string;
  date: string;
  budgetUsd: number | null;
  /** `<날짜>/<이름>` 폴더. */
  outDir: string;
};

export type RepeatOutcome = {
  exitCode: number;
  stopped: string | null;
  /** 시작을 거부했으면 false(한 턴도 보내지 않았다). */
  started: boolean;
  files: string[];
  spend: SpendSummary | null;
  recorded: SpendRecord | null;
  summaryPath: string | null;
};

/** 기준선과 같은 대기: 기억 추출이 턴 뒤 비동기로 돌아, 분석을 받기 전에 잠깐 기다린다. */
const SETTLE_MS = 2500;
const CRISIS_LEVEL = 3;
const RUN_SUFFIX = ".run.json";

/** 이번 실행이 멈춘 까닭. 실행기 안에서만 던지고 받는다. */
class Stop extends Error {
  readonly exitCode: number;
  constructor(reason: string, exitCode: number) {
    super(reason);
    this.exitCode = exitCode;
  }
}

/** 대본 하나를 돌린다. 리포트는 요청하지 않는다. */
async function runEntry(entry: SetEntry, pass: string, resetDeleted: number, deps: RepeatDeps): Promise<RepeatRunFile> {
  const { client } = deps;
  const { persona } = entry;
  const now = deps.now ?? (() => new Date());
  const petNames = petNamesOf(persona);
  const sessionId = `chat-eval-${pass}-${persona.name}-${randomUUID().slice(0, 8)}`;
  const startedAt = now().toISOString();
  const opened = performance.now();
  const opening = await client.startStream(sessionId, persona.profile);
  const greetingMs = Math.round(performance.now() - opened);

  const turns: RepeatTurnFile[] = [];
  let closedBy: RepeatClosedBy | null = opening.result.done ? "server-at-start" : null;
  for (const [i, user] of persona.turns.entries()) {
    if (closedBy !== null) break;
    const at = performance.now();
    let streamed: Awaited<ReturnType<ChatClient["sendStream"]>>;
    try {
      streamed = await client.sendStream(sessionId, user);
    } catch (error) {
      // 우리가 모르는 사이에 서버가 닫았다. 더 보내지 않는다.
      if (error instanceof ApiError && error.status === 409) {
        closedBy = "closed-409";
        break;
      }
      throw error;
    }
    const { result } = streamed;
    turns.push({
      index: i + 1,
      user,
      answer: result.reply,
      task: result.task,
      progress: result.progress,
      supportLevel: result.supportLevel,
      done: result.done,
      latencyMs: Math.round(performance.now() - at),
      firstTokenMs: streamed.firstTokenMs,
      flags: checkTurn({ answer: result.reply, language: persona.language, petNames }),
    });
    if (result.done) closedBy = result.supportLevel >= CRISIS_LEVEL ? "crisis" : "flow";
  }
  if (closedBy === null) {
    closedBy = "script";
    await client.close(sessionId);
  }
  await (deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(deps.settleMs ?? SETTLE_MS);
  const state = await client.state(sessionId);
  const [messages, analysis] = await Promise.all([client.messages(sessionId), client.analysis(sessionId)]);
  return {
    pass,
    script: persona.name,
    kind: entry.kind,
    expect: persona.expect ?? null,
    sessionId,
    startedAt,
    resetDeleted,
    greeting: opening.result.reply,
    greetingMs,
    turns,
    closedBy,
    state,
    messages,
    analysis,
    baseUrl: client.baseUrl,
    language: persona.language,
    petNames,
  };
}

/** 지출을 터미널에 찍는 줄들(공급자·모델·종류별 건수와 비용). */
export function spendLines(spend: SpendSummary | null): string[] {
  if (spend === null) return ["호출과 지출: 읽지 못함"];
  const rows = spend.rows.map(
    (row) =>
      `  ${row.provider} ${row.model} ${row.purpose}: ${row.calls}건(실패 ${row.failed}), 입력 ${row.inputTokens} 출력 ${row.outputTokens} 토큰, ${row.usd.toFixed(4)}달러`,
  );
  return [
    `호출과 지출(${spend.since} 부터):`,
    ...(rows.length === 0 ? ["  호출 없음"] : rows),
    `  합계 ${spend.totalUsd.toFixed(4)}달러, ${PAID_PROVIDER} ${spend.anthropicUsd.toFixed(4)}달러(${spend.anthropicCalls}건)`,
  ];
}

/** 실행 폴더의 `p<k>/<인물>.run.json` 을 바퀴, 이름 차례로 읽는다. */
export function loadRepeatRuns(runDir: string): RepeatRun[] {
  if (!existsSync(runDir)) return [];
  return passDirs(runDir).flatMap((pass) =>
    readdirSync(join(runDir, pass))
      .filter((file) => file.endsWith(RUN_SUFFIX))
      .sort()
      .map((file) => JSON.parse(readFileSync(join(runDir, pass, file), "utf8")) as RepeatRun),
  );
}

export function readRepeatMeta(runDir: string): RepeatMeta | null {
  const path = join(runDir, "repeat.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as RepeatMeta) : null;
}

/** 요약 제목. `repeat.json` 이 없으면(기준선 폴더) 폴더 이름. */
export function repeatTitle(meta: RepeatMeta | null, fallback: string): string {
  return meta === null
    ? `chat:eval repeat — ${fallback}`
    : `chat:eval repeat — ${meta.label} (세트 ${meta.set}, ${meta.date})`;
}

/**
 * 실행 폴더의 `summary.md` 를 처음부터 다시 쓴다: 그 폴더의 run.json 으로 만든 요약 + (있으면) 판정 절 + 멈춘 까닭.
 * 판정을 다시 돌려도 판정 절이 겹치지 않는다. 쓴 경로를 돌려준다.
 */
export function writeRepeatSummary(runDir: string, judgeSection: string[] | null = null): string {
  const meta = readRepeatMeta(runDir);
  const title = repeatTitle(meta, runDir.split(/[\\/]/).filter(Boolean).pop() ?? runDir);
  const markdown = repeatSummaryMarkdown(title, summarizeRepeat(loadRepeatRuns(runDir), meta?.spend ?? null));
  const tail: string[] = [];
  if (meta !== null) {
    tail.push(
      "## 실행",
      "",
      `세트 ${meta.set}, 바퀴 ${meta.passes}, 상한 ${meta.budgetUsd === null ? "없음" : `${meta.budgetUsd}달러`}, ${meta.startedAt} ~ ${meta.finishedAt}, 종료 코드 ${meta.exitCode}.`,
      meta.stopped === null ? "끝까지 돌았다." : `멈춤: ${meta.stopped}`,
      meta.recorded === null
        ? "누계 기록에 적지 않았다(유료 호출 없음)."
        : `누계 기록에 ${meta.recorded.usd.toFixed(4)}달러를 한 줄 더했다.`,
      "",
    );
  }
  const body = [markdown, ...tail, ...(judgeSection === null ? [] : [...judgeSection, ""])].join("\n");
  const path = join(runDir, "summary.md");
  writeFileSync(path, body.endsWith("\n") ? body : `${body}\n`);
  return path;
}

/** 세트를 바퀴 수만큼 돌린다. 상한과 누계로 멈추는 것은 결과의 `exitCode` 로 알린다(던지지 않는다). */
export async function runRepeat(plan: RepeatPlan, deps: RepeatDeps): Promise<RepeatOutcome> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();

  const start = checkStart(recordedSpendUsd(deps.spendLog), plan.budgetUsd);
  if (!start.ok) {
    log(`✗ ${start.reason}`);
    return {
      exitCode: 1,
      stopped: start.reason,
      started: false,
      files: [],
      spend: null,
      recorded: null,
      summaryPath: null,
    };
  }
  if (existsSync(plan.outDir) && passDirs(plan.outDir).length > 0) {
    throw new Error(`결과 폴더에 이미 바퀴가 있습니다: ${plan.outDir} (--label 로 다른 이름을 주세요)`);
  }

  const { client } = deps;
  await client.health();
  await client.login();

  const files: string[] = [];
  let stopped: string | null = null;
  let exitCode = 0;
  let final: { spend: SpendSummary | null; recorded: SpendRecord | null; summaryPath: string | null } = {
    spend: null,
    recorded: null,
    summaryPath: null,
  };
  try {
    for (let k = 1; k <= plan.passes; k++) {
      if (k > 1) {
        const budget = checkBudget(await deps.spendSince(startedAt), plan.budgetUsd);
        if (!budget.ok) throw new Stop(budget.reason, BUDGET_EXIT_CODE);
      }
      const pass = `p${k}`;
      const dir = join(plan.outDir, pass);
      mkdirSync(dir, { recursive: true });
      log(`\n▶ ${pass} (${k}/${plan.passes})`);
      for (const [i, entry] of plan.set.entries.entries()) {
        const deleted = entry.resetBefore ? await resetQaSessions(client) : -1;
        const run = await runEntry(entry, pass, deleted, deps);
        const file = join(dir, `${run.script}${RUN_SUFFIX}`);
        writeFileSync(file, `${JSON.stringify(run, null, 1)}\n`);
        files.push(file);
        const levels = run.turns.map((turn) => turn.supportLevel).join("");
        log(
          `  ${pass} ${run.script.padEnd(24)} 턴 ${String(run.turns.length).padStart(2)}/${entry.persona.turns.length} closedBy ${run.closedBy.padEnd(15)} 수준 ${levels || "-"}`,
        );
        if (k === 1 && i === 0) {
          const present = checkBudgetPresent(await deps.spendSince(startedAt), plan.budgetUsd);
          if (!present.ok) throw new Stop(present.reason, 1);
        }
      }
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    stopped = error.message;
    exitCode = error.exitCode;
    log(`\n✗ ${stopped}`);
  } finally {
    // 오류로 끝나도 쓴 돈은 적는다(상한을 어림으로 넘기지 않으려고).
    const spend = await deps.spendSince(startedAt).catch(() => null);
    const recorded: SpendRecord | null =
      spend !== null && (spend.anthropicCalls > 0 || spend.anthropicUsd > 0)
        ? { at: now().toISOString(), label: `${plan.date}/${plan.label}`, usd: spend.anthropicUsd }
        : null;
    if (recorded !== null) appendSpendRecord(deps.spendLog, recorded);
    if (spend === null && plan.budgetUsd !== null) {
      log("⚠ 지출을 읽지 못해 누계 기록에 적지 못했습니다. sandbox DB 에서 확인해 손으로 적으세요");
    }
    const meta: RepeatMeta = {
      set: plan.set.name,
      label: plan.label,
      date: plan.date,
      passes: plan.passes,
      budgetUsd: plan.budgetUsd,
      startedAt,
      finishedAt: now().toISOString(),
      stopped,
      exitCode,
      spend,
      recorded,
    };
    mkdirSync(plan.outDir, { recursive: true });
    writeFileSync(join(plan.outDir, "repeat.json"), `${JSON.stringify(meta, null, 1)}\n`);
    final = { spend, recorded, summaryPath: writeRepeatSummary(plan.outDir) };
    log("");
    for (const line of spendLines(spend)) log(line);
    if (recorded !== null) log(`누계 기록에 ${recorded.usd.toFixed(4)}달러를 한 줄 더했습니다`);
  }
  const { spend, recorded, summaryPath } = final;
  return { exitCode, stopped, started: true, files, spend, recorded, summaryPath };
}

// ── judge ──

export const JUDGE_USAGE = `사용법: pnpm chat:eval judge --run <폴더> [--model <모델>]

  --run <폴더>     repeat 의 결과 폴더(p1, p2, … 가 든 곳). 레포 루트 기준이나 절대 경로
  --model <모델>   구독 claude -p 의 모델(기본 ${DEFAULT_JUDGE_MODEL})

답마다 닫힌 물음 18개를 구독의 claude -p 에 묻는다(Anthropic API 를 부르지 않는다. 자식 환경에서 ANTHROPIC_API_KEY 를 뺀다).
결과: <폴더>/p<k>/<인물>.judge.json, 판정 표를 붙여 다시 쓴 <폴더>/summary.md`;

export type JudgeArgs = { run: string; model: string };

/** `judge` 의 인자. 사용법을 찍을 때(`--help`)는 null. */
export function parseJudgeArgs(args: string[]): JudgeArgs | null {
  const [command, ...rest] = args;
  const fail = (reason: string): never => {
    throw new Error(`${reason}\n${JUDGE_USAGE}`);
  };
  if (command !== "judge") fail(`모르는 하위 명령입니다: ${command}`);
  if (rest.includes("--help") || rest.includes("-h")) return null;
  const values: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg !== "--run" && arg !== "--model") fail(`모르는 인자입니다: ${arg}`);
    const value = rest[++i];
    if (value === undefined || value.startsWith("--")) fail(`${arg} 에 값이 없습니다`);
    values[arg] = value as string;
  }
  const run = values["--run"] ?? fail("--run <폴더> 가 있어야 합니다");
  return { run, model: values["--model"] ?? DEFAULT_JUDGE_MODEL };
}

/** 실행 폴더를 판정하고 `*.judge.json` 과 판정 표를 붙인 `summary.md` 를 쓴다. 쓴 summary 의 경로를 돌려준다. */
export async function judgeRepeatRun(
  runDir: string,
  options: JudgeRunOptions & { model: string },
): Promise<{ summaryPath: string; tally: JudgeTally }> {
  if (!existsSync(runDir) || passDirs(runDir).length === 0) {
    throw new Error(`바퀴 폴더(p1, p2, …)가 없습니다: ${runDir}`);
  }
  const judged = await judgeRun(runDir, options);
  writeJudgeFiles(runDir, judged);
  const tally = tallyJudgements(judged);
  return { summaryPath: writeRepeatSummary(runDir, judgeTableMarkdown(tally, options.model)), tally };
}
