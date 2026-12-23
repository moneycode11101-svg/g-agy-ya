import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  extractAntigravityElicitationForm, extractAntigravityUserInputQuestion,
  makeAntigravityUserInputResponse, isAntigravityForwardedChildToolUpdate,
  makeAntigravityUpdateStepsPlans, normalizeAntigravityToolCall, stripAntigravityAuthStdout,
  ToolStream, copyBoundedText, antigravityToolOutlivesPrompt,
} from '../electron/plugins/agent-agy/acpProtocol';
import { antigravitySessionMode, buildAntigravityPrompt } from '../electron/plugins/agent-agy/acpConfig';
import { antigravityEditPatch, isAntigravitySnippetPatch, readAntigravityPreEditFile } from '../electron/plugins/agent-agy/editLocation';
import { antigravitySessionBelongsToOtherWorkspace } from '../electron/plugins/agent-agy/sessionFiles';
import { classifyAntigravityFailure, watchAntigravityPromptOutcome } from '../electron/plugins/agent-agy/turnOutcome';
import { listRecentSessions, messagesFromSteps } from '../electron/plugins/agent-agy/transcript';

function temp(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-parity-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  fs.mkdirSync(path.join(dir, 'conversations'));
  return dir;
}

test('elicitation/create sorts indexed fields and round-trips labels, selections and free text', () => {
  const choices = [{const:'1', title:'First'}, {const:'2', title:'Second'}];
  const single = {type:'string', oneOf:choices};
  const other = {type:'string'};
  const form = extractAntigravityElicitationForm({mode:'form', message:'Choose', requestedSchema:{
    type:'object', properties:{
      q1:single, q1_other:other, q10:single, q10_other:other,
      q2:{type:'array', items:{anyOf:choices}}, q2_other:other,
    },
  }})!;
  assert.deepEqual(form.questions.map(q => q.id), ['q1','q2','q10']);
  assert.equal(form.questions[1].multiSelect, true);
  assert.deepEqual(form.respond({q1:'Second', q2:['Second','First','custom'], q10:'my choice'}), {
    action:'accept', content:{q1:'2', q2:['2','1'], q2_other:'custom', q10_other:'my choice'},
  });
});

test('interaction_* is single select and only returns a matching option id', () => {
  const request = {toolCall:{toolCallId:'interaction_1'}, options:[{optionId:'1',name:'Yes'}]};
  assert.equal(extractAntigravityUserInputQuestion(request)?.multiSelect, false);
  assert.deepEqual(makeAntigravityUserInputResponse(request,{interaction_1:'Yes'}),
    {outcome:{outcome:'selected',optionId:'1'}});
  assert.equal(makeAntigravityUserInputResponse(request,{interaction_1:['Yes','No']}), undefined);
});

test('pending edits use the pre-edit location or label ambiguous snippets', t => {
  const file = path.join(temp(t), 'old.txt');
  fs.writeFileSync(file, 'a\nb\nc\n');
  const input = {path:file, rawInput:{TargetContent:'b',ReplacementContent:'updated'}, readPreEditFile:readAntigravityPreEditFile};
  const patch = antigravityEditPatch(input);
  fs.writeFileSync(file, 'b\nb\n');
  assert.match(String(patch), /@@ -2/);
  assert.equal(isAntigravitySnippetPatch(String(antigravityEditPatch(input))), true);
});

test('forwarded child tools stay out of the parent checklist and ID-only followups are consumed', () => {
  const plans = makeAntigravityUpdateStepsPlans();
  const update = {sessionUpdate:'tool_call', toolCallId:'t', title:'Run update_steps',
    rawInput:{steps:[{title:'task',status:'done'}]}};
  const child = {sessionId:'parent',update:{...update, toolCallId:'12345678-1234-4321-abcd-123456789012:t'}};
  assert.ok(isAntigravityForwardedChildToolUpdate(child));
  assert.equal(plans(child), child);
  assert.deepEqual(plans({sessionId:'parent', update})?.update.entries,
    [{content:'task',priority:'medium',status:'completed'}]);
  assert.equal(plans({sessionId:'parent',update:{sessionUpdate:'tool_call_update', toolCallId:'t',status:'completed'}}),undefined);
});

