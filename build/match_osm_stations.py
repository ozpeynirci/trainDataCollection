# Bizim istasyonları (TCDD adları) OSM istasyonlarıyla eşler: ad benzerliği + yaklaşık konuma uzaklık.
# Girdi: data_src/osm/stations.json (OSM), data_src/osm/approx_positions.json (eski yaklaşık konumlar, ipucu)
# Çıktı: data_src/osm/station_match.json
import json, math, re, difflib, sys
S=[n for n in json.load(open('data_src/osm/stations.json')) if n['t'].get('station') not in ('subway','funicular','light_rail','monorail','tram') and n['t'].get('name')]
OUR=json.load(open('data_src/osm/approx_positions.json'))
TR=str.maketrans('ÇĞİIÖŞÜÂÎÛçğıiöşüâîû','CGIIOSUAIUcgiiosuaiu')
STOP={'GAR','GARI','ISTASYONU','ISTASYON','TREN','YHT','HIZLI','DURAK','DURAGI','STATION','RAILWAY','YENI'}
def norm(x):
    x=x.upper().translate(TR); x=re.sub(r'[^A-Z0-9 ]',' ',x)
    return [t for t in x.split() if t not in STOP]
def km(a,b): return math.hypot((a[1]-b[1])*math.cos(math.radians(38.4)),a[0]-b[0])*111
def sim(a,b):
    A,B=norm(a),norm(b)
    if not A or not B: return 0
    best=difflib.SequenceMatcher(None,' '.join(A),' '.join(B)).ratio()
    # parantez içi / tek token eşleşmesi (İSTANBUL(PENDİK) -> Pendik, SELÇUKLU YHT (KONYA))
    for a in A:
        for b in B:
            if len(a)>3 and len(b)>3: best=max(best,0.92*difflib.SequenceMatcher(None,a,b).ratio())
    return best
res={}
for key,o in OUR.items():
    ap=o['approx']; cands=[]
    for n in S:
        d=km(ap,(n['lat'],n['lon']))
        if d>30: continue
        nm=[n['t']['name']]+[n['t'][k] for k in ('name:tr','official_name','alt_name','old_name') if k in n['t']]
        s=max(sim(key,x) for x in nm)
        if ('YHT' in key)!=('YHT' in n['t']['name'].upper()): s-=0.05
        cands.append((s-d/150,s,d,n))
    cands.sort(key=lambda c:-c[0])
    if cands and (cands[0][1]>=0.85 or (cands[0][1]>=0.7 and cands[0][2]<10)):
        _,s,d,n=cands[0]; res[key]={'lat':n['lat'],'lon':n['lon'],'osm':n['id'],'osm_name':n['t']['name'],'sim':round(s,2),'km':round(d,1)}
    else:
        res[key]={'lat':None,'approx':ap,'best':[(c[3]['t']['name'],round(c[1],2),round(c[2],1)) for c in cands[:3]]}
OVR={'MENDERES':(38.2640451,27.1629949,'Cumaovası')}   # TCDD'nin MENDERES durağı = OSM Cumaovası
for k,(la,lo,nm) in OVR.items(): res[k]={'lat':la,'lon':lo,'osm':None,'osm_name':nm,'sim':1,'km':0,'manual':1}
json.dump(res,open('data_src/osm/station_match.json','w'),ensure_ascii=False,indent=0)
ok=[k for k,v in res.items() if v['lat']]; print(len(ok),'/',len(res))
for k,v in res.items():
    if not v['lat']: print('MISS',k,v['best'])
for k,v in sorted(res.items(),key=lambda kv:-(kv[1].get('km') or 0))[:25]:
    if v['lat']: print('FAR',k,'->',v['osm_name'],v['sim'],v['km'])
