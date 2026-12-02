import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BoardStore } from '../src/board/store.mjs';
import { carrierSubmissionTicket, serveSubmissionBinding, submissionSocket } from '../src/board/dsh-binding.mjs';
import { acquireSessionPin, getCommandReceipt, releaseSessionPin, submitCommand, tryClaimSessionCleanup } from '../src/board/commands.mjs';
import { assertWorkspaceAvailable, claimGitWorkspaces, dispatchPreempt } from '../src/board/preempt.mjs';
import { consumeOwnerCommands, settleBoundary } from '../src/board/wake.mjs';
import { normalizePeerConfig } from '../src/peer/config.mjs';
import { applyLineage } from '../src/peer/lineage.mjs';
import { createPeerServer } from '../src/peer/server.mjs';
import { BridgeService } from '../src/service.mjs';
import { TaskStore } from '../src/store.mjs';
import { WorkspaceManager } from '../src/workspaces.mjs';
import { createDispatcher } from '../src/mcp.mjs';
import { mountBridge } from '../src/bootstrap.mjs';
import { makeTestDir } from './helpers/test-root.mjs';

const statuses = view => view.receipts.map(r => r.status);
const git = (cwd,...args) => execFileSync('git', args,{ cwd, windowsHide:true });
const rpc = (srv,id='brake') => srv.call('board_receipt',{ commandId:id });
const args = { commandId:'brake', targetWorkerId:'worker', expectedAttemptId:'a1', expectedControlRev:0, action:'preempt', payload:{} };

async function fixture(t, { harness='dsh', facts={}, fetchImpl, jobs, remote=false } = {}) {
  const root = makeTestDir('board-preempt');
  const cwd = path.join(root,'work'), stateDir = path.join(root,'state');
  mkdirSync(cwd);
  const board = new BoardStore({stateDir});
  const config = normalizePeerConfig({ schemaVersion:1,stateDir,peers:{'claude-code':{executable:process.execPath}} });
  const env = { AGENT_BRIDGE_SELF:'codex', DSH_MCP_TOKEN:'fixture' };
  const srv = createPeerServer({ config:{ ...config,bridge:{url:'http://localhost:3080/mcp'} },env,
    resolveLineage:async()=>applyLineage(env,null),bridgeClient:{controllerIdentity:async()=>({ self:'alice' })},
    jobs,fetchImpl,startSweepTimer:false });
  const binding = await srv.dshSubmissionBinding();
  const { treeId } = binding;
  const owner = remote ? 'other-owner' : binding.owner;
  board.upsertWorker({ workerId:'worker',treeId,rootTask:treeId,principal:'alice',owner,harness,attemptId:'a1',
    state:'running',controlRev:0,facts:{ cwd,taskId:'task',sessionId:'session',mode:'delegate',
      parkedReason:null,lastVerifiableStep:null,workspace:null,pendingCommands:[],missingEvidence:[],
      capabilities:{ supportedActions:['preempt'] },...facts } });
  t.after(async()=>{ await srv.close(); board.close(); rmSync(root,{recursive:true,force:true}); });
  const row = ()=>JSON.parse(board.db.prepare("SELECT facts FROM workers WHERE worker_id='worker'").get().facts);
  return { root,cwd,stateDir,board,srv,treeId,owner,row,config };
}

async function completed(srv, terminal) {
  for (let i=0;i<300;i++) {
    const result = await rpc(srv);
    if (result.receipts.at(-1).status === terminal) return result;
    await delay(10);
  }
  assert.fail('Missing '+terminal+' in '+JSON.stringify(await rpc(srv)));
}

test('owner process exits after dispatch; writable reconciliation records owner_offline and retains the pin', async t => {
  const f = await fixture(t,{remote:true});
  await f.srv.call('board_command',args);
  // A separate owner process exits inside its adapter, before it can write an ACK.
  const child = `
    import {BoardStore} from './src/board/store.mjs';
    import {consumeOwnerCommands} from './src/board/wake.mjs';
    import {dispatchPreempt} from './src/board/preempt.mjs';
    const db=new BoardStore({stateDir:process.argv[1]});
    const [request]=consumeOwnerCommands(db,'other-owner');
    await dispatchPreempt(db,request,{stop:async()=>process.exit(0)});
  `;
  execFileSync(process.execPath,['--input-type=module','-e',child,f.stateDir],{ stdio:'pipe' });
  await f.srv.call('board_command',args);
  assert.deepEqual(statuses(await rpc(f.srv)),['received','owner_claimed','dispatched','owner_offline']);
  assert.equal(f.row().preempt.stopConfirmed,false);
  assert.equal(tryClaimSessionCleanup(f.board,{harness:'dsh',sessionId:'session'}).claimed,false);
});