test('nonzero exit overrides completed and terminal bytes reassemble across frames', () => {
  const result = normalizeAntigravityToolCall({status:'completed',rawOutput:{exitCode:1,combined_output:'bad'}});
  assert.equal(result.status, 'failed');
  assert.equal(result.aggregatedOutput, 'bad');
  assert.ok(antigravityToolOutlivesPrompt({title:'Running schedule'}));
  assert.ok(!antigravityToolOutlivesPrompt({kind:'execute',rawInput:{IsDaemon:true}}));
  const stream = new ToolStream();
  stream.bind('cmd',[{type:'terminal',terminalId:'term'}]);
  const bytes = Buffer.from('잼');
  const append = (data: Buffer) => stream.append({sessionUpdate:'terminal_output_chunk',terminalId:'term',data:data.toString('base64')});
  assert.equal(append(bytes.subarray(0,1)),undefined);
  assert.deepEqual(append(bytes.subarray(1)),{toolId:'cmd',delta:'잼'});
  assert.equal(stream.finish('cmd'),'잼');
  assert.equal(copyBoundedText('a😀bc',3),'a…');
});

test('mode clamp and stdout OAuth filtering', () => {
  for (const id of ['auto','auto_edit','yolo']) assert.equal(antigravitySessionMode(id),'default');
  assert.equal(antigravitySessionMode('auto',{availableModes:[{id:'auto'}]}),'auto');
  assert.equal(stripAntigravityAuthStdout('Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth\n{}'), '{}');
});

test('inline media stops at 30 MiB; excess paths and PDF links are retained', t => {
  const root = temp(t);
  const files = ['a.png','b.mp3','c.jpg','d.pdf','e.md'].map((name,i) => {
    const file = path.join(root,name);
    fs.writeFileSync(file,'x');
    if (i < 2) fs.truncateSync(file, (i + 1) * 10 * 1024 * 1024);
    return file;
  });
  const blocks = buildAntigravityPrompt('see',files);
  assert.deepEqual(blocks.map(b => b.type),['image','audio','resource_link','resource','text']);
  assert.match(String(blocks.at(-1)?.text),/c\.jpg/);
});

test('turn outcome ignores old steps and distinguishes broken history from transient failures', t => {
  const root = temp(t);
  const db = new DatabaseSync(path.join(root,'conversations','session.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  const insert = db.prepare('INSERT INTO steps(step_type,step_payload) VALUES(17,?)');
  insert.run(Buffer.from('INVALID_MEDIA'));
  const check = watchAntigravityPromptOutcome('session', root);
  assert.equal(check(), undefined);
  insert.run(Buffer.from('reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2030-01-01T00:00:00Z'));
  assert.equal(check()?.resetAt, '2030-01-01T00:00:00Z');
  assert.equal(classifyAntigravityFailure('QUOTA_EXHAUSTED quotaResetDelay:1m2.5s',0)?.resetAt,'1970-01-01T00:01:02.500Z');
  insert.run(Buffer.from('VALIDATION_REQUIRED validation_url:https://accounts.google.com/check'));
  assert.equal(check()?.validationUrl,'https://accounts.google.com/check');
  insert.run(Buffer.from('request failed: stream idle timeout'));
  assert.equal(check()?.errorClass,'watchdog_stalled');
  for (const msg of ['INVALID_MEDIA','mediaresolve: request inline media budget exceeded','messages.2.content.0.thinking.signature: Field required']) {
    insert.run(Buffer.from(msg));
    assert.equal(check()?.broken,true);
    assert.equal(check()?.errorClass,'session_invalidated');
  }
});

test('trajectory metadata accepts nested and direct workspace URIs, blocks another workspace', t => {
  const profileDirectory = temp(t);
  const db = new DatabaseSync(path.join(profileDirectory,'conversations','s.db'));
  db.exec('CREATE TABLE trajectory_metadata_blob(data BLOB)');
  function field(n: number, data: Buffer) { return Buffer.concat([Buffer.from([n*8+2,data.length]),data]); }
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES(?)').run(Buffer.concat([
    field(1,field(1,Buffer.from('file:///project'))),field(7,Buffer.from('file:///other')),
  ]));
  db.close();
  const mismatch = (cwd:string) => antigravitySessionBelongsToOtherWorkspace({profileDirectory, sessionId:'s', cwd});
  assert.ok(mismatch('/wrong'));
  assert.ok(!mismatch('/other'));
  assert.ok(!mismatch('/project'));
});

