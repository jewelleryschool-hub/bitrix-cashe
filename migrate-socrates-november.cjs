'use strict';
const {Pool}=require('pg');
const C=require('./socrates/november-release.cjs');
const APPROVED_BATCH='cbb6b72a8abe3664b9325be26dd84df30c342c50be59d1f7503aeb27c68a1fa3';
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},connectionTimeoutMillis:15000});
(async()=>{
 const exists=(await pool.query("SELECT to_regclass('public.socrates_month_closures') present")).rows[0];
 if(exists.present){const prior=(await pool.query('SELECT batch_hash,receipt FROM socrates_month_closures WHERE month=$1',['2026-11'])).rows[0];if(prior&&prior.batch_hash===APPROVED_BATCH){console.log('SOCRATES_NOVEMBER_RELEASE '+JSON.stringify({...prior.receipt,alreadyApplied:true}));return;}}
 const encoded=(process.env.SOCRATES_NOVEMBER_PLAN_1||'')+(process.env.SOCRATES_NOVEMBER_PLAN_2||'');const box=JSON.parse(encoded||'{}');if(box.batchHash!==APPROVED_BATCH)throw Error('APPROVED_MANIFEST_REQUIRED');
 const key=Buffer.from(process.env.SOCRATES_NOVEMBER_PLAN_KEY||'','base64');if(key.length!==32)throw Error('RELEASE_KEY_REQUIRED');
 const plan=C.decrypt(box.payload,key);if(plan.batchHash!==box.batchHash)throw Error('RELEASE_BATCH_MISMATCH');
 const receipt=await C.applyRelease(pool,{plan,backupKey:key,emit:x=>console.log('SOCRATES_NOVEMBER_STAGE '+JSON.stringify(x))});
 console.log('SOCRATES_NOVEMBER_RELEASE '+JSON.stringify(receipt));
})().catch(e=>{const code=/^[A-Z0-9_]+$/.test(e.message||'')?e.message:/^[A-Z0-9_]+$/.test(e.code||'')?e.code:'RELEASE_FAILED';console.error('SOCRATES_NOVEMBER_ERROR '+code);process.exitCode=1;}).finally(()=>pool.end());