test('late stop receipt for a superseded attempt leaves newer state and receipts intact', async t => {
  const f = await fixture(t,{remote:true});
  await f.srv.call('board_command',args);
  const [request] = consumeOwnerCommands(f.board,f.owner);
  const gate = Promise.withResolvers();
  const flight = dispatchPreempt(f.board,request,{ stop:()=>gate.promise });
  const before = await rpc(f.srv);
  const nextFacts = {...f.row(),preempt:null,pendingCommands:[]};
  f.board.db.prepare("UPDATE workers SET attempt_id='a2',state='running',facts=? WHERE worker_id='worker'").run(JSON.stringify(nextFacts));
  const newCommand = { ...args,expectedAttemptId:'a2',expectedControlRev:1,commandId:'new-brake',
    treeId:f.treeId,issuer:'new-controller',principal:'alice' };
  const newReceipt = submitCommand(f.board,newCommand);
  const next = f.row();
  gate.resolve({ acknowledged:true,stopConfirmed:true,evidenceRef:'a1' });
  await flight;
  assert.deepEqual(f.row(),next);
  assert.deepEqual(getCommandReceipt(f.board,newCommand),newReceipt);
  assert.deepEqual(await rpc(f.srv),before);
});

test('lost cross-machine ACK replay returns the durable receipt without redispatch', async t => {
  const f = await fixture(t,{remote:true});
  const ownerDb = new BoardStore({stateDir:f.stateDir});
  await f.srv.call('board_command',args);
  const [cmd] = consumeOwnerCommands(ownerDb,f.owner);
  let calls = 0;
  const adapter = {stop:async()=>{ calls++; return { acknowledged:true,stopConfirmed:false }; }};
  await dispatchPreempt(ownerDb,cmd,adapter);
  const receipt = await rpc(f.srv);
  assert.deepEqual(statuses(receipt),['received','owner_claimed','dispatched','acknowledged','unknown']);
  assert.deepEqual(await f.srv.call('board_command',args),receipt);
  assert.deepEqual(consumeOwnerCommands(ownerDb,f.owner),[]);
  await dispatchPreempt(ownerDb,cmd,adapter);
  assert.equal(calls,1);
  ownerDb.close();
});

