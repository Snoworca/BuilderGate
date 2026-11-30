import json,subprocess,sys,re
# usage: anchors.py review.json "range" denominator.txt
rev=json.load(open(sys.argv[1])); rng=sys.argv[2].split(); den={l.split()[0]:int(l.split()[1]) for l in open(sys.argv[3]) if l.strip()}
rows={r['file']:r for r in rev.get('coverage_rows',[])}
bad=[]
def norm(a):
    a=a.strip()
    if a[:1] in '+-': a=a[1:].strip()
    return a
for f,tot in den.items():
    r=rows.get(f)
    if r is None: bad.append((f,'missing row')); continue
    d=subprocess.run(['git','diff','-U0',*rng,'--',f],capture_output=True,text=True).stdout.splitlines()
    hunks=[];cur=None;inh=False
    for line in d:
        if line.startswith('@@'): cur=[];hunks.append(cur);inh=True;continue
        if not inh: continue
        if line[:1] in '+-':
            s=line[1:].strip()
            if s: cur.append(line[0]+s)
    groups={}
    for h in hunks:
        if h: groups.setdefault('\x1f'.join(h),h)
    glist=list(groups.values())
    anchors=r.get('anchors',[])
    if len(anchors)!=tot or len(glist)!=tot: bad.append((f,f'count anchors={len(anchors)} total={tot} groups={len(glist)}'))
    if len(set(map(norm,anchors)))!=len(anchors): bad.append((f,'duplicate anchor'))
    used=set()
    for a in anchors:
        na=norm(a); hit=None
        for i,g in enumerate(glist):
            if i in used: continue
            if any(x[1:]==na for x in g) or (re.fullmatch(r'[A-Za-z_$][\w$.]*',na) and any(re.search(r'(?<![\w$])'+re.escape(na)+r'(?![\w$])',x[1:]) for x in g)):
                hit=i;break
        if hit is None: bad.append((f,'anchor not matched: '+a[:100]))
        else: used.add(hit)
print('COVERAGE_OK' if not bad else 'COVERAGE_BAD'); [print(b) for b in bad]
