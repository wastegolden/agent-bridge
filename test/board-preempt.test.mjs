import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BoardStore } from '../src/board/store.mjs';
import { getCommandReceipt, submitCommand, tryClaimSessionCleanup } from '../src/board/commands.mjs';
import { assertWorkspaceAvailable, dispatchPreempt } from '../src/board/preempt.mjs';
import { consumeOwnerCommands, settleBoundary } from '../src/board/wake.mjs';
import { normalizePeerConfig } from '../src/peer/config.mjs';
import { applyLineage } from '../src/peer/lineage.mjs';
import { createPeerServer } from '../src/peer/server.mjs';
import { BridgeService } from '../src/service.mjs';
import { TaskStore } from '../src/store.mjs';
import { createDispatcher } from '../src/mcp.mjs';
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
  const { treeId } = await srv.call('board_status');
  const owner = remote ? 'other-owner' : treeId;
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

test('owner process exits after dispatch; observer receipts owner_offline and retains pin', async t => {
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
  for (const op of ['integration','cleanup']) assert.throws(()=>assertWorkspaceAvailable(f.board,f.cwd,op),{code:'WORKSPACE_PINNED'});
  assert.deepEqual(tryClaimSessionCleanup(f.board,{harness:'claude-code',sessionId:'session'}),{claimed:false,reasons:['dirty_workspace']});
});

test('desktop queue, agentapi and unmanaged delegates report unsupported without process cancellation', async t => {
  for (const [harness,adapter] of [['codex','queue'],['antigravity','agentapi'],['claude-code','unmanaged']]) {
    const f = await fixture(t,{harness,facts:{adapter},jobs:{close:async()=>{}}});
    const caps = await f.srv.call('board_capabilities',{targetWorkerId:'worker'});
    assert.equal(caps.preempt,'unsupported');
    await f.srv.call('board_command',args);
    assert.equal((await completed(f.srv,'unsupported')).receipts.at(-1).code,'ACTION_UNSUPPORTED');
    assert.equal(f.row().preempt.stopConfirmed,false);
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