test('staged, unstaged, binary and untracked changes survive preempt and verified replay', async t => {
  const f = await fixture(t,{remote:true});
  git(f.cwd,'init','-q');
  git(f.cwd,'config','core.autocrlf','false');
  const file = path.join(f.cwd,'both.txt'), binary = path.join(f.cwd,'bytes.bin');
  writeFileSync(file,'base\n'); writeFileSync(binary,Buffer.from([0,7,8]));
  git(f.cwd,'add','--','both.txt','bytes.bin');
  git(f.cwd,'-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','fixture base');
  writeFileSync(file,'index\n'); writeFileSync(binary,Buffer.from([0,255,1]));
  git(f.cwd,'add','--','both.txt','bytes.bin');
  writeFileSync(file,'work\n'); writeFileSync(binary,Buffer.from([0,128,9]));
  mkdirSync(path.join(f.cwd,'sub'));
  const raw = Buffer.from([0,13,10,254]);
  writeFileSync(path.join(f.cwd,'sub','new.bin'),raw);
  const head = git(f.cwd,'rev-parse','HEAD').toString().trim();
  const before = git(f.cwd,'status','--porcelain=v1','-z');
  await f.srv.call('board_command',args);
  const [cmd] = consumeOwnerCommands(f.board,f.owner);
  await dispatchPreempt(f.board,cmd,{stop:async()=>({ acknowledged:true,stopConfirmed:true,evidenceRef:'task/a1' }),backupRoot:f.root});
  const result = await rpc(f.srv);
  assert.deepEqual(statuses(result),['received','owner_claimed','dispatched','acknowledged','stop_confirmed','artifact_preserved']);
  const manifest = f.row().preempt.artifact;
  assert.equal(manifest.head,head);
  assert.deepEqual(manifest.staged,['both.txt','bytes.bin']);
  assert.deepEqual(manifest.unstaged,['both.txt','bytes.bin']);
  assert.deepEqual(manifest.untracked,[{path:'sub/new.bin',sha256:createHash('sha256').update(raw).digest('hex')}]);
  const restored = path.join(manifest.backup,'reconstructed');
  for (const folder of [f.cwd,restored]) {
    assert.equal(git(folder,'rev-parse','HEAD').toString().trim(),head);
    assert.deepEqual(git(folder,'status','--porcelain=v1','-z'),before);
    assert.equal(git(folder,'show',':both.txt').toString(),'index\n');
    assert.deepEqual(git(folder,'show',':bytes.bin'),Buffer.from([0,255,1]));
    assert.deepEqual(readFileSync(path.join(folder,'bytes.bin')),Buffer.from([0,128,9]));
    assert.deepEqual(readFileSync(path.join(folder,'sub','new.bin')),raw);
    assert.equal(readFileSync(path.join(folder,'both.txt'),'utf8'),'work\n');
    assert.equal(git(folder,'for-each-ref','refs/stash').length,0);
  }
  for (const layer of ['staged','unstaged'])
    assert.match(readFileSync(path.join(manifest.backup,layer+'.patch'),'utf8'),/GIT binary patch/);
  assert.throws(()=>assertWorkspaceAvailable(f.board,f.cwd,'integration'),{ code:'WORKSPACE_PINNED' });
  await assert.rejects(f.srv.call('board_handoff',{commandId:'brake',artifactRef:f.root}),{code:'ARTIFACT_MISMATCH'});
  const handoff = { commandId:'brake', artifactRef:manifest.backup };
  const accepted = await f.srv.call('board_handoff',handoff);
  assert.deepEqual(await f.srv.call('board_handoff',handoff),accepted);
  assert.equal(accepted.attemptId,'a1');
  assertWorkspaceAvailable(f.board,f.cwd,'integration');
  assert.equal(f.board.db.prepare("SELECT count(*) AS n FROM session_pins WHERE reason='dirty_workspace' AND holder='worker'").get().n,0);
});

test('direct child kill ACK leaves restart, integration and cleanup blocked', async t => {
  let f, kills = 0, launches = 0;
  const jobs = { allocate:()=>({ jobId:'unused' }),start:async()=>{launches++;},
    wait:async()=>({ jobId:'a1',target:'claude-code',boardBinding:{owner:f.owner,workerId:'worker',principal:'alice'} }),
    cancel:async()=>{kills++;return {cancelRequested:true,killConfirmed:true,stopped:true};},close:async()=>{} };
  f = await fixture(t,{harness:'claude-code',jobs});
  await f.srv.call('board_command',args);
  const receipt = await completed(f.srv,'unknown');
  assert.equal(receipt.receipts.at(-1).code,'STOP_UNCONFIRMED');
  assert.equal(kills,1);
  assert.equal(f.row().preempt.stopConfirmed,false);
  assert.equal(settleBoundary(f.board,{workerId:'worker',attemptId:'a1',completed:false,stopped:true}),false);
  await assert.rejects(f.srv.call('peer_ask',{target:'claude-code',mode:'review',cwd:f.cwd,prompt:'restart',waitMs:0}),{code:'WORKSPACE_PINNED'});
  const other = createPeerServer({config:f.config,env:{AGENT_BRIDGE_SELF:'codex',DSH_BRIDGE_DISABLED:'1'},jobs,startSweepTimer:false});
  try {
    await assert.rejects(other.call('peer_ask',{target:'claude-code',mode:'review',cwd:f.cwd,prompt:'restart',waitMs:0}),{code:'WORKSPACE_PINNED'});
  } finally { await other.close(); }
  assert.equal(launches,0);
  assert.deepEqual(tryClaimSessionCleanup(f.board,{harness:'claude-code',sessionId:'session'}),{claimed:false,reasons:['active_attempt','dirty_workspace']});
});

