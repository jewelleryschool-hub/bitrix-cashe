'use strict';
const {Pool} = require('pg');
const C = require('./socrates/december-release.cjs');
const APPROVED_BATCH = 'd8af50e981960431f677ab4d12143877b1403f4d4cabf4253cff89541a760183';
const pool = new Pool({connectionString: process.env.DATABASE_URL, ssl: {rejectUnauthorized: false}, connectionTimeoutMillis: 15000});

(async () => {
  const exists = (await pool.query("SELECT to_regclass('public.socrates_release_receipts') present")).rows[0];
  if (exists.present) {
    const prior = (await pool.query('SELECT receipt FROM socrates_release_receipts WHERE batch_hash=$1', [APPROVED_BATCH])).rows[0];
    if (prior) { console.log('SOCRATES_DECEMBER_RELEASE ' + JSON.stringify({...prior.receipt, alreadyApplied: true})); return; }
  }
  let encoded = '';
  for (let part = 1; part <= 16; part++) encoded += process.env['SOCRATES_DECEMBER_PLAN_' + part] || '';
  const box = JSON.parse(encoded || '{}');
  if (box.batchHash !== APPROVED_BATCH) throw Error('APPROVED_MANIFEST_REQUIRED');
  const key = Buffer.from(process.env.SOCRATES_DECEMBER_PLAN_KEY || '', 'base64');
  if (key.length !== 32) throw Error('RELEASE_KEY_REQUIRED');
  const plan = C.decrypt(box.payload, key);
  if (plan.batchHash !== box.batchHash) throw Error('RELEASE_BATCH_MISMATCH');
  const receipt = await C.applyRelease(pool, {plan, backupKey: key,
    adminAuthorId: Number(process.env.SOC_ADMIN_TG || 639698476),
    emit: stage => console.log('SOCRATES_DECEMBER_STAGE ' + JSON.stringify(stage))});
  key.fill(0);
  console.log('SOCRATES_DECEMBER_RELEASE ' + JSON.stringify(receipt));
})().catch(error => {
  const code = /^[A-Z0-9_]+$/.test(error.message || '') ? error.message : /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'RELEASE_FAILED';
  console.error('SOCRATES_DECEMBER_ERROR ' + code); process.exitCode = 1;
}).finally(() => pool.end());
