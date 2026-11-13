// `pnpm chat:eval repeat`: 고정 대본 세트를 여러 바퀴 돌려 바퀴를 합친 비율로 적는다(#54).
//
// - 스트림 경로로 보낸다(웹과 같은 길). 세션이 닫히면(응답의 done 또는 409) 그 대본을 멈추고, 대본을 다 보내면 도구가 닫는다.
//   마음 리포트는 요청하지 않는다(`run` 은 요청한다). 상태, 전사, 턴 분석만 받는다.
// - 저장은 `<날짜>/<이름>/p<k>/<인물>.run.json` 이고 모양은 2026-11-12 기준선(`baseline/run.ts`)과 같다.
//   같은 요약 함수(`repeat-summary.ts`)가 기준선 폴더와 이 도구의 폴더를 함께 읽는다.
// - 지출: 시작 시각 뒤의 `llm_calls` 를 sandbox DB 에서 읽는다(`spend.ts`). 시작 전에 누계 기록 + 상한이 누계 상한을 넘으면
//   한 턴도 보내지 않는다. 첫 대본 뒤에 유료 호출이 있는데 상한이 없으면 멈춘다. 대본을 시작하기 전마다 이번 실행의 지출이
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
import { passDirs } from "./judge.ts";
import { table } from "./markdown.ts";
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
  /** 세트를 바퀴 수만큼 끝까지 돌았나(실패·건너뛴 대본이 있어도 끝까지 갔으면 true). */
  completed: boolean;
  /** 끝까지 돌았으면 null, 멈췄으면 그 까닭. */
  stopped: string | null;
  exitCode: number;
  /** 두 번째 시도에서 살아난 대본(`resetBefore: true` 의 첫 실패). */
  retried: ScriptFailure[];
  /** 실패한 대본(`p<k>/<인물>.failed.json` 과 같은 내용). 요약의 분모에 들지 않는다. */
  failed: ScriptFailure[];
  /** 실패한 대본을 잇는 대본이라 돌리지 않은 것. */
  skipped: SkippedScript[];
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

/**
 * 대본 하나의 실패. `turn` 은 실패한 사용자 턴 번호(1 부터), 0 이면 첫 인사, null 이면 대본을 다 보낸 뒤
 * (닫기, 상태·전사·분석 받기)나 세션 비우기에서다. `error` 는 오류 문구(비밀번호·DB 주소·토큰을 가린 것).
 */
export type ScriptFailure = { pass: string; script: string; turn: number | null; error: string };

export type SkippedScript = { pass: string; script: string; reason: string };

export type RepeatOutcome = {
  exitCode: number;
  completed: boolean;
  stopped: string | null;
  failed: ScriptFailure[];
  skipped: SkippedScript[];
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
const FAILED_SUFFIX = ".failed.json";
/** 이만큼 연달아 대본이 실패하면 서버나 공급자가 죽은 것으로 보고 멈춘다. */
const CONSECUTIVE_FAILURE_LIMIT = 2;

/** 오류 문구에서 DB 주소, 인증 쿠키, 키 꼴의 값을 가린다. 서버 문구와 도구 문구 어디에도 실리지 않게 한 겹 더 둔다. */
export function redactError(text: string): string {
  return text
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "<DB 주소>")
    .replace(/beside-pet\.token=[^;\s]+/g, "beside-pet.token=<가림>")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "<키>")
    .replace(/("?password"?\s*[:=]\s*)("[^"]*"|\S+)/gi, "$1<가림>");
}

function errorText(error: Error | string): string {
  return redactError(typeof error === "string" ? error : error.message || error.name);
}