test('DSH workspace tools honor the shared peer Board before review invalidation, Git changes or cleanup', async t => {
  const f = await fixture(t, { harness:'claude-code', remote:true });
  const tokenFile = path.join(f.root,'alice.token');
  writeFileSync(tokenFile,'fixture'.padEnd(64,'x'));
  const host = await mountBridge({ get:() => undefined,webServer:{ register:() => () => {} } },
    { dataDirectory:path.join(f.cwd,'dsh'),boardStateDir:f.stateDir,ownerId:'test-workspace-guard',controllers:[{ id:'alice',tokenFile }] });
  const { store, workspaces, adapter } = host.service;
  let cleanups = 0, onCleanup;
  adapter.cleanup = async () => { cleanups++; onCleanup?.(); return { cleaned:true }; };
  try {
    const repository = path.join(f.root,'repository');
    mkdirSync(repository);
    git(repository,'init','-q','-b','main');
    const tree = git(repository,'write-tree').toString().trim();
    const head = git(repository,'-c','user.name=Fixture','-c','user.email=test@example.invalid',
      'commit-tree',tree,'-m','base').toString().trim();
    git(repository,'update-ref','refs/heads/main',head);
    const { task } = store.submit({ idempotencyKey:'workspace',revision:1,dependencies:[],cwd:repository },
      { submittedBy:'alice',via:null });
    const workspace = await workspaces.create({ taskId:task.id, repository, baseRef:'HEAD' });
    const review = await workspaces.review(workspace,{ head,contractVersion:'1',passed:true,checks:[] });
    store.update(task.id,{ workspace,review,status:'completed',activeJobs:0,stopConfirmed:true,endedAt:1,
      resultCollected:true,artifactState:'preserved',sessionId:'dsh-session' });
    const dispatch = createDispatcher(host.service);
    const call = (tool, args) => dispatch(tool, { taskId:task.id,...args }, { principal:{ id:'alice',admin:false },controllerIds:['alice'],via:null });
    const refresh = () => call('bridge_workspace_refresh',{ targetRepository:repository,expectedTargetHead:head });
    const integrate = () => call('bridge_workspace_integrate',{ targetRepository:repository,contractVersion:'1' });
    const cleanup = () => call('bridge_cleanup',{ dryRun:false });
    const pinned = { code:'WORKSPACE_PINNED' };
    const snapshot = () => [git(repository,'show-ref').toString(),git(repository,'worktree','list','--porcelain').toString(),
      git(workspace.path,'rev-parse','HEAD').toString(),store.get(task.id).review];
    const original = snapshot();
    // The running peer holds an ancestor of the source, even before preemption.
    await assert.rejects(refresh(),pinned);
    await assert.rejects(integrate(),pinned);
    await assert.rejects(cleanup(),pinned);
    await f.srv.call('board_command',args);
    consumeOwnerCommands(f.board,f.owner);
    await assert.rejects(cleanup(),pinned);
    // Leave only stopConfirmed=false as the source guard.
    f.board.db.prepare("DELETE FROM session_pins WHERE holder='worker'").run();
    await assert.rejects(refresh(),pinned);
    await assert.rejects(integrate(),pinned);
    await assert.rejects(cleanup(),pinned);
    assert.deepEqual(snapshot(),original);
    f.board.db.prepare("UPDATE workers SET state='settled',facts=json_set(facts,'$.preempt.stopConfirmed',1) WHERE worker_id='worker'").run();

    // An independent pin below the target must also block integration.
    const targetChild = path.join(repository,'child');
    mkdirSync(targetChild);
    const pin = { harness:'codex',sessionId:'workspace:' + targetChild,holder:'target-peer',reason:'dirty_workspace' };
    acquireSessionPin(f.board,pin);
    await assert.rejects(integrate(),pinned);
    releaseSessionPin(f.board,pin);
    const rawPin = { harness:'dsh',sessionId:'dsh-session',holder:'parked-worker',reason:'parked' };
    acquireSessionPin(f.board,rawPin);
    await assert.rejects(cleanup(),pinned);
    assert.equal(cleanups,0);
    assert.deepEqual(snapshot(),original);
    releaseSessionPin(f.board,rawPin);
    onCleanup = () => acquireSessionPin(f.board,rawPin);
    await assert.rejects(cleanup(),pinned);
    assert.equal(cleanups,1);
    assert.deepEqual(snapshot(),original);
    onCleanup = undefined;
    releaseSessionPin(f.board,rawPin);
    assert.equal((await cleanup()).cleaned,true);
    assert.equal(cleanups,2);
    assert.equal(existsSync(workspace.path),false);
    assert.equal(git(repository,'worktree','list','--porcelain').toString().includes(workspace.branch),false);
  } finally { await host.close(); }
});

