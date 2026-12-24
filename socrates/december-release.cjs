'use strict';

const R = require('./rules.cjs');
const S = require('./store.cjs');
const C = require('./november-release.cjs');
const {canonicalRows, hash, encrypt, decrypt, planHash} = C;
const FROM = '2026-12-01', TO = '2026-12-31';
const JSON_FIELDS = new Set(['socrates_source_ids', 'socrates_contributions']);
const WRITABLE = new Set(['tg_report_id','work_date','master','category','object','operation','business_unit','day_fraction','confidence','clarify','clarify_question','raw_text','digest_date','socrates_minutes','socrates_source_ids','socrates_contributions']);
const inScope = d => typeof d === 'string' && d >= FROM && d <= TO;
const idsOf = xs => xs.map(x => String(x));

function validatePlan(plan) {
  if (!plan || plan.month !== '2026-12' || planHash(plan) !== plan.batchHash ||
      !/^\d+[.]\d{2}$/.test(plan.approvedTotal || '') || Number(plan.approvedTotal) <= 0 ||
      !Array.isArray(plan.beforeRows) || !Array.isArray(plan.afterRows) ||
      !Array.isArray(plan.operations) || !Array.isArray(plan.sourceProof) ||
      !Array.isArray(plan.consumeSourceIds) || !Array.isArray(plan.identitySourceIds) ||
      !plan.identitySourceIds.length || !R.ROSTER[plan.identityMaster] ||
      !inScope(plan.cutoffDate) || !Number.isSafeInteger(plan.maxSourceId)) {
    throw Error('RELEASE_MANIFEST_INVALID');
  }
  const proofs = new Set(plan.sourceProof.map(x => String(x.id)));
  const consumed = new Set(idsOf(plan.consumeSourceIds));
  if (consumed.size !== plan.consumeSourceIds.length ||
      [...consumed].some(id => !proofs.has(id)) ||
      idsOf(plan.identitySourceIds).some(id => !proofs.has(id)) ||
      [...plan.beforeRows, ...plan.afterRows].some(r => !inScope(S.iso(r.work_date)))) {
    throw Error('RELEASE_SCOPE_INVALID');
  }
  for (const [id, dates] of Object.entries(plan.deferredSourceDates || {})) {
    if (!proofs.has(id) || consumed.has(id) || !Array.isArray(dates) || !dates.length ||
        dates.some(d => { try { R.date(d); return inScope(d); } catch { return true; } })) {
      throw Error('DEFERRED_SOURCE_SCOPE_INVALID');
    }
  }
}