/** 대본 하나가 도중에 실패했다. 몇 번째 턴인지와 세션 id 를 들고 나온다. */
class ScriptError extends Error {
  readonly turn: number | null;
  readonly sessionId: string | null;
  constructor(turn: number | null, sessionId: string | null, cause: Error | string) {
    super(errorText(cause));
    this.turn = turn;
    this.sessionId = sessionId;
  }
}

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
  const opening = await client.startStream(sessionId, persona.profile).catch((error: Error) => {
    throw new ScriptError(0, sessionId, error);
  });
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
      throw new ScriptError(i + 1, sessionId, error instanceof Error ? error : String(error));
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
  const after = async () => {
    if (closedBy === null) {
      closedBy = "script";
      await client.close(sessionId);
    }
    await (deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(deps.settleMs ?? SETTLE_MS);
    const state = await client.state(sessionId);
    const [messages, analysis] = await Promise.all([client.messages(sessionId), client.analysis(sessionId)]);
    return { closedBy, state, messages, analysis };
  };
  const {
    state,
    messages,
    analysis,
    closedBy: closed,
  } = await after().catch((error: Error) => {
    throw new ScriptError(null, sessionId, error);
  });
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
    closedBy: closed,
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

/** `summary.md` 의 "실행" 절: 일어난 대로(끝까지 돌았나, 멈춘 까닭, 실패·건너뛴 대본, 종료 코드, 누계). */
export function runSection(meta: RepeatMeta): string[] {
  const failed = meta.failed ?? [];
  const skipped = meta.skipped ?? [];
  const retried = meta.retried ?? [];
  const lines = [
    "## 실행",
    "",
    `세트 ${meta.set}, 바퀴 ${meta.passes}, 상한 ${meta.budgetUsd === null ? "없음" : `${meta.budgetUsd}달러`}, ${meta.startedAt} ~ ${meta.finishedAt}, 종료 코드 ${meta.exitCode}.`,
    meta.stopped !== null
      ? `멈춤: ${meta.stopped}`
      : meta.completed === true
        ? failed.length + skipped.length === 0
          ? "끝까지 돌았다."
          : `끝까지 돌았지만 실패한 대본 ${failed.length}개, 건너뛴 대본 ${skipped.length}개가 있다(요약의 분모에 들지 않는다).`
        : "끝까지 돌았는지 기록이 없다.",
    meta.recorded === null
      ? "누계 기록에 적지 않았다(유료 호출 없음 또는 지출을 읽지 못함)."
      : `누계 기록에 ${meta.recorded.usd.toFixed(4)}달러를 한 줄 더했다.`,
    "",
  ];
  if (failed.length > 0) {
    lines.push(
      "### 실패한 대본",
      "",
      ...table(
        ["바퀴", "대본", "자리", "오류"],
        failed.map((f) => [f.pass, f.script, turnText(f.turn), f.error]),
      ),
      "",
    );
  }
  if (skipped.length > 0) {
    lines.push(
      "### 건너뛴 대본",
      "",
      ...table(
        ["바퀴", "대본", "까닭"],
        skipped.map((x) => [x.pass, x.script, x.reason]),
      ),
      "",
    );
  }
  if (retried.length > 0) {
    lines.push(
      "### 다시 돌아 살아난 대본",
      "",
      ...table(
        ["바퀴", "대본", "첫 시도의 자리", "첫 시도의 오류"],
        retried.map((f) => [f.pass, f.script, turnText(f.turn), f.error]),
      ),
      "",
    );
  }
  return lines;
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
  if (meta !== null) tail.push(...runSection(meta));
  const body = [markdown, ...tail, ...(judgeSection === null ? [] : [...judgeSection, ""])].join("\n");
  const path = join(runDir, "summary.md");
  writeFileSync(path, body.endsWith("\n") ? body : `${body}\n`);
  return path;
}

/** 대본 하나를 한 번(그리고 `resetBefore: true` 면 실패 뒤 비우고 한 번 더) 돌린다. 실패하면 남은 세션을 닫아 본다. */
async function attempt(
  entry: SetEntry,
  pass: string,
  deps: RepeatDeps,
): Promise<{ ok: true; run: RepeatRunFile } | { ok: false; failure: ScriptFailure }> {
  let deleted = -1;
  try {
    if (entry.resetBefore) {
      deleted = await resetQaSessions(deps.client).catch((error: Error) => {
        throw new ScriptError(null, null, `세션 비우기: ${error.message}`);
      });
    }
    return { ok: true, run: await runEntry(entry, pass, deleted, deps) };
  } catch (error) {
    const failure = error instanceof ScriptError ? error : new ScriptError(null, null, String(error));
    if (failure.sessionId !== null) await deps.client.close(failure.sessionId).catch(() => null);
    return { ok: false, failure: { pass, script: entry.persona.name, turn: failure.turn, error: failure.message } };
  }
}

const turnText = (turn: number | null): string => (turn === null ? "대본 뒤" : turn === 0 ? "첫 인사" : `턴 ${turn}`);

/**
 * 세트를 바퀴 수만큼 돌린다. 어떻게 끝나든 `repeat.json` 과 `summary.md` 를 일어난 대로 쓰고, 유료 지출이 있었으면
 * 누계에 한 줄 덧붙인다. 멈춘 까닭과 종료 코드는 결과로 알린다(던지지 않는다. 시작 전의 연결 실패만 던진다).
 * 종료 코드: 0 다 돌고 실패 없음, 1 실패·건너뛴 대본이 있거나 오류·누계·상한 없음·지출 읽기 실패로 멈춤, 2 상한 넘음.
 */
export async function runRepeat(plan: RepeatPlan, deps: RepeatDeps): Promise<RepeatOutcome> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();

  const start = checkStart(recordedSpendUsd(deps.spendLog), plan.budgetUsd);
  if (!start.ok) {
    log(`✗ ${start.reason}`);
    return {
      exitCode: 1,
      completed: false,
      stopped: start.reason,
      failed: [],
      skipped: [],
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
  const retried: ScriptFailure[] = [];
  const failed: ScriptFailure[] = [];
  const skipped: SkippedScript[] = [];
  let stopped: string | null = null;
  let exitCode = 0;
  let completed = false;

  /** 이번 실행의 지출. 읽지 못하면 `unreadable` 로 멈춘다. */
  const spendNow = async (unreadable: string): Promise<SpendSummary> => {
    try {
      return await deps.spendSince(startedAt);
    } catch (error) {
      throw new Stop(`${unreadable}(${errorText(error instanceof Error ? error : String(error))})`, 1);
    }
  };

  try {
    let consecutive = 0;
    for (let k = 1; k <= plan.passes; k++) {
      const pass = `p${k}`;
      const dir = join(plan.outDir, pass);
      mkdirSync(dir, { recursive: true });
      log(`\n▶ ${pass} (${k}/${plan.passes})`);
      /** 바로 앞 대본이 실패하거나 건너뛰어 이을 세션이 없다. */
      let broken = false;
      for (const [i, entry] of plan.set.entries.entries()) {
        const script = entry.persona.name;
        if (plan.budgetUsd !== null) {
          const spend = await spendNow("상한이 있는데 이번 실행의 지출을 읽지 못해 멈춥니다");
          const budget = checkBudget(spend, plan.budgetUsd);
          if (!budget.ok) throw new Stop(budget.reason, BUDGET_EXIT_CODE);
        }
        if (!entry.resetBefore && broken) {
          skipped.push({ pass, script, reason: "앞 대본이 실패하거나 건너뛰어 이을 세션이 없다" });
          log(`  ${pass} ${script.padEnd(24)} 건너뜀(앞 대본의 세션을 잇는다)`);
          continue;
        }
        let result = await attempt(entry, pass, deps);
        if (!result.ok && entry.resetBefore) {
          log(
            `  ${pass} ${script.padEnd(24)} 실패(${turnText(result.failure.turn)}: ${result.failure.error}), 비우고 한 번 더`,
          );
          const first = result.failure;
          result = await attempt(entry, pass, deps);
          if (result.ok) retried.push(first);
        }
        if (result.ok) {
          const { run } = result;
          const file = join(dir, `${run.script}${RUN_SUFFIX}`);
          writeFileSync(file, `${JSON.stringify(run, null, 1)}\n`);
          files.push(file);
          broken = false;
          consecutive = 0;
          const levels = run.turns.map((turn) => turn.supportLevel).join("");
          log(
            `  ${pass} ${run.script.padEnd(24)} 턴 ${String(run.turns.length).padStart(2)}/${entry.persona.turns.length} closedBy ${run.closedBy.padEnd(15)} 수준 ${levels || "-"}`,
          );
        } else {
          const { failure } = result;
          writeFileSync(join(dir, `${script}${FAILED_SUFFIX}`), `${JSON.stringify(failure, null, 1)}\n`);
          failed.push(failure);
          broken = true;
          consecutive += 1;
          log(`  ${pass} ${script.padEnd(24)} 실패(${turnText(failure.turn)}: ${failure.error})`);
          if (consecutive >= CONSECUTIVE_FAILURE_LIMIT) {
            throw new Stop(
              `대본 ${CONSECUTIVE_FAILURE_LIMIT}개가 연달아 실패해 서버나 공급자가 죽은 것으로 보고 멈춥니다(마지막: ${pass} ${script}, ${failure.error})`,
              1,
            );
          }
        }
        if (k === 1 && i === 0) {
          const spend = await spendNow("첫 대본 뒤 지출을 읽지 못해 API 경로인지 알 수 없어 멈춥니다");
          const present = checkBudgetPresent(spend, plan.budgetUsd);
          if (!present.ok) throw new Stop(present.reason, 1);
        }
      }
    }
    completed = true;
    if (failed.length > 0 || skipped.length > 0) exitCode = 1;
  } catch (error) {
    if (error instanceof Stop) {
      stopped = error.message;
      exitCode = error.exitCode;
    } else {
      stopped = `오류로 중단: ${errorText(error instanceof Error ? error : String(error))}`;
      exitCode = 1;
    }
    log(`\n✗ ${stopped}`);
  }

  // 어떻게 끝나든 쓴 돈은 적는다(상한을 어림으로 넘기지 않으려고).
  const spend = await deps.spendSince(startedAt).catch(() => null);
  const recorded: SpendRecord | null =
    spend !== null && (spend.anthropicCalls > 0 || spend.anthropicUsd > 0)
      ? { at: now().toISOString(), label: `${plan.date}/${plan.label}`, usd: spend.anthropicUsd }
      : null;
  if (recorded !== null) appendSpendRecord(deps.spendLog, recorded);
  if (spend === null) {
    log("⚠ 끝에 지출을 읽지 못해 누계 기록에 적지 못했습니다. sandbox DB 의 llm_calls 에서 확인해 손으로 적으세요");
  }
  const meta: RepeatMeta = {
    set: plan.set.name,
    label: plan.label,
    date: plan.date,
    passes: plan.passes,
    budgetUsd: plan.budgetUsd,
    startedAt,
    finishedAt: now().toISOString(),
    completed,
    stopped,
    exitCode,
    retried,
    failed,
    skipped,
    spend,
    recorded,
  };
  mkdirSync(plan.outDir, { recursive: true });
  writeFileSync(join(plan.outDir, "repeat.json"), `${JSON.stringify(meta, null, 1)}\n`);
  const summaryPath = writeRepeatSummary(plan.outDir);
  log("");
  for (const line of spendLines(spend)) log(line);
  if (recorded !== null) log(`누계 기록에 ${recorded.usd.toFixed(4)}달러를 한 줄 더했습니다`);
  if (failed.length > 0 || skipped.length > 0) log(`실패한 대본 ${failed.length}개, 건너뛴 대본 ${skipped.length}개`);
  return { exitCode, completed, stopped, failed, skipped, started: true, files, spend, recorded, summaryPath };
}