test('DSH dispatch checks every effective write root, including roots outside the task cwd', async t => {
  const f = await fixture(t, { remote:true });
  const cwd = path.join(f.root,'unrelated');
  mkdirSync(cwd);
  const store = new TaskStore({directory:path.join(f.root,'tasks'),ownerId:'host'});
  let starts = 0;
  const service = new BridgeService({store,boardStateDir:f.stateDir,adapter:{
    models:async()=>[{provider:'deepseek-official',models:[{id:'deepseek-flash'}]}],
    start:async()=>{ starts++; return {}; },
  }});
  try {
    await f.srv.call('board_command',args);
    const task = await service.submit({schemaVersion:1,idempotencyKey:'other-root',revision:1,projectId:'test',
      title:'write two roots',objective:'bounded write',cwd,role:'implement',acceptance:['write'],materials:[],contractVersion:'1',
      scope:{readRoots:[f.root],writeRoots:[cwd,path.join(f.cwd,'out')],allowedTools:['write'],
        allowShell:false,allowNetwork:false,allowDelegation:false}},{submittedBy:'alice',via:null});
    for (let i=0;i<100 && !store.get(task.id).endedAt;i++) await delay(10);
    const settled = store.get(task.id);
    assert.equal(settled.status,'failed');
    assert.equal(settled.error.code,'WORKSPACE_PINNED');
    assert.equal(settled.stopConfirmed,true);
    assert.equal(Boolean(settled.dispatchStarted),false);
    assert.equal(starts,0);
  } finally { service.close(); store.close(); }
});

test('a preempt competing with an executing Git merge can acquire ownership only after Git exits', async t => {
  const f = await fixture(t,{remote:true});
  git(f.cwd,'init','-q','-b','main');
  const tree = git(f.cwd,'write-tree').toString().trim();
  const commit = (...args) => git(f.cwd,'-c','user.name=Fixture','-c','user.email=test@example.invalid',
    'commit-tree',tree,...args).toString().trim();
  const base = commit('-m','base');
  git(f.cwd,'update-ref','HEAD',base);
  const manager = new WorkspaceManager({root:path.join(f.root,'managed'),
    beforeMutation:(_id,operation,_target,roots)=>claimGitWorkspaces(f.stateDir,{},operation,roots)});
  const work = await manager.create({taskId:'work',repository:f.cwd,baseRef:'HEAD'});
  const head = commit('-p',base,'-m','change');
  git(work.path,'update-ref','HEAD',head);
  const review = await manager.review(work,{head,contractVersion:'1',passed:true,checks:[]});
  const hooks = path.join(f.cwd,'.git','hooks');
  writeFileSync(path.join(hooks,'post-merge'), '#!/bin/sh\n: > .git/merge-started\ni=0\nwhile [ ! -f .git/merge-finish ] && [ "$i" -lt 300 ]; do sleep 0.1; i=$((i+1)); done\n', {mode:0o755});
  git(f.cwd,'config','core.hooksPath',hooks);
  const merging = manager.integrate(work,{targetRepository:f.cwd,review,contractVersion:'1',checks:[]});
  try {
    while (!existsSync(path.join(f.cwd,'.git','merge-started'))) {
      const finished = await Promise.race([merging.then(()=>true),delay(50,false)]);
      assert.equal(finished,false,'Git exited before the post-merge hook signalled');
    }
    await assert.rejects(f.srv.call('board_command',args),{code:'WORKSPACE_PINNED'});
    await assert.rejects(rpc(f.srv),{code:'BOARD_COMMAND_NOT_FOUND'});
  } finally {
    writeFileSync(path.join(f.cwd,'.git','merge-finish'),'');
    await merging;
  }
  assert.equal(git(f.cwd,'rev-parse','HEAD').toString().trim(),head);
  await f.srv.call('board_command',args);
  assert.equal(f.row().preempt.status,'received');
  assert.throws(()=>claimGitWorkspaces(f.stateDir,{},'integrate',[work.path,f.cwd]),{code:'WORKSPACE_PINNED'});
  assertWorkspaceAvailable(f.board,work.path,'cleanup');
});

test('desktop queue, agentapi and unmanaged delegates report unsupported without process cancellation', async t => {
  for (const [harness,adapter] of [['codex','queue'],['antigravity','agentapi'],['claude-code','unmanaged']]) {
    const f = await fixture(t,{harness,facts:{adapter},jobs:{close:async()=>{}}});
    const caps = await f.srv.call('board_capabilities',{targetWorkerId:'worker'});
    assert.equal(caps.preempt,'unsupported');
    await f.srv.call('board_command',args);
    assert.equal((await completed(f.srv,'unsupported')).receipts.at(-1).code,'ACTION_UNSUPPORTED');
    assert.equal(f.row().preempt,undefined);
    assertWorkspaceAvailable(f.board,f.cwd,'restart');
    assert.equal(f.board.db.prepare("SELECT count(*) AS n FROM session_pins WHERE holder='worker'").get().n,0);
  }
});

