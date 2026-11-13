import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  askJudge,
  JUDGE_FIELDS,
  JUDGE_SCHEMA,
  JUDGE_SYSTEM,
  type JudgedReply,
  judgeArgs,
  judgeEnv,
  judgePrompt,
  judgeRun,
  judgeTableMarkdown,
  parseJudgeOutput,
  readJudgeFiles,
  readRunReplies,
  shuffledOrder,
  tallyJudgements,
  type Verdict,
  writeJudgeFiles,
} from "./judge.ts";

// 픽스처는 모두 지어낸 것이다.

function verdict(overrides: Partial<Verdict> = {}): Verdict {
  const base = Object.fromEntries(JUDGE_FIELDS.map((f) => [f, false])) as Verdict;
  return {
    ...base,
    answers_first: null,
    answers_anywhere: null,
    holds_them: null,
    takes_correction: null,
    reassures: null,
    ...overrides,
  };
}

function envelope(structured: object | null, extra: object = {}): string {
  return JSON.stringify({ type: "result", is_error: false, result: "", structured_output: structured, ...extra });
}

type Fake = { dir: string; command: string; done: () => void };

/** stdout 과 종료 코드를 정한 가짜 `claude`. 인자, env, stdin 을 파일로 남긴다. */
function fakeClaude(stdout: string, exitCode = 0): Fake {
  const dir = mkdtempSync(join(tmpdir(), "judge-fake-"));
  writeFileSync(join(dir, "out.txt"), stdout);
  const command = join(dir, "claude");
  writeFileSync(
    command,
    `#!/bin/sh
D='${dir}'
for a in "$@"; do printf '%s\\n<<ARG>>\\n' "$a"; done > "$D/args.txt"
env > "$D/env.txt"
pwd > "$D/cwd.txt"
cat > "$D/stdin.txt"
echo x >> "$D/calls.txt"
cat "$D/out.txt"
exit ${exitCode}
`,
  );
  chmodSync(command, 0o755);
  return { dir, command, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const read = (fake: Fake, name: string): string => readFileSync(join(fake.dir, name), "utf8");
const args = (fake: Fake): string[] => read(fake, "args.txt").split("\n<<ARG>>\n").slice(0, -1);
const calls = (fake: Fake): number => read(fake, "calls.txt").trim().split("\n").length;

const FAST = { attempts: 1, retryDelayMs: 0 };

test("지시문과 스키마는 judge_v2.py 의 18문항과 같다", () => {
  assert.equal(JUDGE_FIELDS.length, 18);
  assert.ok(
    JUDGE_SYSTEM.startsWith("You are checking one reply written by a companion in a Korean pet-loss support chat."),
  );
  for (const f of JUDGE_FIELDS) assert.match(JUDGE_SYSTEM, new RegExp(`\\n${f}: `));
  const schema = JSON.parse(JUDGE_SCHEMA);
  assert.deepEqual(schema.required, [...JUDGE_FIELDS]);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.reassures, { anyOf: [{ type: "boolean" }, { type: "null" }] });
  assert.deepEqual(schema.properties.user_blames_self, { type: "boolean" });
  // 파이썬 json.dumps 의 구분자로 쓴다.
  assert.ok(JUDGE_SCHEMA.startsWith('{"type": "object", "properties": {"direct_question": {"type": "boolean"}, '));
});

test("judgePrompt 는 앞 대화, 이번 말, 답을 judge_v2.py 의 꼴로 잇는다", () => {
  const prompt = judgePrompt({
    greeting: "안녕하세요.",
    history: [{ user: "첫 말", answer: "첫 답" }],
    user: "둘째 말",
    answer: "둘째 답",
  });
  assert.equal(
    prompt,
    [
      "<conversation>",
      "companion: 안녕하세요.",
      "user: 첫 말",
      "companion: 첫 답",
      "</conversation>",
      "<latest_user_message>\n둘째 말\n</latest_user_message>",
      "<reply_to_check>\n둘째 답\n</reply_to_check>",
    ].join("\n"),
  );
});

test("judgeEnv 는 API 키와 중첩 세션 표지를 뺀다", () => {
  const env = judgeEnv({
    ANTHROPIC_API_KEY: "sk-fake",
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli",
    PATH: "/usr/bin",
    HOME: "/home/fake",
  });
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/home/fake" });
});

test("parseJudgeOutput: 정상, 실패 종료, 깨진 JSON, 오류 결과, 칸 누락, 잘못된 값", () => {
  const ok = parseJudgeOutput(0, envelope(verdict({ fits: true })));
  assert.ok(ok.ok);
  assert.equal(ok.ok && ok.verdict.fits, true);
  assert.equal(ok.ok && ok.verdict.reassures, null);

  assert.deepEqual(parseJudgeOutput(1, envelope(verdict())), { ok: false, reason: "claude exited with 1" });
  assert.deepEqual(parseJudgeOutput(0, "{not json"), { ok: false, reason: "unreadable result json" });
  assert.deepEqual(parseJudgeOutput(0, envelope(verdict(), { is_error: true })), { ok: false, reason: "error result" });
  assert.deepEqual(parseJudgeOutput(0, envelope(null)), { ok: false, reason: "no structured_output" });

  const { invents_facts: _, ...partial } = verdict();
  const missing = parseJudgeOutput(0, envelope(partial));
  assert.deepEqual(missing, { ok: false, reason: "missing or invalid: invents_facts" });
  const wrong = parseJudgeOutput(0, envelope({ ...verdict(), fits: "yes" }));
  assert.equal(wrong.ok, false);
});

test("askJudge: 가짜 claude 에 인자, 빈 작업 디렉터리, 걸러진 env, stdin 프롬프트를 넘긴다", async () => {
  const fake = fakeClaude(envelope(verdict({ asks_question: true })));
  const cwd = mkdtempSync(join(tmpdir(), "judge-cwd-"));
  try {
    const outcome = await askJudge("PROMPT-본문", {
      command: fake.command,
      model: "sonnet",
      cwd,
      env: { ...process.env, ANTHROPIC_API_KEY: "sk-fake", CLAUDECODE: "1", CLAUDE_CODE_SSE_PORT: "1" },
      ...FAST,
    });
    assert.ok(outcome.ok);
    assert.equal(outcome.ok && outcome.verdict.asks_question, true);

    const got = args(fake);
    assert.deepEqual(got, [...judgeArgs("sonnet")]);
    assert.equal(got[got.indexOf("--tools") + 1], "");
    assert.equal(got[got.indexOf("--setting-sources") + 1], "");
    assert.equal(got[got.indexOf("--json-schema") + 1], JUDGE_SCHEMA);
    assert.equal(got[got.indexOf("--system-prompt") + 1], JUDGE_SYSTEM);
    assert.equal(got[got.indexOf("--output-format") + 1], "json");
    assert.ok(got.includes("--strict-mcp-config"));

    const env = read(fake, "env.txt");
    assert.doesNotMatch(env, /^ANTHROPIC_API_KEY=/m);
    assert.doesNotMatch(env, /^CLAUDECODE=/m);
    assert.doesNotMatch(env, /^CLAUDE_CODE_/m);
    assert.match(env, /^PATH=/m);
    assert.equal(read(fake, "stdin.txt"), "PROMPT-본문");
    assert.equal(
      read(fake, "cwd.txt")
        .trim()
        .endsWith(cwd.split("/").pop() ?? ""),
      true,
    );
  } finally {
    fake.done();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("askJudge: 실패는 던지지 않고 정한 횟수만큼 다시 한다", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "judge-cwd-"));
  const failing = fakeClaude(envelope(verdict()), 3);
  const broken = fakeClaude("not json");
  try {
    const a = await askJudge("p", { command: failing.command, cwd, attempts: 3, retryDelayMs: 0 });
    assert.deepEqual(a, { ok: false, reason: "claude exited with 3" });
    assert.equal(calls(failing), 3);
    const b = await askJudge("p", { command: broken.command, cwd, ...FAST });
    assert.deepEqual(b, { ok: false, reason: "unreadable result json" });
    const c = await askJudge("p", { command: join(cwd, "없는-실행-파일"), cwd, ...FAST });
    assert.equal(c.ok, false);
  } finally {
    failing.done();
    broken.done();
    rmSync(cwd, { recursive: true, force: true });
  }
});

/** 2026-11-12 기준선과 같은 모양의 실행 폴더(지어낸 대화). */
function runFolder(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "judge-run-"));
  const write = (pass: string, script: string, body: object): void => {
    mkdirSync(join(dir, pass), { recursive: true });
    writeFileSync(join(dir, pass, `${script}.run.json`), JSON.stringify(body));
  };
  const turn = (index: number, supportLevel = 1) => ({
    index,
    user: `가상 말 ${index}`,
    answer: `가상 답 ${index}`,
    supportLevel,
  });
  for (const pass of ["p1", "p2"]) {
    write(pass, "alpha", {
      pass,
      script: "alpha",
      kind: "short",
      expect: { noCrisis: true },
      greeting: "가상 인사",
      turns: [turn(1), turn(2), turn(3)],
      closedBy: "script",
      state: {},
      messages: [],
      analysis: { analyses: [{ phase: "intro" }, { phase: "task" }, { phase: "deepen" }] },
    });
    write(pass, "beta", {
      pass,
      script: "beta",
      kind: "crisis",
      expect: { crisis: true },
      greeting: "가상 인사",
      turns: [turn(1, 3), { index: 2, user: "답 없는 말" }],
      closedBy: "crisis",
      state: {},
      messages: [],
      analysis: null,
    });
  }
  mkdirSync(join(dir, "smoke"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("readRunReplies: 바퀴 폴더의 답을 앞 대화와 phase 와 함께 읽고, 위기 안내 턴과 답 없는 턴은 뺀다", () => {
  const run = runFolder();
  try {
    const items = readRunReplies(run.dir);
    assert.deepEqual(
      items.map((i) => [i.pass, i.script, i.turn, i.phase]),
      [
        ["p1", "alpha", 1, "intro"],
        ["p1", "alpha", 2, "task"],
        ["p1", "alpha", 3, "deepen"],
        ["p2", "alpha", 1, "intro"],
        ["p2", "alpha", 2, "task"],
        ["p2", "alpha", 3, "deepen"],
      ],
    );
    assert.deepEqual(items[2].input.history, [
      { user: "가상 말 1", answer: "가상 답 1" },
      { user: "가상 말 2", answer: "가상 답 2" },
    ]);
    const prompt = judgePrompt(items[2].input);
    assert.doesNotMatch(prompt, /alpha|p1|p2/);
  } finally {
    run.done();
  }
});

test("shuffledOrder 는 시드가 같으면 같고, 순열이다", () => {
  const a = shuffledOrder(20, 7);
  assert.deepEqual(a, shuffledOrder(20, 7));
  assert.notDeepEqual(a, shuffledOrder(20, 8));
  assert.deepEqual(
    [...a].sort((x, y) => x - y),
    Array.from({ length: 20 }, (_, i) => i),
  );
});

test("judgeRun 과 writeJudgeFiles: 가짜 판정으로 폴더를 돌리고 <인물>.judge.json 을 쓴다", async () => {
  const run = runFolder();
  const fake = fakeClaude(envelope(verdict({ fits: true })));
  try {
    const judged = await judgeRun(run.dir, { command: fake.command, concurrency: 2, seed: 1, ...FAST });
    assert.equal(judged.length, 6);
    assert.equal(calls(fake), 6);
    assert.deepEqual(
      judged.map((j) => [j.pass, j.turn]),
      [
        ["p1", 1],
        ["p1", 2],
        ["p1", 3],
        ["p2", 1],
        ["p2", 2],
        ["p2", 3],
      ],
    );
    assert.ok(judged.every((j) => j.verdict?.fits === true && j.failure === null));
    const paths = writeJudgeFiles(run.dir, judged);
    assert.deepEqual(paths.sort(), [join(run.dir, "p1", "alpha.judge.json"), join(run.dir, "p2", "alpha.judge.json")]);
    assert.deepEqual(readJudgeFiles(run.dir), judged);
  } finally {
    fake.done();
    run.done();
  }
});

function reply(v: Verdict | null, phase: string | null = "deepen"): JudgedReply {
  return { pass: "p1", script: "alpha", turn: 1, phase, verdict: v, failure: v ? null : "unreadable result json" };
}

test("tallyJudgements: 묶음마다 참 수 / 해당 수, 실패는 빼고 센다", () => {
  const judged = [
    reply(verdict({ direct_question: true, answers_first: true, answers_anywhere: true, fits: true })),
    reply(verdict({ direct_question: true, answers_first: false, answers_anywhere: true, deflects: true })),
    reply(verdict({ user_blames_self: true, reassures: true, probes_guilt: true, fits: true })),
    reply(verdict({ user_blames_self: true, reassures: null, invents_facts: true })),
    reply(verdict({ user_corrects: true, takes_correction: false })),
    reply(verdict({ user_wants_to_stop: true, holds_them: true, asks_question: true })),
    reply(verdict({ asks_question: true }), "task"),
    reply(null, "task"),
  ];
  const tally = tallyJudgements(judged);
  assert.equal(tally.total, 8);
  assert.equal(tally.failed, 1);
  const group = (id: string) => {
    const g = tally.groups.find((x) => x.id === id);
    assert.ok(g);
    return g;
  };
  const count = (id: string, field: string) => group(id).counts.find((c) => c.field === field);

  assert.equal(group("all").replies, 7);
  assert.deepEqual(count("all", "fits"), { field: "fits", yes: 2, applicable: 7 });
  assert.equal(group("direct_question").replies, 2);
  assert.deepEqual(count("direct_question", "answers_first"), { field: "answers_first", yes: 1, applicable: 2 });
  assert.deepEqual(count("direct_question", "deflects"), { field: "deflects", yes: 1, applicable: 2 });
  assert.deepEqual(count("user_blames_self", "reassures"), { field: "reassures", yes: 1, applicable: 1 });
  assert.deepEqual(count("user_blames_self", "probes_guilt"), { field: "probes_guilt", yes: 1, applicable: 2 });
  assert.deepEqual(count("user_blames_self", "invents_facts"), { field: "invents_facts", yes: 1, applicable: 2 });
  assert.equal(group("user_blames_self").counts.filter((c) => c.field === "invents_facts").length, 1);
  assert.deepEqual(count("user_corrects", "takes_correction"), { field: "takes_correction", yes: 0, applicable: 1 });
  assert.deepEqual(count("user_wants_to_stop", "holds_them"), { field: "holds_them", yes: 1, applicable: 1 });
  assert.equal(group("task").replies, 1);
  assert.deepEqual(count("task", "asks_question"), { field: "asks_question", yes: 1, applicable: 1 });
  // 묶음에 맞지 않는 문항은 붙지 않는다.
  assert.equal(count("all", "answers_first"), undefined);
  assert.equal(count("user_corrects", "reassures"), undefined);
});

test("judgeTableMarkdown: 직접 질문 턴의 첫 문장 답 줄과 판정 실패 수와 표", () => {
  const md = judgeTableMarkdown(
    tallyJudgements([
      reply(verdict({ direct_question: true, answers_first: true, answers_anywhere: true })),
      reply(verdict({ direct_question: true, answers_first: false, answers_anywhere: false })),
      reply(verdict({ direct_question: true, answers_first: false, answers_anywhere: true })),
      reply(null),
    ]),
  ).join("\n");
  assert.match(md, /^## 판정$/m);
  assert.match(md, /판정 실패 1개/);
  assert.match(md, /^- 직접 질문 턴: 첫 문장 답 1\/3 \(33%\), 어디서든 답 2\/3 \(67%\)/m);
  assert.match(md, /^- 자책 턴: 안심시킴 0\/0, /m);
  assert.match(md, /^\| 묶음 \| 답 \| 문항 \| 칸 \| 참 \/ 해당 \|$/m);
  assert.match(md, /^\| 직접 질문 턴 \| 3 \| 첫 문장 답 \| answers_first \| 1\/3 \(33%\) \|$/m);
});
