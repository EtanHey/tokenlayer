"""Regenerate the 192 sampled cold-session binding fixtures; no network/tools."""
import hashlib, json
from pathlib import Path
out = Path(__file__).parent / 'generated'
out.mkdir(exist_ok=True)
rows = []
records = []
boolean = lambda v: 'TRUE' if v else 'FALSE'
for priorities in [(0, 0), (1, 0), (0, 1)]:
    for mask in range(64):
        accounts = [dict(id=i+1, priority=priorities[i], disabled=bool(mask & (1 << (3*i))),
                         excluded=bool(mask & (2 << (3*i))), cool=bool(mask & (4 << (3*i)))) for i in range(2)]
        eligible = [a for a in accounts if not (a['disabled'] or a['excluded'] or a['cool'])]
        pick = min(eligible, key=lambda a: (-a['priority'], a['id']))['id'] if eligible else 0
        rows.append(dict(accounts=accounts, pick=pick))
        def function(key, convert=str):
            return '[a \\in {1,2} |-> IF a=1 THEN '+convert(accounts[0][key])+' ELSE '+convert(accounts[1][key])+']'
        excluded = '[a \\in {1,2} |-> IF (a=1 /\\ '+boolean(accounts[0]['excluded'])+') \\/ (a=2 /\\ '+boolean(accounts[1]['excluded'])+') THEN {"Other"} ELSE {}]'
        cool = '[a \\in {1,2} |-> [k \\in {"Fable","Other"} |-> IF a=1 THEN '+boolean(accounts[0]['cool'])+' ELSE '+boolean(accounts[1]['cool'])+']]'
        records.append('[kind |-> "Other", disabled |-> '+function('disabled', boolean)+', excluded |-> '+excluded+
                       ', cool |-> '+cool+', tried |-> {}, binding |-> [k \\in {"Fable","Other"} |-> 0], ttl |-> [k \\in {"Fable","Other"} |-> 0], priority |-> '+function('priority')+', expected |-> '+str(pick)+']')
corpus = '[\n'+',\n'.join(json.dumps(r, separators=(',', ':')) for r in rows)+'\n]\n'
(out/'samples.json').write_text(corpus)
pin = hashlib.sha256(corpus.encode()).hexdigest()
(out/'ForecastBinding.tla').write_text('---- MODULE ForecastBinding ----\n\\* samples.json SHA256 '+pin+
    '\nEXTENDS Naturals, FiniteSets, Sequences\nVARIABLE s\nH == INSTANCE HubRouting WITH Target <- FALSE, Scenario <- "selection", ReleaseEnabled <- FALSE\nSamples == {\n'+
    ',\n'.join(records)+'\n}\nInit == s \\in Samples\nNext == UNCHANGED s\nBinding == H!Pick=s.expected\n====\n')
(out/'ForecastBinding.cfg').write_text('INIT Init\nNEXT Next\nINVARIANT Binding\nCHECK_DEADLOCK FALSE\n')
