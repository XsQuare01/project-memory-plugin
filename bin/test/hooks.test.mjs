import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makePmRoot, makeUserRepo, write, git, runPm, tempDir } from './helpers.mjs'
import { seedProject, docs } from './fixtures/seed.mjs'
import { readState } from '../lib/session.mjs'

const REMOTE = 'https://github.com/example-org/web-app.git'

function setup() {
  const root = seedProject(makePmRoot())
  write(root, 'projects/p2/project.md', docs.project.replace('테스트 과제', '두 번째 과제'))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'p2')
  const repo = makeUserRepo({ remote: REMOTE })
  git(repo, 'switch', '-q', '-c', 'feat/a')
  assert.equal(runPm(['link', 'p', '--agent', 'claude', '--session', 'setup'], { root, cwd: repo }).code, 0)
  return { root, repo }
}

function hook(root, command, { session = 's1', cwd, source = 'startup', raw, agent = 'claude', env } = {}) {
  const input = raw ?? JSON.stringify({ session_id: session, cwd, source, hook_event_name: command === 'context' ? 'SessionStart' : 'UserPromptSubmit' })
  const r = runPm([command, '--agent', agent], { root, input, cwd: root, env: { CLAUDE_PROJECT_DIR: '', ...env } })
  assert.equal(r.code, 0, r.stderr)
  if (!r.stdout.trim()) return null
  const parsed = JSON.parse(r.stdout)
  return { event: parsed.hookSpecificOutput.hookEventName, text: parsed.hookSpecificOutput.additionalContext }
}

test('context: 연결된 브랜치면 주입 글(한글 그대로)과 last_injected 를 남긴다', () => {
  const { root, repo } = setup()
  const out = hook(root, 'context', { cwd: repo })
  assert.equal(out.event, 'SessionStart')
  assert.match(out.text, /\[프로젝트 메모리\] p — 테스트 과제/)
  assert.match(out.text, /세션: claude\/s1/)
  assert.match(out.text, /브랜치 연결 github\.com\/example-org\/web-app@feat\/a/)
  assert.match(out.text, /pm\.mjs/)
  assert.match(out.text, /개요 한 줄/)
  const state = readState(root, 'claude', 's1')
  assert.equal(state.last_injected.project, 'p')
  assert.equal(state.last_injected.revision, git(root, 'log', '-1', '--format=%H', '--', 'projects/p').trim())
  assert.equal(state.selection, null)
})

test('context: 세션 선택이 있으면 그것', () => {
  const { root, repo } = setup()
  runPm(['use', 'p2', '--agent', 'claude', '--session', 's1'], { root, cwd: repo })
  assert.match(hook(root, 'context', { cwd: repo }).text, /\[프로젝트 메모리\] p2 — 두 번째 과제/)
})