test('DSH compares expectedAttemptId before any cancellation intent or event; legacy cancel still works', async t => {
  const directory = makeTestDir('preempt-service');
  const store = new TaskStore({directory,ownerId:'host'});
  t.after(()=>{ store.close(); rmSync(directory,{recursive:true,force:true}); });
  const service = new BridgeService({store,adapter:{}});
  const {task} = store.submit({idempotencyKey:'case',revision:1,dependencies:[]},{submittedBy:'alice',via:null});
  const events = store.events(task.id);
  await assert.rejects(service.cancel(task.id,'late',{expectedAttemptId:'old'}),{code:'STALE_ATTEMPT'});
  assert.deepEqual(store.get(task.id),task);
  assert.deepEqual(store.events(task.id),events);
  assert.equal((await service.cancel(task.id,'legacy')).cancel.accepted,true);
  await assert.rejects(service.cancel(task.id,'still late',{expectedAttemptId:'old'}),{code:'STALE_ATTEMPT'});
  const second = store.submit({idempotencyKey:'guarded',revision:1,dependencies:[]},{submittedBy:'alice',via:null}).task;
  const guarded = await service.cancel(second.id,'current',{expectedAttemptId:second.attemptId});
  assert.equal(guarded.cancel.accepted,true);
  assert.equal(store.get(second.id).cancellationRequested.reason,'current');
});

test('a writable v2 upgrade releases only the historical unsupported preempt holder', async t => {
  const f = await fixture(t,{harness:'codex',facts:{adapter:'queue'}});
  await f.srv.call('board_command',args);
  await completed(f.srv,'unsupported');
  // Restore the original v2 representation of this recorded desktop request.
  f.board.db.exec('ALTER TABLE session_pins DROP COLUMN claim');
  f.board.db.prepare("UPDATE workers SET state='unknown',facts=json_set(facts,'$.preempt',json(?)) WHERE worker_id='worker'")
    .run(JSON.stringify({commandId:'brake',attemptId:'a1',directory:f.cwd,stopConfirmed:false,status:'unsupported'}));
  for (const holder of ['worker','independent']) acquireSessionPin(f.board,{harness:'codex',sessionId:'session',holder,reason:'dirty_workspace'});
  const reader = new BoardStore({stateDir:f.stateDir,readOnly:true});
  reader.close();
  assert.equal(f.row().preempt.status,'unsupported');
  const writer = new BoardStore({stateDir:f.stateDir});
  writer.close();
  assert.equal(f.row().preempt,undefined);
  assert.deepEqual(f.board.db.prepare('SELECT holder FROM session_pins').all().map(r=>r.holder),['independent']);
});

test('Board refuses unfenced DSH transport and never retries as an unguarded cancel', async t => {
  let calls = 0;
  const dispatch = createDispatcher({store:{get:()=>({id:'task',submittedBy:'alice'})},cancel:(_id,_reason,opts)=>opts?.expectedAttemptId ? Promise.resolve({cancel:{accepted:true},id:'task',attemptId:opts.expectedAttemptId,submittedBy:'alice',stopConfirmed:true,activeJobs:0,activeChildren:0,dispatchPending:false,status:'cancelled'}) : assert.fail('unguarded cancel')});
  assert.equal((await dispatch('bridge_cancel',{taskId:'task',expectedAttemptId:'a1',reason:'fenced'},{principal:{id:'alice',admin:false},controllerIds:['alice'],via:null})).cancel.accepted,true);
  const f = await fixture(t,{fetchImpl:async (_url,opts)=>{
    const { name,arguments:body } = JSON.parse(opts.body).params;
    if (name === 'bridge_check') return Response.json({result:{structuredContent:{task:{id:'task',submittedBy:'alice',attemptId:'a1'}}}});
    assert.equal(name,'bridge_cancel'); assert.equal(body.expectedAttemptId,'a1'); calls++;
    return Response.json({result:{isError:true,content:[{type:'text',text:JSON.stringify({code:'INVALID_ARGUMENTS',message:'Unexpected expectedAttemptId'})}]}});
  }});
  await f.srv.call('board_command',args);
  await completed(f.srv,'unsupported');
  assert.equal(calls,1);
  assert.equal(f.row().preempt,undefined);
  assertWorkspaceAvailable(f.board,f.cwd,'restart');
});

