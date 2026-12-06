import json, sys, time, glob, os, urllib.request
base, arm, out, datadir = sys.argv[1:5]
L, I, E = 'legislacao-laboral-angolana', 'legislacao-do-iva-em-angola', 'codigo-de-estrada-angolano'
Q = [
 ('bench', L, 'Quantas horas por semana se pode trabalhar?'),
 ('bench', L, 'Quantos dias de férias tem um trabalhador por ano?'),
 ('bench', L, 'Qual a duração do período experimental num contrato por tempo indeterminado?'),
 ('bench', I, 'Qual é a taxa geral do IVA em Angola?'),
 ('bench', I, 'Qual o prazo para entregar a declaração periódica do IVA?'),
 ('bench', I, 'Os serviços de saúde estão isentos de IVA?'),
 ('bench', E, 'Qual a taxa de alcoolemia máxima permitida para condutores?'),
 ('bench', E, 'Qual a velocidade máxima permitida dentro das localidades?'),
 ('bench', E, 'É permitido usar o telemóvel enquanto se conduz?'),
 ('refusal', L, 'Qual é a taxa de IVA aplicável à importação de computadores?'),
 ('refusal', E, 'Quantos dias de férias tem um trabalhador por ano?'),
 ('clarify', L, 'Quanto tempo de aviso prévio tenho de dar para me despedir?'),
 ('clarify', L, 'Tenho direito a indemnização quando o contrato acaba?'),
 ('deadlines', I, 'Quais são as obrigações declarativas de um sujeito passivo de IVA e os respectivos prazos?'),
 ('deadlines', L, 'Que prazos tem o empregador para pagar o salário e o subsídio de férias?'),
]
def raw_answer(t0):
  files = [f for f in glob.glob(datadir + '/pi/chat-sessions/**/*.jsonl', recursive=True) if os.path.getmtime(f) >= t0]
  if not files: return None
  f = max(files, key=os.path.getmtime); last = None
  for line in open(f):
    try: e = json.loads(line)
    except Exception: continue
    m = e.get('message') if isinstance(e, dict) else None
    if isinstance(m, dict) and m.get('role') == 'assistant':
      t = ''.join(b.get('text', '') for b in m.get('content', []) if isinstance(b, dict) and b.get('type') == 'text')
      if t.strip() and m.get('stopReason') != 'toolUse': last = t
  return last
with open(out, 'a') as f:
  for kind, spec, q in Q:
    body = json.dumps({'specialistId': spec, 'question': q, 'clientTimezone': 'Africa/Luanda'}).encode()
    req = urllib.request.Request(base + '/api/chat', body, {'content-type': 'application/json'})
    t0 = time.time(); first = None; text = ''; cites = []; done = None; err = None; status = None
    try:
      with urllib.request.urlopen(req, timeout=600) as r:
        status = r.status
        for line in r:
          if not line.strip(): continue
          e = json.loads(line)
          if e['type'] == 'delta':
            first = first or time.time() - t0; text += e['text']
          elif e['type'] == 'citation':
            c = e['citation']; cites.append({k: c.get(k) for k in ('sourceTitle', 'sourceFile', 'articleRefs')})
          elif e['type'] == 'done': done = e
          elif e['type'] == 'error': err = e
    except urllib.error.HTTPError as x: status = x.code; err = x.read().decode()[:300]
    rec = {'arm': arm, 'kind': kind, 'specialist': spec, 'question': q, 'status': status, 'ttft': round(first, 1) if first else None,
           'total': round(time.time() - t0, 1), 'grounded': done and done.get('grounded'), 'tokens': done and done.get('totalTokens'),
           'error': err, 'citations': cites, 'answer': text, 'raw': raw_answer(t0 - 1)}
    f.write(json.dumps(rec, ensure_ascii=False) + '\n'); f.flush()
    print(arm, kind, spec[:12], rec['ttft'], rec['total'], rec['grounded'], len(cites), 'raw' if rec['raw'] else 'noraw', (err or '')[:80] if isinstance(err, str) else err, flush=True)
