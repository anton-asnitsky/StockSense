"""Read-only discovery. The coordinator validates these inputs before issuing an isolated batch."""
import json,re,subprocess
from urllib.parse import quote
REPOSITORY='anton-asnitsky/StockSense'
ID=1361237685
def api(path):
    result=subprocess.check_output(['gh','api','repos/'+REPOSITORY+'/'+path],timeout=60)
    return json.loads(result)
def oid(s):
    if not isinstance(s,str) or not re.fullmatch('[0-9a-f]{40}',s):raise ValueError('invalid object identity')
    return s
def one(n):
    if type(n)!=int or n<=0:raise ValueError('number')
    p=api('pulls/'+str(n))
    if p['number']!=n or p['state']!='open' or p['base']['repo']['id']!=ID:raise ValueError('PR drift')
    row=dict(pr=n,base=oid(p['base']['sha']),target=p['base']['ref'],original=oid(p['head']['sha']),
             draft=p['draft'],actor=p['user']['type'],headRepo=(p['head']['repo'] or {}).get('full_name'),repository=REPOSITORY)
    if not p.get('merge_commit_sha') or p.get('mergeable') is False or not row['headRepo']:
        return {**row,'blocked':'integration identity unavailable'}
    m=oid(p['merge_commit_sha'])
    obj=api('git/commits/'+m)
    if oid(obj['sha'])!=m or [oid(x['sha']) for x in obj['parents']]!=[row['base'],row['original']]:
        raise ValueError('superseded or ambiguous integration candidate')
    return {**row,'observedMerge':m,'observedTree':oid(obj['tree']['sha'])}
def numbers():
    ids=[]
    page=1
    while True:
        rows=api('pulls?state=open&sort=created&direction=asc&per_page=100&page='+str(page))
        if not isinstance(rows,list):raise ValueError('incomplete list')
        ids.extend(r['number'] for r in rows)
        if len(rows)<100:break
        page+=1
    if len(ids)!=len(set(ids)):raise ValueError('duplicate results')
    return sorted(ids)
def snapshot():
    ids=numbers()
    candidates=[one(n) for n in ids]
    branches={}
    for b in sorted({'main',*(r['target'] for r in candidates)}):
        meta=api('branches/'+quote(b,safe='/'))
        if meta['name']!=b:raise ValueError('branch identity')
        branches[b]=dict(sha=oid(meta['commit']['sha']),protected=meta['protected'],protection=meta.get('protection'))
    if any(branches[r['target']]['sha']!=r['base'] for r in candidates) or ids!=numbers():
        raise ValueError('superseded discovery')
    return dict(branches=branches,candidates=candidates)
if __name__=='__main__':print(json.dumps(snapshot(),indent=2))
