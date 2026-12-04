'use strict';
const crypto=require('node:crypto'),zlib=require('node:zlib');
const R=require('./rules.cjs'),S=require('./store.cjs');
const FIELDS=['id','tg_report_id','work_date','master','category','object','operation','business_unit','day_fraction','confidence','clarify','clarify_question','raw_text','digest_date','socrates_minutes','socrates_source_ids','socrates_contributions'];
const JSON_FIELDS=new Set(['socrates_source_ids','socrates_contributions']);
const WRITABLE=new Set(FIELDS.filter(f=>f!=='id'));
const TABLES=['work_log','tg_reports','socrates_sources','socrates_days','socrates_review','socrates_jobs','socrates_outbox','socrates_revisions','socrates_rates','socrates_correction_batches'];
const hash=s=>crypto.createHash('sha256').update(typeof s==='string'||Buffer.isBuffer(s)?s:JSON.stringify(s)).digest('hex');
const stable=x=>Array.isArray(x)?x.map(stable):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,stable(x[k])])):x;
const canonicalRow=r=>Object.fromEntries(FIELDS.map(k=>[k,k==='id'||k==='tg_report_id'?r[k]==null?null:String(r[k]):k.endsWith('date')?r[k]==null?null:S.iso(r[k]):k==='day_fraction'?r[k]==null?null:Math.fround(Number(r[k])):k==='socrates_minutes'?r[k]==null?null:Number(r[k]):JSON_FIELDS.has(k)?stable(r[k]??null):r[k]??null]));
const canonicalRows=rows=>rows.map(canonicalRow).sort((a,b)=>Number(a.id)-Number(b.id));
function encrypt(data,key){if(!Buffer.isBuffer(key)||key.length!==32)throw Error('RELEASE_KEY_REQUIRED');const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv),plaintext=Buffer.from(JSON.stringify(data));const encrypted=Buffer.concat([cipher.update(zlib.gzipSync(plaintext)),cipher.final()]);return {algorithm:'aes-256-gcm+gzip',iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:encrypted.toString('base64'),plaintextSha256:hash(plaintext)};}
function decrypt(box,key){const c=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(box.iv,'base64'));c.setAuthTag(Buffer.from(box.tag,'base64'));const raw=zlib.gunzipSync(Buffer.concat([c.update(Buffer.from(box.ciphertext,'base64')),c.final()]));if(hash(raw)!==box.plaintextSha256)throw Error('BACKUP_HASH_MISMATCH');return JSON.parse(raw);}
function planHash(plan){const {batchHash,...body}=plan;return hash(body);}
async function applyRelease(pool,{plan,backupKey,emit=()=>{},mode='owner-approved-production',injectFailure}={}){
 if(!['local-test','owner-approved-production'].includes(mode)||!plan||plan.month!=='2026-11'||planHash(plan)!==plan.batchHash||!/^\d+[.]\d{2}$/.test(plan.approvedTotal)||Number(plan.approvedTotal)<=0)throw Error('RELEASE_MANIFEST_INVALID');
 return S.tx(pool,async c=>{
  await S.requireSchema(c);
  await c.query("CREATE TABLE IF NOT EXISTS socrates_release_backups(batch_hash TEXT PRIMARY KEY,envelope JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  await c.query("CREATE TABLE IF NOT EXISTS socrates_month_closures(month TEXT PRIMARY KEY,batch_hash TEXT NOT NULL,receipt JSONB NOT NULL,completed_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  await c.query("SET LOCAL lock_timeout='15s'");
  for(const t of TABLES)await c.query('LOCK TABLE '+t+' IN SHARE ROW EXCLUSIVE MODE');
  const prior=(await c.query('SELECT batch_hash,receipt FROM socrates_month_closures WHERE month=$1 FOR UPDATE',[plan.month])).rows[0];
  if(prior){if(prior.batch_hash!==plan.batchHash)throw Error('MONTH_ALREADY_CLOSED_REVIEW_REQUIRED');return {...prior.receipt,alreadyApplied:true};}
  if((await c.query('SELECT 1 FROM socrates_jobs WHERE lease_until>now() LIMIT 1')).rows.length)throw Error('ACTIVE_PARSE_RETRY_LATER');
  const before=(await c.query("SELECT w.*,work_date::text,digest_date::text FROM work_log w WHERE work_date>='2026-11-01' AND work_date<='2026-11-30' ORDER BY id FOR UPDATE")).rows;
  if(JSON.stringify(canonicalRows(before))!==JSON.stringify(plan.beforeRows))throw Error('NOVEMBER_BASELINE_DRIFT');
  const allReports=(await c.query('SELECT * FROM tg_reports ORDER BY id')).rows;
  if(Math.max(0,...allReports.map(r=>Number(r.id)))!==plan.maxSourceId)throw Error('NEW_SOURCE_REVIEW_REQUIRED');
  const sourceMap=new Map(allReports.map(r=>[String(r.id),r]));
  for(const proof of plan.sourceProof){const s=sourceMap.get(proof.id);if(!s||hash(s.text||'')!==proof.sha256)throw Error('SOURCE_HASH_DRIFT');}
  const outside=(await c.query("SELECT w.*,work_date::text,digest_date::text FROM work_log w WHERE work_date<'2026-11-01' OR work_date>'2026-11-30' ORDER BY id")).rows;
  const outsideHash=hash(outside),rateBook=await S.rates(c);
  for(const [master,rate] of Object.entries(plan.baseRates)){const actual=R.rateAt(rateBook,master,master==='Константин Пинчук'?'2026-11-10':'2026-11-01');if(!actual||Number(actual.base)!==rate[0]||Number(actual.bonus)!==rate[1])throw Error('SALARY_RATE_DRIFT');}
  const backup={preparedAt:new Date().toISOString(),month:plan.month,batchHash:plan.batchHash,tables:{},columns:(await c.query("SELECT table_name,column_name,data_type,udt_name,column_default,is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name=ANY($1::text[]) ORDER BY table_name,ordinal_position",[TABLES])).rows,sequences:(await c.query("SELECT schemaname,sequencename,last_value FROM pg_sequences WHERE schemaname='public'")).rows};
  for(const table of TABLES){const order=table==='socrates_sources'?'chat_id,message_id':table==='socrates_days'?'master,work_date':table==='socrates_jobs'?'master':table==='socrates_rates'?'master,effective_from':table==='socrates_correction_batches'?'batch_hash':'id';backup.tables[table]=(await c.query('SELECT * FROM '+table+' ORDER BY '+order)).rows;}
  const envelope=encrypt(backup,backupKey);if(hash(decrypt(envelope,backupKey))!==hash(backup))throw Error('BACKUP_SELF_CHECK_FAILED');
  await c.query('INSERT INTO socrates_release_backups(batch_hash,envelope) VALUES($1,$2)',[plan.batchHash,JSON.stringify(envelope)]);
  emit({stage:'encrypted_backup_ready',batchHash:plan.batchHash,plaintextSha256:envelope.plaintextSha256});
  const touched=new Set(),insertedIds={};let inserted=0,updated=0,deleted=0;
  const find=id=>before.find(r=>String(r.id)===String(id));
  for(const op of plan.operations){
   if(op.type==='project_rate_rule')continue;
   if(op.type==='delete'){const old=find(op.rowId);if(!old)throw Error('DELETE_BEFORE_IMAGE_MISSING');touched.add(old.master+'|'+S.iso(old.work_date));const q=await c.query('DELETE FROM work_log WHERE id=$1 RETURNING id',[op.rowId]);if(q.rows.length!==1)throw Error('DELETE_COUNT_MISMATCH');deleted++;}
   else if(op.type==='update'){const old=find(op.rowId);if(!old)throw Error('UPDATE_BEFORE_IMAGE_MISSING');touched.add(old.master+'|'+S.iso(old.work_date));const keys=Object.keys(op.fields);if(keys.some(k=>!WRITABLE.has(k)||k==='work_date'||k==='master'))throw Error('UPDATE_FIELD_NOT_ALLOWED');const vals=keys.map(k=>JSON_FIELDS.has(k)?JSON.stringify(op.fields[k]):op.fields[k]);const q=await c.query('UPDATE work_log SET '+keys.map((k,i)=>k+'=$'+(i+1)+(JSON_FIELDS.has(k)?'::jsonb':'')).join(',')+' WHERE id=$'+(keys.length+1)+' RETURNING id',[...vals,op.rowId]);if(q.rows.length!==1)throw Error('UPDATE_COUNT_MISMATCH');updated++;}
   else if(op.type==='insert'){const row=op.row;if(row.work_date.slice(0,7)!==plan.month||!R.ROSTER[row.master]||!R.cats.has(row.category))throw Error('INSERT_SCOPE_INVALID');touched.add(row.master+'|'+row.work_date);const keys=Object.keys(row).filter(k=>k!=='id');if(keys.some(k=>!WRITABLE.has(k)))throw Error('INSERT_FIELD_NOT_ALLOWED');keys.push('created_at');const vals=keys.map(k=>k==='created_at'?Date.now():JSON_FIELDS.has(k)?JSON.stringify(row[k]):row[k]);const r=await c.query('INSERT INTO work_log('+keys.join(',')+') VALUES('+keys.map((k,i)=>'$'+(i+1)+(JSON_FIELDS.has(k)?'::jsonb':'')).join(',')+') RETURNING id',vals);insertedIds[op.draftRowId]=String(r.rows[0].id);inserted++;}
   else throw Error('UNKNOWN_OPERATION');
  }
  if(injectFailure)throw Error('INJECTED_ROLLBACK_TEST');
  const after=(await c.query("SELECT w.*,work_date::text,digest_date::text FROM work_log w WHERE work_date>='2026-11-01' AND work_date<='2026-11-30' ORDER BY id")).rows;
  const expected=plan.afterRows.map(r=>({...r,id:insertedIds[r.id]||r.id}));
  if(JSON.stringify(canonicalRows(after))!==JSON.stringify(canonicalRows(expected))){const error=Error('AFTER_IMAGE_MISMATCH');const a=canonicalRows(after),b=canonicalRows(expected);error.fields=a.flatMap((r,i)=>FIELDS.filter(k=>JSON.stringify(r[k])!==JSON.stringify(b[i]?.[k])).map(k=>({row:r.id,field:k})));throw error;}
  const otherAfter=(await c.query("SELECT w.*,work_date::text,digest_date::text FROM work_log w WHERE work_date<'2026-11-01' OR work_date>'2026-11-30' ORDER BY id")).rows;
  if(hash(otherAfter)!==outsideHash)throw Error('OTHER_MONTHS_CHANGED');
  const pay=R.payroll(after,rateBook,plan.month),total=Math.round(Object.values(pay).reduce((s,r)=>s+r.amount,0)*100)/100;
  for(const expected of plan.expectedPayroll){const row=pay[expected.master];if(!row||row.minutes!==expected.hours*60||row.amount!==Number(expected.amount)||Math.round((row.ordinaryAmount+row.teachingAmount+row.bonus)*100)!==Math.round(row.amount*100))throw Error('PAYROLL_CHECK_FAILED');}
  if(after.length!==plan.afterRows.length||total!==Number(plan.approvedTotal))throw Error('TOTAL_CHECK_FAILED');
  // Freeze the closed month against later blind append/reparse, including days
  // with no report; metadata is not an absence or a paid work record.
  for(const master of Object.keys(R.ROSTER))for(let day=1;day<=30;day++)await c.query('INSERT INTO socrates_days(master,work_date,protected) VALUES($1,$2,true) ON CONFLICT(master,work_date) DO UPDATE SET protected=true',[master,'2026-11-'+String(day).padStart(2,'0')]);
  for(const key of touched){const [master,day]=key.split('|'),state=(await c.query('SELECT revision FROM socrates_days WHERE master=$1 AND work_date=$2 FOR UPDATE',[master,day])).rows[0],revision=Number(state.revision)+1;const a=after.filter(r=>r.master===master&&S.iso(r.work_date)===day),b=before.filter(r=>r.master===master&&S.iso(r.work_date)===day);await c.query('INSERT INTO socrates_revisions(master,work_date,revision,before_rows,after_rows,source_ids,basis) VALUES($1,$2,$3,$4,$5,$6,$7)',[master,day,revision,JSON.stringify(b),JSON.stringify(a),JSON.stringify([...new Set(a.flatMap(r=>r.socrates_source_ids||[]))]),'owner-approved-november:'+plan.batchHash]);await c.query('UPDATE socrates_days SET revision=$1,last_hash=$2 WHERE master=$3 AND work_date=$4',[revision,hash(a),master,day]);}
  const consumed=new Set(plan.consumeSourceIds.map(Number));await c.query('UPDATE socrates_sources SET processed=true,review=false WHERE report_id=ANY($1::bigint[])',[[...consumed].map(String)]);
  const open=(await c.query('SELECT * FROM socrates_review WHERE NOT resolved ORDER BY id FOR UPDATE')).rows;
  for(const review of open){const ids=review.source_ids||[],remaining=ids.filter(id=>!consumed.has(Number(id)));let dates=review.work_dates||[];
   if(ids.some(id=>consumed.has(Number(id)))){dates=dates.filter(d=>!d.startsWith('2026-11'));if(!remaining.length){await c.query('UPDATE socrates_review SET resolved=true WHERE id=$1',[review.id]);continue;}await c.query('UPDATE socrates_review SET source_ids=$1,work_dates=$2 WHERE id=$3',[JSON.stringify(remaining),JSON.stringify(dates),review.id]);}
   if(remaining.some(id=>Number(id)===707))await c.query('UPDATE socrates_review SET work_dates=$1 WHERE id=$2',[JSON.stringify(['2026-12-01']),review.id]);
   if(remaining.some(id=>Number(id)===732))await c.query('UPDATE socrates_review SET work_dates=$1 WHERE id=$2',[JSON.stringify(['2026-12-03']),review.id]);
  }
  const cancel=[...consumed,707,732].map(String);await c.query("UPDATE socrates_outbox SET status='cancelled' WHERE status='pending' AND (EXISTS(SELECT 1 FROM jsonb_array_elements_text(source_ids) id WHERE id.value=ANY($1::text[])) OR kind='reminder' AND event_key LIKE '%:2026-11-%')",[cancel]);
  await c.query('DELETE FROM socrates_jobs j WHERE NOT EXISTS(SELECT 1 FROM socrates_sources s WHERE s.master=j.master AND NOT s.processed)');
  const receipt={month:plan.month,batchHash:plan.batchHash,total,rows:after.length,inserted,updated,deleted,touchedDays:touched.size,otherMonthsUnchanged:true,encryptedBackupSha256:envelope.plaintextSha256,completedAt:new Date().toISOString()};
  await c.query('INSERT INTO socrates_month_closures(month,batch_hash,receipt) VALUES($1,$2,$3)',[plan.month,plan.batchHash,JSON.stringify(receipt)]);return receipt;
 });
}
module.exports={applyRelease,canonicalRow,canonicalRows,planHash,encrypt,decrypt,hash};
