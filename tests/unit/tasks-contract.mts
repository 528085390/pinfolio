import assert from 'node:assert/strict'
import { withAgentSession } from './agent-session.mts'
import { clientRunner } from './inbox-clients.mts'
import { serve } from '@hono/node-server'
import type { Hono } from 'hono'

export async function contract(app: Hono, sql: (query: string) => Promise<readonly Record<string, unknown>[]>, pg = false) {
  let cookie = ''
  function request(path: string, token = '', payload?: unknown, key = '', method = payload ? 'POST' : 'GET') {
    return app.request('/api/' + path, { method, headers: {
      Cookie: cookie, 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token, 'X-Request-Id': token } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
    }, body: payload ? JSON.stringify(payload) : undefined })
  }
  async function send(status: number, ...args: Parameters<typeof request>) {
    const res = await request(...args)
    assert.equal(res.status, status, args[0] + ' ' + await res.clone().text())
    if (!args[0].startsWith('notes/')) assert.equal(res.headers.get('cache-control'), 'no-store')
    const data = await res.json() as any
    if (status >= 400) {
      assert.ok(data.code && data.message && data.error === data.message)
      assert.equal(data.requestId, res.headers.get('x-request-id'))
      assert.notEqual(data.requestId, args[1])
    }
    return data
  }

