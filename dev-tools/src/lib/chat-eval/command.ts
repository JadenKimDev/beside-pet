// `pnpm chat:eval` 의 하위 명령(run: 인물 하나씩, arc: 궤적 하나, repeat: 세트를 여러 바퀴, judge: repeat 결과의 구독 판정). 루트 CLI(`dev-tools/src/cli.ts`)가 부른다.
// 비밀번호는 클라이언트 안에만 있고, DB 주소는 `arc-db.ts` 안에만 있다. 여기서는 둘 다 찍지 않는다.

import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { arcsDir, loadArc } from "./arc.ts";
import { openSandboxDb } from "./arc-db.ts";
import { ARC_USAGE, arcDir, memoryText, parseArcArgs, saveArc, saveArcSession } from "./arc-report.ts";
import { resetQaSessions, runArc } from "./arc-run.ts";
import { createClient, loadQaAccount } from "./client.ts";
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
import { loadPersona, loadPersonas, personasDir } from "./persona.ts";
import { runRepeat, spendLogPath, writeRepeatSummary } from "./repeat.ts";
import {
  CHAT_EVAL_USAGE,
  chatEvalDir,
  localDate,
  parseChatEvalArgs,
  readBaseline,
  saveRun,
  turnLine,
  writeSummary,
} from "./report.ts";
import { runPersona, stdinLines } from "./runner.ts";
import { loadSet } from "./set.ts";

export async function chatEval(root: string, args: string[]): Promise<void> {
  if (args[0] === "arc") return chatEvalArc(root, args);
  if (args[0] === "repeat") return chatEvalRepeat(root, args);
  if (args[0] === "judge") return chatEvalJudge(root, args);
  const options = parseChatEvalArgs(args);
  if (options === null) {
    console.log(CHAT_EVAL_USAGE);
    return;
  }
  const dir = personasDir(root);
  if (options.persona !== null && !existsSync(join(dir, `${options.persona}.json`))) {
    throw new Error(`인물이 없습니다: ${options.persona} (${relative(root, dir)} 의 파일 이름)`);
  }
  const personas = options.persona === null ? loadPersonas(dir) : [loadPersona(join(dir, `${options.persona}.json`))];
  const date = localDate(new Date());
  const out = chatEvalDir(root, date);
  const baseline =
    options.baseline === null ? null : readBaseline(chatEvalDir(root, options.baseline), options.baseline);
  if (baseline !== null && baseline.runs.length === 0) {
    console.error(`⚠ 기준 날짜 ${baseline.date} 에 결과 json(<인물>.run.json)이 없어 기준 없이 씁니다`);
  }
  const client = createClient({ account: loadQaAccount(root) });
  await client.health();
  await client.login();
  const input = options.interactive ? stdinLines(process.stdin.isTTY ? "> " : "") : null;
  try {
    for (const persona of personas) {
      console.log(`\n▶ ${persona.name} — ${persona.situation}`);
      const result = await runPersona(persona, {
        client,
        mode: input === null ? "script" : "interactive",
        stream: options.stream,
        ...(input === null ? {} : { nextTurn: input.next }),
        onGreeting: (greeting, ms) => console.log(`  첫 인사 (${(ms / 1000).toFixed(1)}s)\n${greeting}`),
        onTurn: (turn) => console.log(turnLine(turn, input !== null)),
      });
      const flags = result.sessionFlags.map((flag) => flag.check).join(", ") || "-";
      console.log(
        `  closedBy ${result.closedBy}  세션 검사 [${flags}]  리포트 ${result.report === null ? "없음" : "있음"}`,
      );
      console.log(`  → ${relative(root, saveRun(out, { ...result, baseUrl: client.baseUrl }))}`);
    }
  } finally {
    input?.close();
  }
  console.log(`\n→ ${relative(root, writeSummary(out, date, baseline))}`);
}