test('attempt-bound DSH host receipts require a contained scope and zero live children', async t => {
  for (const [activeChildren,backgroundJobs,confirmed] of [
    [0,'denied (no backgroundJobs grant)',true], [1,'denied (no backgroundJobs grant)',false],
    [0,'operator profiles only',false],
  ]) {
    let calls = 0;
    const f = await fixture(t,{fetchImpl:async(_url,opts)=>{
      const {name,arguments:body} = JSON.parse(opts.body).params;
      const task = { id:'task',submittedBy:'alice',attemptId:'a1',cwd:f.cwd,sessionId:'session' };
      if (name === 'bridge_check') return Response.json({result:{structuredContent:{task}}});
      assert.equal(name,'bridge_cancel'); assert.equal(body.expectedAttemptId,'a1'); calls++;
      return Response.json({result:{structuredContent:{...task,status:'cancelled',activeJobs:0,activeChildren,
        effectivePolicy:{enforced:true,requested:{allowShell:false,allowDelegation:false},enforcement:{
          backgroundJobs,childSessions:'denied (no childSessions grant)'}},dispatchPending:false,
        stopConfirmed:true,cancel:{accepted:true,stopConfirmed:true,remaining:[]}}}});
    }});
    if (confirmed) {
      git(f.cwd,'init','-q');
      git(f.cwd,'-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','base');
    }
    await f.srv.call('board_command',args);
    const view = await completed(f.srv,confirmed?'artifact_preserved':'unknown');
    assert.equal(statuses(view).includes('stop_confirmed'),confirmed);
    assert.equal(f.row().preempt.stopConfirmed,confirmed);
    assert.equal(calls,1);
  }
});