test('context: 과제가 정해지지 않은 새 세션이면 고르게 한다(기존 · 새로 · 없이)', () => {
  const { root, repo } = setup()
  git(repo, 'switch', '-q', '-c', 'feat/b')
  const out = hook(root, 'context', { cwd: repo })
  assert.match(out.text, /과제가 정해져 있지 않습니다/)
  assert.match(out.text, /기존 과제 \(2개/)
  assert.match(out.text, /\d\. p — 테스트 과제/)
  assert.match(out.text, /\d\. p2 — 두 번째 과제/)
  assert.match(out.text, /AskUserQuestion/)
  assert.match(out.text, /화면: 과제 1~2번 · "새 과제 만들기" · "과제 없이 진행"/)
  assert.doesNotMatch(out.text, /더 보기/)
  assert.match(out.text, /use <이름> --agent claude --session s1/)
  assert.match(out.text, /새 과제 만들기: \/project-memory:project/)
  assert.match(out.text, /과제 없이 진행: 아무 명령도/)
  const state = readState(root, 'claude', 's1')
  assert.equal(state.selection, null)
  assert.ok(state.asked)
})

test('context: 한 세션에 한 번만 묻는다 — 다시 시작(resume·compact)하면 짧은 안내만', () => {
  const { root, repo } = setup()
  git(repo, 'switch', '-q', '-c', 'feat/b')
  hook(root, 'context', { cwd: repo })
  const again = hook(root, 'context', { cwd: repo, source: 'compact' })
  assert.match(again.text, /연결 안 됨/)
  assert.equal(again.text.split('\n').length, 1)
  assert.equal(hook(root, 'context', { session: 's2', cwd: tempDir('pm-plain-') }).text.split('\n')[0].includes('정해져 있지 않습니다'), true)
  assert.equal(hook(root, 'context', { session: 's2', cwd: tempDir('pm-plain-'), source: 'resume' }), null)
})

test('context: 같은 폴더에서 최근 선택한 프로젝트를 맨 앞에 보이되 자동으로 물려주지 않는다', () => {
  const { root } = setup()
  const folder = tempDir('pm-docs-')
  runPm(['use', 'p2', '--agent', 'claude', '--session', 'before-clear'], { root, cwd: folder })
  const out = hook(root, 'context', { session: 'after-clear', cwd: folder, source: 'clear' })
  assert.match(out.text, /1\. p2 — 두 번째 과제 \(이 폴더에서 최근 사용\)\n  2\. p — 테스트 과제/)
  assert.equal(readState(root, 'claude', 'after-clear').selection, null)
  const again = hook(root, 'context', { session: 'after-clear', cwd: folder, source: 'resume' })
  assert.match(again.text, /이 폴더에서 최근 선택한 프로젝트: p2/)
  assert.doesNotMatch(again.text, /직전 세션/)
})

test('context: 과제가 많으면 쪽을 넘기게 하고, 이 저장소의 과제 · 최근에 바뀐 과제를 앞에 둔다', () => {
  const { root, repo } = setup()
  const project = (title, repos = '[]') => docs.project.replace('테스트 과제', title).replace('repos: []', `repos: ${repos}`)
  const commit = (name, doc, date) => {
    write(root, `projects/${name}/project.md`, doc)
    git(root, 'add', '-A')
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', name, '--date', date)
  }
  const env = process.env.GIT_COMMITTER_DATE
  try {
    for (const [name, title, repos, date] of [
      ['old', '오래된 과제', '[]', '2030-01-01T00:00:00Z'],
      ['here', '이 저장소 과제', '[github.com/example-org/web-app]', '2030-01-02T00:00:00Z'],
      ['fresh', '방금 바뀐 과제', '[]', '2030-01-03T00:00:00Z'],
    ]) {
      process.env.GIT_COMMITTER_DATE = date
      commit(name, project(title, repos), date)
    }
  } finally {
    if (env === undefined) delete process.env.GIT_COMMITTER_DATE
    else process.env.GIT_COMMITTER_DATE = env
  }
  git(repo, 'switch', '-q', '-c', 'feat/b')
  const out = hook(root, 'context', { cwd: repo })
  const list = out.text.split('\n').filter(l => /^ {2}\d+\. /.test(l)).map(l => l.trim().split(' ')[1])
  assert.deepEqual(list.slice(0, 3), ['here', 'fresh', 'old'])
  assert.equal(list.length, 5)
  assert.match(out.text, /1\. here — 이 저장소 과제 \(이 저장소의 과제\)/)
  assert.match(out.text, /첫 화면: 과제 1번 · 2번 · "다른 과제 보기" · "과제 없이 진행"/)
  assert.match(out.text, /다음 화면: 이어지는 과제 2개 · "새 과제 만들기" · "더 보기"/)
  assert.match(out.text, /이름을 직접 입력하라고 하지 않는다/)
  const codex = hook(root, 'context', { cwd: repo, agent: 'codex', session: 'c2' })
  assert.match(codex.text, /번호로 답하게 한다/)
  assert.doesNotMatch(codex.text, /AskUserQuestion/)
  assert.ok(codex.text.length <= 3000)
})

test('context: 과제가 하나도 없어도 새로 만들기 · 없이 진행을 고르게 한다', () => {
  const out = hook(makePmRoot(), 'context', { cwd: tempDir('pm-plain-') })
  assert.match(out.text, /기존 과제: 아직 없음/)
  assert.match(out.text, /화면: "새 과제 만들기" · "과제 없이 진행"/)
})

test('context: 묻기를 끄면(PM_ASK=off · 설정 파일) 예전처럼 안내만 한다', () => {
  const { root, repo } = setup()
  git(repo, 'switch', '-q', '-c', 'feat/b')
  const off = hook(root, 'context', { cwd: repo, env: { PM_ASK: 'off' } })
  assert.match(off.text, /연결 안 됨/)
  assert.equal(hook(root, 'context', { session: 's3', cwd: tempDir('pm-plain-'), env: { CLAUDE_PLUGIN_OPTION_ASK_ON_START: 'false' } }), null)
  const config = tempDir('pm-config-')
  writeFileSync(join(config, 'config.json'), JSON.stringify({ askOnStart: false }))
  assert.equal(hook(root, 'context', { session: 's4', cwd: tempDir('pm-plain-'), env: { PM_CONFIG_DIR: config } }), null)
  assert.equal(readState(root, 'claude', 's4').asked, undefined)
})

test('훅: git 밖·빈 입력·깨진 JSON·없는 폴더는 출력 없이 종료 코드 0', () => {
  const { root } = setup()
  const env = { PM_ASK: 'off' }
  assert.equal(hook(root, 'context', { cwd: tempDir('pm-plain-'), env }), null)
  assert.equal(hook(root, 'context', { raw: '' }), null)
  assert.equal(hook(root, 'context', { raw: '{깨짐' }), null)
  assert.equal(hook(root, 'context', { cwd: 'C:/no/such/folder/here', env }), null)
  assert.match(hook(root, 'context', { session: 's9', cwd: 'C:/no/such/folder/here' }).text, /과제가 정해져 있지 않습니다/)
  assert.equal(hook(root, 'turn', { raw: '' }), null)
})

test('turn: 그대로면 출력 없음, 다른 세션이 바꾸면 바뀐 항목, 브랜치를 바꾸면 경고와 새 주입', () => {
  const { root, repo } = setup()
  hook(root, 'context', { cwd: repo })
  const t0 = Date.now()
  assert.equal(hook(root, 'turn', { cwd: repo }), null)
  test.diagnostic?.(`turn 빠른 경로 ${Date.now() - t0}ms`)

  const co = runPm(['checkout', 'knowledge/rail.md', '--agent', 'claude', '--session', 'other', '--project', 'p'], { root })
  writeFileSync(co.stdout.match(/변경안: (.+)/)[1].trim(), docs.proposed.replace('레일 노드 구조 해석', '다른 세션이 고친 요약'))
  assert.equal(runPm(['apply', '-m', 'other', '--agent', 'claude', '--session', 'other', '--project', 'p'], { root }).code, 0)
  const changed = hook(root, 'turn', { cwd: repo })
  assert.equal(changed.event, 'UserPromptSubmit')
  assert.match(changed.text, /바뀌었습니다/)
  assert.match(changed.text, /다른 세션이 고친 요약/)
  assert.equal(hook(root, 'turn', { cwd: repo }), null)

  git(repo, 'switch', '-q', '-c', 'feat/p2-branch')
  runPm(['link', 'p2', '--agent', 'claude', '--session', 'setup'], { root, cwd: repo })
  const switched = hook(root, 'turn', { cwd: repo })
  assert.match(switched.text, /이전 프로젝트\(p\)/)
  assert.match(switched.text, /\[프로젝트 메모리\] p2/)

  git(repo, 'switch', '-q', '-c', 'feat/none')
  assert.match(hook(root, 'turn', { cwd: repo }).text, /더 이상 프로젝트가 정해져 있지 않습니다/)
  assert.equal(hook(root, 'turn', { cwd: repo }), null)
})

test('turn: 자기 세션이 apply·add-source 한 변경은 다음 턴에 "바뀌었습니다"로 되돌아오지 않는다', () => {
  const { root, repo } = setup()
  hook(root, 'context', { cwd: repo })
  const co = runPm(['checkout', 'project.md', '--agent', 'claude', '--session', 's1'], { root, cwd: repo })
  assert.equal(co.code, 0, co.stderr)
  writeFileSync(co.stdout.match(/변경안: (.+)/)[1].trim(), docs.project.replace('개요 한 줄', '내가 고친 개요'))
  assert.equal(runPm(['apply', '-m', 'mine', '--agent', 'claude', '--session', 's1'], { root, cwd: repo }).code, 0)
  assert.equal(hook(root, 'turn', { cwd: repo }), null)
  const src = tempDir('pm-src-')
  write(src, 'a.md', '자료\n')
  assert.equal(runPm(['add-source', join(src, 'a.md'), '--as', 'mine', '--agent', 'claude', '--session', 's1'], { root, cwd: repo }).code, 0)
  assert.equal(hook(root, 'turn', { cwd: repo }), null)
})

test('turn: 상태가 없는 문서(project.md)는 바뀐 항목에 상태 괄호를 붙이지 않는다', () => {
  const { root, repo } = setup()
  hook(root, 'context', { cwd: repo })
  write(root, 'projects/p/project.md', docs.project.replace('개요 한 줄', '남이 고친 개요'))
  git(root, 'commit', '-q', '-am', 'other')
  const text = hook(root, 'turn', { cwd: repo }).text
  assert.match(text, /수정 project\.md — 테스트용 프로젝트/)
  assert.doesNotMatch(text, /\[-\]/)
})

test('Claude 훅은 작업 폴더(cd)가 아니라 세션을 시작한 폴더(CLAUDE_PROJECT_DIR)로 판정한다', () => {
  const { root, repo } = setup()
  const elsewhere = tempDir('pm-elsewhere-')
  const env = { CLAUDE_PROJECT_DIR: repo }
  assert.match(hook(root, 'context', { cwd: elsewhere, env }).text, /\[프로젝트 메모리\] p/)
  assert.equal(hook(root, 'turn', { cwd: elsewhere, env }), null)
})

test('Codex 훅은 CLAUDE_PROJECT_DIR 을 쓰지 않고 입력의 cwd 로 판정한다', () => {
  const { root, repo } = setup()
  const elsewhere = tempDir('pm-elsewhere-')
  const out = hook(root, 'context', { cwd: elsewhere, agent: 'codex', session: 'c1', env: { CLAUDE_PROJECT_DIR: repo } })
  assert.doesNotMatch(out.text, /\[프로젝트 메모리\] p —/)
  assert.match(out.text, /use <이름> --agent codex --session c1/)
  assert.match(out.text, /project-memory:project 스킬/)
  assert.doesNotMatch(out.text, /AskUserQuestion/)
})

test('에이전트가 다른 폴더로 옮겨 간 뒤에도 checkout 은 훅이 기록한 세션 폴더로 프로젝트를 정한다', () => {
  const { root, repo } = setup()
  hook(root, 'context', { cwd: repo })
  const elsewhere = tempDir('pm-elsewhere-')
  const r = runPm(['checkout', 'knowledge/rail.md', '--agent', 'claude', '--session', 's1'], { root, cwd: elsewhere })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /projects[\\/]p[\\/]knowledge[\\/]rail\.md/)
})

test('turn: 대화 중 pm use 하면 다음 턴에 주입된다', () => {
  const { root } = setup()
  const folder = tempDir('pm-docs-')
  assert.equal(hook(root, 'turn', { cwd: folder }), null)
  runPm(['use', 'p', '--agent', 'claude', '--session', 's1'], { root, cwd: folder })
  assert.match(hook(root, 'turn', { cwd: folder }).text, /\[프로젝트 메모리\] p — 테스트 과제/)
})

test('주입 글은 도구별 상한을 지킨다(codex 3000자)', () => {
  const { root, repo } = setup()
  for (let i = 0; i < 80; i++) {
    write(root, `projects/p/questions/q${i}.md`, docs.question.replace('수동에서 레일이 멈추나', `${'긴 질문 요약 '.repeat(8)}${i}`))
  }
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'many')
  const r = runPm(['context', '--agent', 'codex'], { root, input: JSON.stringify({ session_id: 'c1', cwd: repo, source: 'startup' }) })
  const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext
  assert.ok(text.length <= 3000, String(text.length))
  assert.match(text, /생략: 과제 \d+개/)
})