test('CLI and App summaries merge by id and transcript results restore output and errors', t => {
  const root = temp(t);
  for (const name of ['antigravity', 'antigravity-cli']) {
    const dir = path.join(root,name);
    fs.mkdirSync(dir);
    const db = new DatabaseSync(path.join(dir,'conversation_summaries.db'));
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, last_modified_time TEXT)');
    const insert = db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)');
    insert.run(name,name,'2026-01-01 10:00:00');
    insert.run('shared',name,'2026-01-01 12:00:00');
    db.close();
  }
  assert.deepEqual(Object.fromEntries(listRecentSessions(10,root).map(s => [s.conversationId,s.source])),
    {antigravity:'app','antigravity-cli':'cli',shared:'cli'});
  const [msg] = messagesFromSteps([
    {type:'PLANNER_RESPONSE',tool_calls:[{name:'view_file',id:'a'},{name:'run_command',id:'b'}]},
    {type:'RUN_COMMAND',tool_call_id:'b',status:'FAILED',error:'bad'},
    {type:'VIEW_FILE',tool_call_id:'a',content:'ok'},
  ]);
  assert.deepEqual(msg.tools?.map(t => [t.status,t.outputPreview]),[['done','ok'],['error','bad']]);
});

test('cold resume configures Neon and answers ACP questions before delivering the cached edit patch', {timeout:10000}, async t => {
  const { AgyPluginBridge } = await import('../electron/plugins/agent-agy/bridge');
  const { AgyQuotaService } = await import('../electron/plugins/agent-agy/quota');
  const cwd = temp(t);
  const file = path.join(cwd, 'example.txt');
  fs.writeFileSync(file, 'first\nbefore\n');
  const bin = path.join(cwd, 'mock.cjs');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const send = o => console.log(JSON.stringify({jsonrpc:'2.0', ...o}));",
    "const sessionId = 'cold-resume';",
    "const update = update => send({method:'session/update',params:{sessionId,update}});",
    "let prompt;",
    "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
    " const {id,method,params,result} = JSON.parse(line);",
    " fs.appendFileSync(__dirname + '/wire', line + '\\n');",
    " if (method === 'initialize') {",
    "   console.log('Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/auth');",
    "   return send({id,result:{agentInfo:{version:'1.5.29'}}});",
    " }",
    " if (method === 'session/resume') return send({id,result:{sessionId,configOptions:[",
    "   {type:'select',id:'model',options:[{value:'gemini-4-neon'}]},",
    "   {type:'select',id:'thinking',category:'thought_level',options:[{value:'high'}]}]}});",
    " if (method === 'session/prompt') {",
    "   prompt = id;",
    "   update({sessionUpdate:'tool_call',toolCallId:'edit',status:'pending',title:'Run replace_file_content',",
    "     rawInput:{TargetFile:__dirname+'/example.txt',TargetContent:'before',ReplacementContent:'after'}});",
    "   return send({id:'ask',method:'elicitation/create',params:{sessionId,mode:'form',requestedSchema:{properties:{",
    "     q1:{type:'string',oneOf:[{title:'Continue',const:'1'}]},q1_other:{type:'string'}}}}});",
    " }",
    " if (id === 'ask') {",
    "   fs.writeFileSync(__dirname + '/example.txt','first\\nafter\\n');",
    "   update({sessionUpdate:'tool_call_update',toolCallId:'edit',status:'completed',rawInput:{file_path:'example.txt'}});",
    "   return send({id:prompt,result:{stopReason:'end_turn'}});",
    " }",
    " send({id,result:{}});",
    "});",
  ].join('\n'), {mode:0o755});
  const quota = new AgyQuotaService();
  const events: import('../src/shared/types').AgyEvent[] = [];
  const {promise, resolve} = Promise.withResolvers<void>();
  const bridge = new AgyPluginBridge({
    getConfig: () => ({defaultModel:'default',defaultEffort:'default',localPermission:'auto',defaultMode:'auto',allowedCommands:[]}),
    resolveBinary: () => bin, quota, persistSideEffects:false,
    emit: event => {
      events.push(event);
      if (event.type === 'question_request') bridge.respondQuestion('tab',event.request.requestId,{q1:'Continue'});
      if (event.type === 'done') resolve();
    },
  });
  t.after(() => { bridge.dispose(); quota.dispose(); });
  const started = await bridge.sendPrompt({tabSessionId:'tab',agyConversationId:'cold-resume',
    prompt:'go',cwd,model:'gemini-4-neon-high',effort:'default',mode:'auto'});
  assert.ok(started.ok, started.error);
  await promise;
  const wire = fs.readFileSync(path.join(cwd,'wire'),'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(wire.filter(m => m.method === 'session/set_config_option').map(m => m.params.value),
    ['gemini-4-neon','high']);
  assert.deepEqual(wire.find(m => m.id === 'ask').result, {action:'accept',content:{q1:'1'}});
  assert.match(events.find(e => e.type === 'tool_result')?.output || '', /@@ -2/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'first\nafter\n');
});