test('a native controller session recovers a preempt after restart and releases only the accepted artifact', async t => {
  const root = makeTestDir('board-handoff');
  const cwd = path.join(root,'work'), stateDir = path.join(root,'board');
  mkdirSync(cwd);
  git(cwd,'init','-q');
  const tree = git(cwd,'write-tree').toString().trim();
  const head = git(cwd,'-c','user.name=Fixture','-c','user.email=test@example.invalid','commit-tree',tree,'-m','base').toString().trim();
  git(cwd,'update-ref','HEAD',head);
  writeFileSync(path.join(cwd,'artifact.txt'),'preserve this');
  const store = new TaskStore({directory:path.join(root,'tasks'),ownerId:'test-host'});
  let callbacks, cancels = 0;
  const adapter = { models:async()=>[{provider:'deepseek-official',models:[{id:'deepseek-flash'}]}], capabilities:async()=>({}),
    start:async(task,cb) => {
      callbacks = cb;
      return { sessionId:'test-session',requestId:'req',effectiveModel:task.effectiveModel,effectivePolicy:{
        enforced:true,requested:{allowShell:false,allowDelegation:false},enforcement:{
          backgroundJobs:'denied (no backgroundJobs grant)',childSessions:'denied (no childSessions grant)'} } };
    },
    followup: (task,cb) => adapter.start(task,cb),
    cancel:async()=>{ cancels++; return { accepted:true,stopConfirmed:false,remaining:['draining'] }; } };
  const service = new BridgeService({store,adapter,boardStateDir:stateDir});
  const dispatch = createDispatcher(service);
  const context = {principal:{id:'alice',admin:false},controllerIds:['alice'],via:null};
  const config = normalizePeerConfig({schemaVersion:1,stateDir,peers:{'claude-code':{executable:process.execPath}}});
  const session = randomUUID();
  const open = (thread, principal = 'alice') => createPeerServer({config:{...config,bridge:{url:'http://localhost:3080/mcp'}},
    env:{AGENT_BRIDGE_SELF:'codex',DSH_MCP_TOKEN:'fixture',CODEX_THREAD_ID:thread},
    bridgeClient:{controllerIdentity:async()=>({self:principal})},resolveLineage:async env=>applyLineage(env,null),
    taskStore:store,startSweepTimer:false,fetchImpl:async(_url,options) => {
      const {name,arguments:args} = JSON.parse(options.body).params;
      return Response.json({result:{structuredContent:await dispatch(name,args,context)}});
    }});
  let peer = open(session);
  const socket = submissionSocket(randomUUID());
  const closeBinding = await serveSubmissionBinding(socket,stateDir,()=>peer.dshSubmissionBinding());
  t.after(async()=>{ await closeBinding(); await peer.close(); service.close(); store.close(); rmSync(root,{recursive:true,force:true}); });
  const task = await dispatch('bridge_submit',{packet:{
    schemaVersion:1,idempotencyKey:'late-stop',revision:1,projectId:'handoff',title:'handoff fixture',objective:'bounded read',
    cwd,role:'investigate',acceptance:['artifact preserved'],scope:{readRoots:[cwd],writeRoots:[],allowedTools:['read_file'],
      allowShell:false,allowNetwork:false,allowDelegation:false},materials:[],contractVersion:'1',
  }},{...context,boardTicket:await carrierSubmissionTicket(socket)});
  let worker;
  for (let i=0;i<500;i++) {
    worker = (await peer.call('board_status')).workers.find(w=>w.facts.taskId === task.id);
    if (worker?.state === 'running' && worker.facts.sessionId) break;
    await delay(10);
  }
  assert.equal(worker?.state,'running');
  await peer.call('board_command',{commandId:'brake',targetWorkerId:worker.workerId,expectedControlRev:worker.controlRev,
    expectedAttemptId:worker.attemptId,action:'preempt',payload:{}});
  await completed(peer,'unknown');
  const board = new BoardStore({stateDir,readOnly:true});
  try {
    const handoff = {commandId:'brake',artifactRef:cwd};
    await assert.rejects(peer.call('board_handoff',handoff),{code:'STOP_UNCONFIRMED'});
    assert.throws(()=>assertWorkspaceAvailable(board,cwd,'restart'),{code:'WORKSPACE_PINNED'});
    const receipt = await rpc(peer);
    const binding = await peer.dshSubmissionBinding();
    await peer.close();
    for (const foreign of [open(randomUUID()), open(session, 'bob'), open(undefined)]) {
      try {
        await assert.rejects(rpc(foreign),{code:'BOARD_COMMAND_NOT_FOUND'});
        await assert.rejects(foreign.call('board_handoff',handoff),{code:'BOARD_COMMAND_NOT_FOUND'});
      } finally { await foreign.close(); }
    }
    peer = open(session);
    const resumedBinding = await peer.dshSubmissionBinding();
    assert.equal(resumedBinding.treeId,binding.treeId);
    assert.notEqual(resumedBinding.owner,binding.owner);
    assert.deepEqual(await rpc(peer),receipt);
    callbacks.onResult({status:'cancelled',text:'stopped',stopConfirmed:true,activeJobs:0,activeChildren:0});
    await assert.rejects(peer.call('board_handoff',{...handoff,artifactRef:root}),{code:'ARTIFACT_MISMATCH'});
    assert.throws(()=>assertWorkspaceAvailable(board,cwd,'restart'),{code:'WORKSPACE_PINNED'});
    handoff.artifactRef = (await rpc(peer)).receipts.at(-1).evidenceRef;
    const result = await peer.call('board_handoff',handoff);
    assert.deepEqual(await peer.call('board_handoff',handoff),result);
    assertWorkspaceAvailable(board,cwd,'restart');
    assert.equal(board.db.prepare("SELECT count(*) AS n FROM session_pins WHERE holder=? AND reason='dirty_workspace'").get(worker.workerId).n,0);
    assert.equal(readFileSync(path.join(cwd,'artifact.txt'),'utf8'),'preserve this');
    assert.equal(cancels,1);
    const next = await dispatch('bridge_followup',{taskId:task.id,revision:1,afterAttemptId:worker.attemptId,
      followupId:'after-handoff',text:'inspect the preserved artifact' },context);
    let resumed;
    for (let i=0;i<500;i++) {
      resumed = (await peer.call('board_status')).workers.find(w=>w.workerId === worker.workerId);
      if (resumed?.state === 'running' && resumed.attemptId === next.attemptId) break;
      await delay(10);
    }
    assert.equal(resumed.attemptId,next.attemptId);
    assert.equal(resumed.state,'running');
    assert.deepEqual(await peer.call('board_handoff',handoff),result);
    callbacks.onResult({status:'completed',text:'inspected',stopConfirmed:true,activeJobs:0,activeChildren:0});
  } finally { board.close(); }
});