async function applyRelease(pool, {plan, backupKey, emit = () => {}, mode = 'owner-approved-production',
                                  adminAuthorId = Number(process.env.SOC_ADMIN_TG || 639698476), injectFailure} = {}) {
  if (!['local-test', 'owner-approved-production'].includes(mode)) throw Error('RELEASE_MODE_INVALID');
  if (!Number.isSafeInteger(Number(adminAuthorId)) || Number(adminAuthorId) <= 0) throw Error('ADMIN_AUTHOR_ID_INVALID');
  validatePlan(plan);
  return S.tx(pool, async c => {
    await S.requireSchema(c);
    await c.query("SET LOCAL lock_timeout='15s'");
    await c.query('CREATE TABLE IF NOT EXISTS socrates_release_backups(batch_hash TEXT PRIMARY KEY,envelope JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    await c.query('CREATE TABLE IF NOT EXISTS socrates_release_receipts(batch_hash TEXT PRIMARY KEY,month TEXT NOT NULL,receipt JSONB NOT NULL,applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const tables = (await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND (table_name LIKE 'socrates\\_%' ESCAPE '\\' OR table_name IN ('work_log','tg_reports')) ORDER BY table_name")).rows.map(r => r.table_name);
    if (tables.some(t => !/^(?:socrates_[a-z0-9_]+|work_log|tg_reports)$/.test(t))) throw Error('BACKUP_TABLE_NAME_INVALID');
    for (const table of tables) await c.query('LOCK TABLE ' + table + ' IN SHARE ROW EXCLUSIVE MODE');
    const prior = (await c.query('SELECT receipt FROM socrates_release_receipts WHERE batch_hash=$1 FOR UPDATE', [plan.batchHash])).rows[0];
    if (prior) return {...prior.receipt, alreadyApplied: true};
    if ((await c.query('SELECT 1 FROM socrates_jobs WHERE lease_until>now() LIMIT 1')).rows.length) throw Error('ACTIVE_PARSE_RETRY_LATER');

    const selectMonth = "SELECT w.*,work_date::text,digest_date::text FROM work_log w WHERE work_date>='2026-12-01' AND work_date<='2026-12-31' ORDER BY id";
    const selectOutside = "SELECT w.*,work_date::text,digest_date::text FROM work_log w WHERE work_date<'2026-12-01' OR work_date>'2026-12-31' ORDER BY id";
    const before = (await c.query(selectMonth + ' FOR UPDATE')).rows;
    if (JSON.stringify(canonicalRows(before)) !== JSON.stringify(canonicalRows(plan.beforeRows))) throw Error('DECEMBER_BASELINE_DRIFT');
    const allReports = (await c.query('SELECT * FROM tg_reports ORDER BY id')).rows;
    if (Math.max(0, ...allReports.map(r => Number(r.id))) !== plan.maxSourceId) throw Error('NEW_SOURCE_REVIEW_REQUIRED');
    const sourceMap = new Map(allReports.map(r => [String(r.id), r]));
    for (const proof of plan.sourceProof) {
      const source = sourceMap.get(String(proof.id));
      if (!source || hash(source.text || '') !== proof.sha256) throw Error('SOURCE_HASH_DRIFT');
    }
    const outsideHash = hash((await c.query(selectOutside)).rows);
    const rateBook = await S.rates(c);
    for (const [master, expected] of Object.entries(plan.baseRates)) {
      for (const day of [FROM, plan.cutoffDate]) {
        const actual = R.rateAt(rateBook, master, day);
        if (!actual || Number(actual.base) !== expected[0] || Number(actual.bonus) !== expected[1]) throw Error('SALARY_RATE_DRIFT');
      }
    }

    const identitySources = plan.identitySourceIds.map(id => sourceMap.get(String(id)));
    if (identitySources.some(r => !r || !Number.isSafeInteger(Number(r.author_id)) || Number(r.author_id) <= 0)) throw Error('IDENTITY_SOURCE_INVALID');
    const authorIds = [...new Set(identitySources.map(r => String(r.author_id)))];
    if (authorIds.length !== 1 || Number(authorIds[0]) === Number(adminAuthorId)) throw Error('IDENTITY_AUTHOR_CONFLICT');
    const authorId = authorIds[0];
    const identity = (await c.query('SELECT master FROM socrates_identity WHERE author_id=$1 FOR UPDATE', [authorId])).rows[0];
    if (identity && identity.master !== plan.identityMaster) throw Error('IDENTITY_MAPPING_CONFLICT');
    const identitySourceRows = (await c.query('SELECT report_id,master FROM socrates_sources WHERE report_id=ANY($1::bigint[]) FOR UPDATE', [idsOf(plan.identitySourceIds)])).rows;
    if (identitySourceRows.length !== new Set(idsOf(plan.identitySourceIds)).size) throw Error('IDENTITY_SOURCE_STATE_MISSING');
    if (identitySourceRows.some(r => r.master && r.master !== plan.identityMaster)) throw Error('IDENTITY_SOURCE_MASTER_CONFLICT');

    const backup = {
      preparedAt: new Date().toISOString(), month: plan.month, batchHash: plan.batchHash, tables: {},
      columns: (await c.query("SELECT table_name,column_name,data_type,udt_name,column_default,is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name=ANY($1::text[]) ORDER BY table_name,ordinal_position", [tables])).rows,
      sequences: (await c.query("SELECT schemaname,sequencename,last_value FROM pg_sequences WHERE schemaname='public'")).rows
    };
    for (const table of tables) backup.tables[table] = (await c.query('SELECT * FROM ' + table)).rows;
    const envelope = encrypt(backup, backupKey);
    if (hash(decrypt(envelope, backupKey)) !== hash(backup)) throw Error('BACKUP_SELF_CHECK_FAILED');
    await c.query('INSERT INTO socrates_release_backups(batch_hash,envelope) VALUES($1,$2)', [plan.batchHash, JSON.stringify(envelope)]);
    emit({stage: 'encrypted_backup_ready', batchHash: plan.batchHash, plaintextSha256: envelope.plaintextSha256});

    await c.query('INSERT INTO socrates_identity(author_id,master,confirmed_by) VALUES($1,$2,$3) ON CONFLICT(author_id) DO NOTHING', [authorId, plan.identityMaster, 'owner-approved-december:' + plan.batchHash]);
    await c.query('UPDATE socrates_sources SET master=$1 WHERE report_id=ANY($2::bigint[])', [plan.identityMaster, idsOf(plan.identitySourceIds)]);
    const touched = new Set(), insertedIds = {};
    let inserted = 0, updated = 0, deleted = 0;
    const find = id => before.find(r => String(r.id) === String(id));
    const touch = row => touched.add(row.master + '|' + S.iso(row.work_date));
    for (const op of plan.operations) {
      if (op.type === 'project_rate_rule') continue;
      if (op.type === 'delete') {
        const old = find(op.rowId); if (!old) throw Error('DELETE_BEFORE_IMAGE_MISSING');
        touch(old);
        const result = await c.query('DELETE FROM work_log WHERE id=$1 RETURNING id', [op.rowId]);
        if (result.rows.length !== 1) throw Error('DELETE_COUNT_MISMATCH');
        deleted++;
      } else if (op.type === 'update') {
        const old = find(op.rowId); if (!old) throw Error('UPDATE_BEFORE_IMAGE_MISSING');
        const keys = Object.keys(op.fields);
        if (!keys.length || keys.some(k => !WRITABLE.has(k) || k === 'master') ||
            (op.fields.work_date && (!inScope(op.fields.work_date) || op.fields.work_date > plan.cutoffDate))) throw Error('UPDATE_FIELD_NOT_ALLOWED');
        touch(old); touch({...old, ...op.fields});
        const values = keys.map(k => JSON_FIELDS.has(k) ? JSON.stringify(op.fields[k]) : op.fields[k]);
        const result = await c.query('UPDATE work_log SET ' + keys.map((k, i) => k + '=$' + (i + 1) + (JSON_FIELDS.has(k) ? '::jsonb' : '')).join(',') + ' WHERE id=$' + (keys.length + 1) + ' RETURNING id', [...values, op.rowId]);
        if (result.rows.length !== 1) throw Error('UPDATE_COUNT_MISMATCH');
        updated++;
      } else if (op.type === 'insert') {
        const row = op.row;
        if (!inScope(row.work_date) || row.work_date > plan.cutoffDate || !R.ROSTER[row.master] || !R.cats.has(row.category)) throw Error('INSERT_SCOPE_INVALID');
        touch(row);
        const keys = Object.keys(row).filter(k => k !== 'id');
        if (keys.some(k => !WRITABLE.has(k))) throw Error('INSERT_FIELD_NOT_ALLOWED');
        keys.push('created_at');
        const values = keys.map(k => k === 'created_at' ? Date.now() : JSON_FIELDS.has(k) ? JSON.stringify(row[k]) : row[k]);
        const result = await c.query('INSERT INTO work_log(' + keys.join(',') + ') VALUES(' + keys.map((k, i) => '$' + (i + 1) + (JSON_FIELDS.has(k) ? '::jsonb' : '')).join(',') + ') RETURNING id', values);
        insertedIds[op.draftRowId] = String(result.rows[0].id); inserted++;
      } else throw Error('UNKNOWN_OPERATION');
    }
    if (injectFailure) throw Error('INJECTED_ROLLBACK_TEST');
    const after = (await c.query(selectMonth)).rows;
    const expected = plan.afterRows.map(r => ({...r, id: insertedIds[r.id] || r.id}));
    if (JSON.stringify(canonicalRows(after)) !== JSON.stringify(canonicalRows(expected))) throw Error('AFTER_IMAGE_MISMATCH');
    if (hash((await c.query(selectOutside)).rows) !== outsideHash) throw Error('OTHER_MONTHS_CHANGED');
    const pay = R.payroll(after, rateBook, plan.month);
    const total = Math.round(Object.values(pay).reduce((sum, r) => sum + r.amount, 0) * 100) / 100;
    for (const expectedPay of plan.expectedPayroll) {
      const actual = pay[expectedPay.master];
      if (!actual || actual.minutes !== Number(expectedPay.hours) * 60 || actual.amount !== Number(expectedPay.amount) ||
          Math.round((actual.ordinaryAmount + actual.teachingAmount + actual.bonus) * 100) !== Math.round(actual.amount * 100)) throw Error('PAYROLL_CHECK_FAILED');
    }
    if (after.length !== plan.afterRows.length || total !== Number(plan.approvedTotal)) throw Error('TOTAL_CHECK_FAILED');

    // Protect only actual reviewed dates. This is a partial-month release: no
    // metadata is invented for empty dates or future days of the same month.
    const protectedDates = new Set(after.filter(r => S.iso(r.work_date) <= plan.cutoffDate).map(r => r.master + '|' + S.iso(r.work_date)));
    for (const key of protectedDates) {
      const [master, day] = key.split('|');
      await c.query('INSERT INTO socrates_days(master,work_date,protected) VALUES($1,$2,true) ON CONFLICT(master,work_date) DO UPDATE SET protected=true', [master, day]);
    }
    for (const key of touched) {
      const [master, day] = key.split('|');
      await c.query('INSERT INTO socrates_days(master,work_date,protected) VALUES($1,$2,true) ON CONFLICT(master,work_date) DO NOTHING', [master, day]);
      const state = (await c.query('SELECT revision FROM socrates_days WHERE master=$1 AND work_date=$2 FOR UPDATE', [master, day])).rows[0];
      const revision = Number(state.revision) + 1;
      const a = after.filter(r => r.master === master && S.iso(r.work_date) === day), b = before.filter(r => r.master === master && S.iso(r.work_date) === day);
      await c.query('UPDATE work_log SET socrates_revision=$1 WHERE master=$2 AND work_date=$3', [revision, master, day]);
      for (const row of a) row.socrates_revision = revision;
      await c.query('INSERT INTO socrates_revisions(master,work_date,revision,before_rows,after_rows,source_ids,basis) VALUES($1,$2,$3,$4,$5,$6,$7)', [master, day, revision, JSON.stringify(b), JSON.stringify(a), JSON.stringify([...new Set(a.flatMap(r => r.socrates_source_ids || []))]), 'owner-approved-december:' + plan.batchHash]);
      await c.query('UPDATE socrates_days SET revision=$1,last_hash=$2 WHERE master=$3 AND work_date=$4', [revision, hash(a), master, day]);
    }

    if ((await c.query("SELECT 1 FROM work_log WHERE work_date>='2026-12-01' AND work_date<='2026-12-31' AND socrates_revision IS NULL LIMIT 1")).rows.length) throw Error('DECEMBER_REVISION_MISSING');

    const consumed = new Set(plan.consumeSourceIds.map(Number));
    await c.query('UPDATE socrates_sources SET processed=true,review=false WHERE report_id=ANY($1::bigint[])', [idsOf(plan.consumeSourceIds)]);
    const open = (await c.query('SELECT * FROM socrates_review WHERE NOT resolved ORDER BY id FOR UPDATE')).rows;
    for (const review of open) {
      const ids = review.source_ids || [], remaining = ids.filter(id => !consumed.has(Number(id)));
      if (!remaining.length && ids.some(id => consumed.has(Number(id)))) {
        await c.query('UPDATE socrates_review SET resolved=true WHERE id=$1', [review.id]);
      } else if (ids.some(id => consumed.has(Number(id)))) {
        // Keep dates of unreviewed sources: do not infer their scope from the
        // consumed part of a mixed review record.
        await c.query('UPDATE socrates_review SET source_ids=$1 WHERE id=$2', [JSON.stringify(remaining), review.id]);
      }
      if (remaining.length && remaining.every(id => (plan.deferredSourceDates || {})[String(id)])) {
        const dates = [...new Set(remaining.flatMap(id => plan.deferredSourceDates[String(id)]))];
        await c.query('UPDATE socrates_review SET work_dates=$1 WHERE id=$2', [JSON.stringify(dates), review.id]);
      }
    }
    for (const [id, dates] of Object.entries(plan.deferredSourceDates || {})) {
      await c.query('UPDATE socrates_sources SET review=true WHERE report_id=$1 AND NOT processed', [id]);
      const pending = (await c.query('SELECT master FROM socrates_sources WHERE report_id=$1 AND NOT processed', [id])).rows[0];
      const reviewed = (await c.query('SELECT 1 FROM socrates_review WHERE NOT resolved AND source_ids @> $1::jsonb LIMIT 1', [JSON.stringify([Number(id)])])).rows.length;
      if (pending && !reviewed) await c.query('INSERT INTO socrates_review(master,source_ids,reason,work_dates) VALUES($1,$2,$3,$4)', [pending.master, JSON.stringify([Number(id)]), 'OWNER_DEFERRED_HISTORICAL_SOURCE', JSON.stringify(dates)]);
    }
    await c.query("UPDATE socrates_outbox SET status='cancelled' WHERE status='pending' AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(source_ids) id WHERE id.value=ANY($1::text[]))", [idsOf(plan.consumeSourceIds)]);
    await c.query('DELETE FROM socrates_jobs j WHERE NOT EXISTS(SELECT 1 FROM socrates_sources s WHERE s.master=j.master AND NOT s.processed)');
    const receipt = {month: plan.month, batchHash: plan.batchHash, total, rows: after.length, inserted, updated, deleted,
      touchedDays: touched.size, protectedDays: protectedDates.size, identityBound: true, identitySources: identitySources.length,
      closedMonth: false, otherMonthsUnchanged: true, encryptedBackupSha256: envelope.plaintextSha256, completedAt: new Date().toISOString()};
    await c.query('INSERT INTO socrates_release_receipts(batch_hash,month,receipt) VALUES($1,$2,$3)', [plan.batchHash, plan.month, JSON.stringify(receipt)]);
    return receipt;
  });
}

module.exports = {applyRelease, canonicalRow: C.canonicalRow, canonicalRows, planHash, encrypt, decrypt, hash};