/** 궤적 하나: 세션마다 대본을 돌리고 sandbox DB 의 시각을 과거로 민다. DB 주소와 비밀번호는 찍지 않는다. */
async function chatEvalArc(root: string, args: string[]): Promise<void> {
  const options = parseArcArgs(args);
  if (options === null) {
    console.log(ARC_USAGE);
    return;
  }
  const file = join(arcsDir(root), `${options.arc}.json`);
  if (!existsSync(file))
    throw new Error(`궤적이 없습니다: ${options.arc} (${relative(root, arcsDir(root))} 의 파일 이름)`);
  const arc = loadArc(file);
  const out = arcDir(root, localDate(new Date()), options.outLabel, arc.name);
  const db = await openSandboxDb(root);
  try {
    const client = createClient({ account: loadQaAccount(root) });
    await client.health();
    await client.login();
    // 밀린 세션은 남은 세션보다 created_at 이 앞서므로, 남은 세션이 있으면 재개가 그것을 집는다.
    const leftover = (await client.list()).length;
    if (leftover > 0 && !options.resetQa) {
      throw new Error(
        `QA 계정에 세션 ${leftover}개가 남아 있어 재개가 이번 궤적이 아닌 세션을 집습니다. --reset-qa 로 지우고 돌리세요`,
      );
    }
    const resetDeleted = options.resetQa ? await resetQaSessions(client) : null;
    if (resetDeleted !== null) console.log(`QA 계정의 세션 ${resetDeleted}개를 지웠습니다`);
    const saved = await runArc(arc, {
      client,
      db,
      stream: options.stream,
      resetDeleted,
      onSession: (index, session) =>
        console.log(`\n▶ ${arc.name} s${index + 1} — ${session.label} (dayOffset ${session.dayOffset})`),
      onTurn: (turn) => console.log(turnLine(turn, false)),
      onSessionDone: (run) => {
        saveArcSession(out, run);
        const moved = Object.entries(run.shiftCounts)
          .map(([table, count]) => `${table} ${count}`)
          .join(", ");
        console.log(`  closedBy ${run.closedBy}  → ${run.shiftedDate} (${run.shiftDays}일: ${moved})`);
        console.log(`  기억 행 ${memoryText(run.memory)}`);
      },
    });
    console.log(`\n→ ${relative(root, saveArc(out, saved))}`);
  } finally {
    await db.close();
  }
}

/** 세트를 여러 바퀴. 상한·누계로 멈추면 종료 코드를 `process.exitCode` 에 둔다(상한 초과는 2). DB 주소와 비밀번호는 찍지 않는다. */
async function chatEvalRepeat(root: string, args: string[]): Promise<void> {
  const options = parseRepeatArgs(args);
  if (options === null) {
    console.log(REPEAT_USAGE);
    return;
  }
  const set = loadSet(root, options.set);
  const date = localDate(new Date());
  const label = options.label ?? set.name;
  const outDir = join(chatEvalDir(root, date), label);
  const db = await openSandboxDb(root);
  try {
    const outcome = await runRepeat(
      { set, passes: options.passes, label, date, budgetUsd: options.budgetUsd, outDir },
      {
        client: createClient({ account: loadQaAccount(root) }),
        spendSince: (since) => db.spendSince(since),
        spendLog: spendLogPath(root),
      },
    );
    if (outcome.summaryPath !== null) console.log(`\n→ ${relative(root, outcome.summaryPath)}`);
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
  } finally {
    await db.close();
  }
}

/** repeat 결과 폴더를 구독 `claude -p` 로 판정한다. Anthropic API 와 DB 에 닿지 않는다. */
async function chatEvalJudge(root: string, args: string[]): Promise<void> {
  const options = parseJudgeArgs(args);
  if (options === null) {
    console.log(JUDGE_USAGE);
    return;
  }
  const runDir = isAbsolute(options.run) ? options.run : resolve(root, options.run);
  let last = 0;
  const { summaryPath, tally } = await judgeRepeatRun(runDir, {
    model: options.model,
    onJudged: (done, total) => {
      if (done === total || done - last >= 25) {
        last = done;
        console.log(`  판정 ${done}/${total}`);
      }
    },
  });
  console.log(`판정한 답 ${tally.total - tally.failed}개, 실패 ${tally.failed}개`);
  console.log(`→ ${relative(root, summaryPath)}`);
}

// ── repeat·judge 의 인자와 판정 조립 ──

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