await send(401, 'tasks')
  const setup = await request('auth/setup', '', { password: 'tasks-test-pass-123' })
  cookie = setup.headers.get('set-cookie')!.split(';')[0]
  const rights = ['tasks:read','tasks:write']
  const grant = (name: string, scopes = rights, extra = {}, status = 201) =>
    send(status, 'auth/agents', '', { name, scopes, expiresAt: new Date(Date.now()+600000).toISOString(), ...extra })
  const legacy = await grant('old',['inbox:read'])
  await send(403,'agent/tasks',legacy.token)
  await grant('bad',['tasks:write'],{},400)
  const a = await grant('Worker')
  const key = 'private-task-key'
  const captured = await send(201,'agent/tasks',a.token,{ title:'self' },key)
  const operation = (token: string, k: string, status = 200) => send(status,'agent/operation',token,undefined,k)
  assert.deepEqual(await operation(a.token,key), { state: 'committed', action: 'task_create', ...captured })
  await send(409,'agent/tasks',a.token,{title:'changed'},key)
  const create = (title: string, opts = {}) => send(201,'tasks','',{title,...opts})
  const path = (id: number) => 'tasks/' + id
  const post = (id: number, action: string, version: number, payload = {}, status = 200, key = '') =>
    send(status,path(id)+'/'+action,'',{ version,...payload },key)
  const get = (id: number) => send(200,path(id))
  const direct = await create('direct',{assigneeKind:'agent',assigneeId:a.id})
  const submitted = await send(200,'agent/'+path(direct.id)+'/submit',a.token,{version:1,summary:'ready'},'direct')
  assert.equal(submitted.status,'in_review')
  await post(direct.id,'reject',2,{reason:'revision'})
  await send(200,path(direct.id),'',{version:3,assigneeKind:'owner'},'','PATCH')
  const task = await create('assigned',{assigneeKind:'agent',assigneeId:a.id})
  const endpoint = 'agent/' + path(task.id)
  const read = await grant('explicit',['tasks:read'],{ taskIds:[task.id] })
  const all = await grant('all',['tasks:read'],{ taskIds:'*' })
  await send(200,endpoint,read.token)
  await send(403,endpoint,read.token,{version:1,status:'doing'},'read','PATCH')
  const [left,right] = await Promise.all([get(task.id),get(task.id)])
  const writes = await Promise.all([left,right].map((row,i) => request(path(row.id),'',{version:row.version,title:'edit'+i},'','PATCH')))
  assert.deepEqual(writes.map(r => r.status).sort(),[200,409])
  const update = (version: number, status: string, expected = 403) =>
    send(expected,endpoint,a.token,{ version,status },'update-'+status,'PATCH')
  await update(2,'doing',200)
  await update(3,'done')
  await update(3,'cancelled')
  for (const action of ['approve','reject','cancel','reopen']) await send(403,endpoint+'/'+action,a.token,{version:3},action)
  await send(403,'tasks',a.token)
  await send(403,'agent/notes/1',a.token)
  const submit = (version: number, payload: object, status = 200, token = a.token, k = 'submit-'+version) =>
    send(status,endpoint+'/submit',token,{version,...payload},k)
  const writer = await grant('files',[...rights,'notes:read','notes:write'],{ taskIds:[task.id] })
  const staged = await app.request('/api/agent/attachments?name=hidden-file.txt',{method:'POST',body:'fixture',
    headers:{authorization:'Bearer '+writer.token,'x-pinfolio-upload':'1','idempotency-key':'file'}})
  assert.equal(staged.status,201)
  const file = await staged.json() as any
  await submit(3,{summary:' '},400)
  await submit(3,{resultNoteId:file.id},404,writer.token)
  const saved = await send(201,'agent/notes',writer.token,{content:'sensitive-note [hidden-file.txt]('+file.url+')'},'save')
  await submit(3,{resultNoteId:saved.id},404)
  const receipt = await submit(3,{resultNoteId:saved.id},200,writer.token)
  assert.equal(receipt.status,'in_review')
  assert.equal(receipt.resultNoteId,saved.id)
  const relation = async (kind: string, id: number, type: string) =>
    (await send(200,'relations?kind=' + kind + '&id=' + id)).items
      .filter((item: { relationship: string }) => item.relationship === type)
      .map((item: { stableRef: unknown }) => item.stableRef)
  assert.deepEqual(await relation('task',task.id,'result'),[{ kind: 'note',id: saved.id }])
  assert.deepEqual(await relation('note',saved.id,'result'),[{ kind: 'task',id: task.id }])
  assert.equal((await get(task.id)).resultNote.status,'available')
  const hidden = await send(200,endpoint,a.token)
  assert.deepEqual(hidden.resultNote,{status:'unavailable'})
  assert.ok(!('resultNoteId' in hidden))
  assert.doesNotMatch(JSON.stringify(hidden),/hidden-file|sensitive-note/)
  await post(task.id,'reject',4,{},400)
  assert.equal((await post(task.id,'reject',4,{reason:'clarify'})).status,'doing')
  await submit(5,{resultNoteId:saved.id,summary:'private-summary'},200,writer.token)
  // 待验收成果便签归档需显式确认；未确认返回 409，确认后保留关联并标记 archived
  const blockedArchive = await request('notes/'+saved.id,'',{ archived:true },'','PATCH')
  assert.equal(blockedArchive.status,409)
  assert.equal((await blockedArchive.json() as any).code,'result_note_in_review')
  assert.equal((await request('notes/'+saved.id,'',{ archived:true, archiveConfirmed:true },'','PATCH')).status,200)
  assert.deepEqual((await get(task.id)).resultNote,{status:'archived',id:saved.id,archived:true})
  assert.equal((await get(task.id)).resultNoteId,saved.id)
  // 受限 Agent 不因归档扩大可见范围：归档成果仍按不可用处理且不返回 resultNoteId
  assert.deepEqual((await send(200,endpoint,a.token)).resultNote,{status:'unavailable'})
  assert.ok(!('resultNoteId' in (await send(200,endpoint,a.token))))
  assert.equal((await send(200,'tasks/candidates?kind=note&q=sensitive-note')).items.length,0)
  await send(403,'tasks/candidates?kind=note',writer.token)
  await sql('DELETE FROM notes WHERE id='+saved.id)
  assert.doesNotMatch(JSON.stringify(await get(task.id)),/hidden-file|sensitive-note/)
  assert.ok(!('resultNoteId' in await operation(writer.token,'submit-5')))
  const approve = () => post(task.id,'approve',6,{},200,'approve')
  const done = await approve()
  assert.equal(done.status,'done')
  assert.deepEqual(await approve(),done)
  await post(task.id,'approve',7,{},409)
  assert.equal((await get(task.id)).activities.filter((r:any)=>r.action==='approve').length,1)
  await post(task.id,'reopen',7,{},400)
  await post(task.id,'reopen',7,{reason:'again'})
  await send(200,path(task.id),'',{version:8,assigneeKind:'owner'},'','PATCH')
  await send(404,endpoint,a.token)
  await operation(a.token,'update-doing',404)
  await send(200,endpoint,read.token)
  assert.deepEqual((await send(200,'agent/tasks',a.token)).items.map((r:any)=>r.id),[captured.id])
  const [x,y,z,m,n] = await Promise.all(['x','y','z','m','n'].map(title=>create(title)))
  await send(200,'agent/'+path(x.id),all.token)
  await send(404,'agent/'+path(x.id),read.token)
  const edge = (from: number,to: number) => request(path(from)+'/dependencies','',{dependsOnTaskId:to})
  assert.equal((await edge(x.id,x.id)).status,409)
  assert.equal((await edge(x.id,99999)).status,404)
  assert.equal((await edge(x.id,y.id)).status,200)
  assert.equal((await edge(y.id,z.id)).status,200)
  assert.equal((await edge(z.id,x.id)).status,409)
  assert.deepEqual((await Promise.all([edge(m.id,n.id),edge(n.id,m.id)])).map(r=>r.status).sort(),[200,409])
  await post(y.id,'cancel',2)
  assert.equal((await get(x.id)).blocked,true)
  assert.equal((await get(y.id)).dependents[0].id,x.id)
  await send(409,path(x.id),'',{version:2,status:'doing'},'','PATCH')
  await post(x.id,'submit',2,{summary:'ready'},409)
  await post(x.id,'approve',2,{},409)
  await send(200,path(x.id)+'/dependencies/'+y.id,'',{version:2},'','DELETE')
  await send(200,path(x.id),'',{version:3,status:'doing'},'','PATCH')
  await post(x.id,'submit',4,{summary:'ready'})
  await post(z.id,'approve',1)
  for (const payload of [{dueDate:'2026-02-30'},{dueAt:'2026-07-01T10:00'},{dueAt:'2026-07-01T10:00Z',dueDate:'2026-07-01'}]) {
    await send(400,'tasks','',{title:'invalid',...payload})
  }
  const date = await create('date',{dueAt:'2020-05-02T00:01:00+08:00'})
  assert.equal((await get(date.id)).dueAt,'2020-05-01T16:01:00.000Z')
  assert.equal((await send(200,'tasks?view=overdue')).items[0].id,date.id)
  await post(date.id,'cancel',1)
  assert.equal((await send(200,'tasks?view=overdue')).items.length,0)
  const today = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date())
  const dated = await create('today',{dueDate:today})
  assert.equal((await send(200,'tasks?view=today')).items[0].id,dated.id)
  await post(dated.id,'approve',1)
  assert.equal((await send(200,'tasks?view=today')).items.length,0)
  // 以独立授权集合验证两库的同一分页契约，已取消和已完成的任务不计入逾期。
  const high = await create('older high',{priority:'high',dueDate:'2021-01-01'})
  const first = await create('first',{dueAt:'2020-05-02T23:59:59.998+08:00'})
  const day = await create('day',{dueDate:'2020-05-02'})
  const same = await create('same',{dueAt:'2020-05-02T15:59:59.999Z'})
  const later = await create('later',{dueAt:'2020-05-03T00:00:00+08:00'})
  const low = await create('low',{priority:'low',dueDate:'2019-01-01'})
  const last = await create('last',{priority:'low',dueDate:'2019-01-02'})
  const undated = await create('no deadline')
  const ordered = [high,first,same,day,later,low,last]
  const reader = await grant('queue',['tasks:read'],{taskIds:[...ordered,undated].map(r=>r.id)})
  const pages = async (path: string, expected: typeof ordered, token = '') => {
    const ids: number[] = []
    let cursor = ''
    do {
      const page = await send(200,path+'&limit=2'+(cursor ? '&cursor='+cursor : ''),token)
      assert.equal(page.total,expected.length)
      assert.equal(page.items.length,Math.min(2,expected.length-ids.length))
      ids.push(...page.items.map((r:any)=>r.id))
      cursor = page.nextCursor
      assert.equal(!!cursor, ids.length < expected.length)
    } while (cursor)
    assert.deepEqual(ids,expected.map(r=>r.id))
  }
  await pages('tasks?view=overdue',ordered)
  await pages('agent/tasks?status=todo',[high,first,same,day,later,undated,low,last],reader.token)
  await pages('agent/tasks?view=overdue',[],a.token)
  await send(400,'tasks?view=overdue&cursor=invalid')
  const head = await send(200,'tasks?view=overdue&limit=1')
  await post(high.id,'approve',1)
  const tail = await send(200,'tasks?view=overdue&cursor='+head.nextCursor)
  assert.equal(tail.total,6)
  assert.deepEqual(tail.items.map((r:any)=>r.id),ordered.slice(1).map(r=>r.id))
  const early = await create('early',{dueAt:today+'T01:00:00+08:00'})
  const late = await create('late',{dueDate:today})
  const urgent = await create('urgent',{priority:'high',dueDate:today})
  await pages('tasks?view=today',[urgent,early,late])
  const history = []
  for (let i=0;i<65;i++) history.push(await create('history '+(i || 'Earliest %_!'), {
    priority: i%2 ? 'low' : 'high', description: i===0 ? 'special phrase' : 'ordinary',
  }))
  const filtered = history.filter((_,i)=>i%2===0).reverse()
  await pages('tasks?q=history&assignee=owner&priority=high',filtered)
  await pages('tasks?q=history&assignee=owner&priority=high&status=todo',filtered)
  for (const term of ['earliest','special phrase','%','_','!','%_!']) {
    await pages('tasks?q='+encodeURIComponent(term),[history[0]])
  }
  await send(400,'tasks?priority=urgent')
  await send(400,'tasks?q='+'x'.repeat(201))
  await pages('tasks?q=history&cursor='+history[0].id+'&status=doing',[])
  const subset = await grant('subset',['tasks:read'],{ taskIds: [history[1].id, history[3].id, history[5].id] })
  await pages('agent/tasks?q=history&priority=low',[history[5],history[3],history[1]],subset.token)
  await pages('agent/tasks?q=history&priority=low&status=todo',[history[5],history[3],history[1]],subset.token)
  assert.deepEqual(await send(200,'agent/tasks?q=earliest',subset.token),{items:[],total:0,nextCursor:null})
  await send(403,'agent/tasks?q=history',legacy.token)
  await send(400,'agent/tasks',a.token,{title:'no grant',dependsOnTaskId:history[0].id},'bad-edge')
  assert.equal((await request('search/query',a.token,{q:'history'})).status,403)
  const candidate = await send(200,'tasks/candidates?kind=task&q=Earliest&status=todo')
  assert.deepEqual(candidate.items,[{id:history[0].id,title:'history Earliest %_!',status:'todo'}])
  const chain = await create('linked',{dependsOnTaskId:history[0].id})
  assert.equal((await get(chain.id)).blocked,true)
  assert.deepEqual(await relation('task',chain.id,'dependency'),[{ kind: 'task', id: history[0].id }])
  await post(history[0].id,'dependencies',1,{dependsOnTaskId:chain.id},409)
  await send(404,'tasks','',{title:'atomic rollback',dependsOnTaskId:999999})
  await pages('tasks?q=atomic',[])
  const item = await send(201,'inbox','',{content:'task-convert'})
  const convert = 'inbox/'+item.id+'/convert'
  const race = await Promise.all(['task','note'].map(targetKind=>request(convert,'',{version:1,targetKind},targetKind)))
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409])
  const second = await send(201,'inbox','',{content:'another'})
  const convertTask = () => send(200,'inbox/'+second.id+'/convert','',{version:1,targetKind:'task'},'convert-task')
  const linked = await convertTask()
  assert.deepEqual(await convertTask(),linked)
  assert.equal((await get(linked.taskId)).sourceId,second.id)
  assert.deepEqual(await relation('task',linked.taskId,'source'),[{ kind: 'inbox',id: second.id }])
  assert.deepEqual(await relation('inbox',second.id,'source'),[{ kind: 'task',id: linked.taskId }])
  assert.equal((await get(linked.taskId)).activities.length,1)
  assert.doesNotMatch(JSON.stringify(await sql('SELECT * FROM agent_audit')),/private-|pfa_|hidden-file|sensitive-note/)
  assert.doesNotMatch(JSON.stringify(await sql('SELECT * FROM task_activities')),/private-|pfa_|hidden-file|sensitive-note/)
  await sql(pg ? "ALTER TABLE agent_audit ADD CONSTRAINT fail_task CHECK(action <> 'inbox_convert') NOT VALID" :
    "CREATE TRIGGER fail_task BEFORE INSERT ON agent_audit WHEN NEW.action='inbox_convert' BEGIN SELECT RAISE(ABORT,'fixture'); END")
  const fail = await send(201,'inbox','',{content:'rollback'})
  await send(500,'inbox/'+fail.id+'/convert','',{version:1,targetKind:'task'},'rollback')
  assert.equal((await send(200,'inbox/'+fail.id)).status,'pending')
  assert.equal((await sql("SELECT id FROM tasks WHERE source_kind='inbox' AND source_id="+fail.id)).length,0)
  await sql(pg ? 'ALTER TABLE agent_audit DROP CONSTRAINT fail_task' : 'DROP TRIGGER fail_task')
  // 100 条可见匹配分布在标题与说明中，穿插无权读取、优先级或关键词不匹配的记录。
  const q = 'provider benchmarks'
  const matches: number[] = []
  for (let i = 0; i < 100; i++) {
    const row = await create(i % 2 ? q : 'report', { description: i % 2 ? '' : q, priority: 'high' })
    matches.unshift(row.id)
    if (i % 5 === 0) await create(q, { priority: 'high' })
  }
  const other = await create(q, { priority: 'low' })
  const unrelated = await create('unrelated', { priority: 'high' })
  const searcher = await grant('search', ['tasks:read'], { taskIds: [...matches, other.id, unrelated.id] })
  await withAgentSession(app, searcher.token, async ({ cli, rpc, call }) => {
    const tool = (await rpc('tools/list')).result.tools.find((t: any) => t.name === 'task_list')
    assert.equal(tool.inputSchema.properties.q.maxLength, 200)
    assert.deepEqual(tool.inputSchema.properties.priority.enum, ['low','normal','high'])
    for (const bad of [{ q: 'x'.repeat(201) }, { priority: 'urgent' }, { limit: 51 }, { q: 1 }, { q: '\0' }, { assignee: 'user' }]) {
      assert.equal((await rpc('tools/call', { name: 'task_list', arguments: bad })).error.code, -32602)
    }
    assert.equal((await cli('tasks','list','--priority','urgent')).code, 2)
    for (const status of ['', 'todo']) {
      let cursor = ''
      const found: number[] = []
      for (let i = 0; i < 3; i++) {
        const args = { q, priority: 'high', assignee: 'owner', limit: 40, ...(status && { status }), ...(cursor && { cursor }) }
        const page = await call('task_list', args)
        const result = await cli('tasks', 'list', ...Object.entries(args).flatMap(([k,v]) => ['--' + k, String(v)]))
        assert.equal(result.code, 0)
        assert.deepEqual(JSON.parse(result.out), page)
        assert.equal(page.total, 100)
        assert.equal(page.items.length, i < 2 ? 40 : 20)
        found.push(...page.items.map((item: { id: number }) => item.id))
        cursor = page.nextCursor
        assert.equal(cursor === null, i === 2)
      }
      assert.deepEqual(found, matches)
    }
  })
  await clients(app,a.token)
  return { legacy,a,captured,key }
}

