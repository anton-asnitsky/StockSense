import {test} from 'node:test';
import assert from 'node:assert/strict';
import {changes, classify, simulate, summarize, jobs, inventory} from './pilot.mjs';

const deep = ['contracts','docs','images','integration','policy','quality','sbom','security','unit'];
const doc = 'docs/guide.md';
const unit = 'tools/contracts/test/unit/ci-policy.test.mjs';
test('classify complete changes, including both sides of a rename', () => {
  assert.deepEqual(classify([doc]), ['docs','policy','security']);
  assert.deepEqual(classify([unit]), ['contracts','integration','policy','quality','security','unit']);
  for (const p of ['contracts/api.yaml','pnpm-lock.yaml','Dockerfile','.github/workflows/ci.yml',
    'unknown','scripts/build','security/image-exceptions.json','tools/contracts/src/ci-policy.mjs']) {
    assert.deepEqual(classify([p]),deep);
    assert.deepEqual(classify([unit,doc,p]),deep);
  }
  const old = new Map([['Dockerfile','a'],[unit,'b']]);
  const head = new Map([[doc,'a'],[unit,'b']]);
  const merge = new Map([[doc,'a'],[unit,'c']]);
  assert.deepEqual(changes(old,head,merge), ['Dockerfile',unit,doc]);
  assert.deepEqual(classify(changes(old,head,merge)),deep);
  assert.deepEqual(changes(old,head,old), ['Dockerfile',doc]);
  for(const bad of [null,[],[''],['../docs/a.md'],['/docs/a.md'],['docs/a.md\n']])
    assert.throws(() => classify(bad));
  assert.throws(() => changes(undefined,head,merge));
  assert.throws(() => inventory('invalid'));
});

const context = {candidate:'fixture-tree',workflow:'fixture-workflow',event:'push',
  run:'123',attempt:'1',issuer:'trusted-fixture'};
const rows = deep.map(job => ({job,...context,status:'success',integrity:true,revoked:false,expires:101}));
const verdict = data => simulate(deep,context,data,100);
test('complete synthetic inputs only, unique current results', () => {
  assert.equal(verdict(rows),'SIMULATED_PASS');
  for (const invalid of [[],rows.slice(1),[...rows,rows[0]],[rows[1],...rows.slice(1)]])
    assert.equal(verdict(invalid),'BLOCKED');
  for (const key of Object.keys(context))
    assert.equal(verdict([{...rows[0],[key]:'different'},...rows.slice(1)]),'BLOCKED');
  for (const fault of [{integrity:false},{revoked:true},{expires:100},{expires:99},
    {job:'forged'},...['cancelled','skipped','failure','timeout','unavailable'].map(status=>({status}))]) {
    for (const index of [0,2,4]) {
      const broken = structuredClone(rows);
      Object.assign(broken[index],fault);
      assert.equal(verdict(broken),'BLOCKED');
    }
  }
});

test('independent feedback survives a timeout and unavailable approval', async () => {
  const results = await Promise.allSettled(deep.map(async job => {
    if (job === 'images') throw Error('synthetic transport timeout');
    if (job === 'policy') throw Error('synthetic authority unavailable');
    return job;
  }));
  const outcomes = rows.map((r,i) => ({...r,status:results[i].status==='fulfilled'?'success':'failure'}));
  assert.equal(verdict(outcomes),'BLOCKED');
  for(const job of ['quality','unit']) assert.equal(outcomes.find(x=>x.job===job).status,'success');
  assert.deepEqual(outcomes.filter(x=>x.status==='failure').map(x=>x.job),['images','policy']);
});

test('live trial never authorizes merge and no dependency can disappear', () => {
  const good = Object.fromEntries(jobs.map(id=>[id,'success']));
  assert.equal(summarize(good,'1').merge,'BLOCKED');
  assert.equal(summarize(good,'1').trialComplete,true);
  assert.equal(summarize(good,'2').trialComplete,false);
  assert.equal(summarize(good,undefined).trialComplete,false);
  for(const id of jobs) {
    for(const status of ['cancelled','skipped','failure',undefined]) {
      const result=summarize({...good,[id]:status},'1');
      assert.equal(result.trialComplete,false);
      assert.equal(result.merge,'BLOCKED');
    }
    const copy={...good};
    delete copy[id];
    assert.equal(summarize(copy,'1').trialComplete,false);
  }
  assert.equal(summarize({...good,untrusted:'success'},'1').trialComplete,false);
});

test('unverified scans, missing consumers and sub-threshold coverage deny eligibility', () => {
  const decide = ({coverage, complete, consumers, current, rollback, authority}) =>
    Number.isFinite(coverage) && coverage >= 80 && coverage <= 100 &&
    [complete,consumers,current,authority].every(v=>v===true) && rollback===false ?
      verdict(rows) : 'BLOCKED';
  const ok={coverage:80,complete:true,consumers:true,current:true,rollback:false,authority:true};
  assert.equal(decide(ok),'SIMULATED_PASS');
  for(const failure of [{coverage:79.99},{coverage:NaN},{complete:false},{consumers:false},
    {current:false},{rollback:true},{authority:false}]) assert.equal(decide({...ok,...failure}),'BLOCKED');
  for(const k of Object.keys(ok)) assert.equal(decide({...ok,[k]:undefined}),'BLOCKED');
});

test('base or PR drift breaks synthetic evidence even for an unchanged tree', () => {
  const expected={...context,candidate:'74/base/tree'};
  const records=rows.map(r=>({...r,candidate:expected.candidate}));
  for(const candidate of ['76/base/tree','74/new-base/tree'])
    assert.equal(simulate(deep,{...expected,candidate},records,100),'BLOCKED');
});