test('native error detail precedence, transport drops, and disk-full diagnosis', async t => {
  const { diskFullBeforeExit } = await import('../electron/plugins/agent-agy/turnOutcome');
  const log = path.join(temp(t), 'daemon.log');
  fs.writeFileSync(log, 'E1231 server.go:42] save: database or disk is full\nSIGABRT: abort\n' + 'x'.repeat(9000));
  assert.equal(diskFullBeforeExit(2, log), true);
  assert.equal(diskFullBeforeExit(1, log), false);
  assert.equal(classifyAntigravityFailure('RESOURCE_EXHAUSTED (code 429): Resets in 4m42s.', 0)?.resetAt,
    '1970-01-01T00:04:42.000Z');
  assert.equal(classifyAntigravityFailure('stream reading error: unexpected EOF')?.errorClass, 'provider_error');
  assert.equal(classifyAntigravityFailure('INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.')?.broken, true);
  assert.ok(!classifyAntigravityFailure('Error 400, Message: Unknown field reason:INVALID_MEDIA, Status: INVALID_ARGUMENT, Details: []')?.broken);
});

test('swarm launch counts are bounded, child records and artifacts stay under their native root', async t => {
  const { antigravitySubagentLaunches, readAntigravityChildrenAtWork, discoverArtifacts } =
    await import('../electron/plugins/agent-agy/childWork');
  assert.equal(antigravitySubagentLaunches({action:'add',n:1e9})?.length, 64);
  const root = temp(t);
  const plan = path.join(root, 'brain', 'root', 'implementation_plan.md');
  fs.mkdirSync(path.dirname(plan), {recursive:true});
  fs.writeFileSync(plan, 'plan');
  assert.deepEqual(discoverArtifacts('root', root), [fs.realpathSync(plan)]);
  assert.deepEqual(discoverArtifacts('../root', root), []);
  const db = new DatabaseSync(path.join(root, 'conversations', 'root.db'));
  db.exec('CREATE TABLE steps(idx INTEGER,step_type INTEGER,step_payload BLOB)');
  // metadata.tool_call.id and invoke_subagent.results[0].conversation_id
  const payload = Buffer.from([42, 5, 34, 3, 10, 1, 97, 250, 8, 5, 82, 3, 10, 1, 98]);
  db.prepare('INSERT INTO steps VALUES(1,127,?)').run(payload);
  db.close();
  assert.equal(readAntigravityChildrenAtWork('root','a',root)[0].sessionId,'b');
  assert.deepEqual(readAntigravityChildrenAtWork('root','different',root),[]);
});