async function clients(app: Hono, token: string) {
  const server = serve({port:0,hostname:'127.0.0.1',fetch:app.fetch})
  try {
    await new Promise<void>(resolve=>server.once('listening',resolve))
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const run = clientRunner('http://127.0.0.1:'+addr.port,undefined,process.env.TEST_BUNDLED_CLIENTS === '1')
    async function cli(...args:string[]) {
      const r = await run(['tasks',...args,'--json'],token)
      assert.equal(r.code,0,r.err)
      return JSON.parse(r.out)
    }
    const create = () => cli('create','client','--key','cli')
    const task = await create()
    assert.deepEqual(await create(),task)
    const id = String(task.id)
    assert.equal((await cli('list')).items[0].id,task.id)
    assert.equal((await cli('get',id)).status,'todo')
    assert.equal((await cli('update',id,'--version','1','--status','doing','--key','cli2')).status,'doing')
    assert.equal((await cli('submit',id,'--version','2','--summary','ok','--key','cli3')).status,'in_review')
    assert.equal((await run(['tasks','submit',id,'--version','2','--summary','ok','--key','again'],token)).code,4)
    const rpc = (method:string,id?:number,params?:unknown) => JSON.stringify({jsonrpc:'2.0',method,id,params})
    async function session(calls: unknown[][]) {
      const input = [rpc('initialize',1,{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{}}),
        rpc('notifications/initialized'),rpc('tools/list',2),
        ...calls.map(([name,args],i)=>rpc('tools/call',3+i,{name,arguments:args}))].join('\n')+'\n'
      const r = await run([],token,input,true)
      assert.equal(r.code,0,r.err)
      const replies = r.out.trim().split('\n').map(l=>JSON.parse(l).result)
      assert.deepEqual(replies[1].tools.map((t:any)=>t.name),['task_list','task_get','task_create','task_update','task_submit','operation_status'])
      return replies.slice(2).map(r=>JSON.parse(r.content[0].text))
    }
    const [{id:mid}] = await session([['task_create',{title:'mcp',key:'mcp'}]])
    const [list,get,start,submit,op] = await session([['task_list',{}],['task_get',{id:mid}],
      ['task_update',{id:mid,version:1,status:'doing',key:'mcp2'}],
      ['task_submit',{id:mid,version:2,summary:'ok',key:'mcp3'}],['operation_status',{key:'mcp3'}]])
    assert.equal(list.items[0].id,mid)
    assert.equal(get.id,mid)
    assert.equal(start.status,'doing')
    assert.equal(submit.status,'in_review')
    assert.equal(op.state,'committed')
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve())) }
}
