#!/usr/bin/env -S node --no-deprecation
// icost — 直接读写 Mac 版 iCost 的 Realm 数据库。
//
// 关键约束（2026-12-07 实测）：
//  - iCost 内置 realm-core 13.22（文件格式 v23）。本工具锁定 realm@12.5.1（core 13.25，格式 v23）。
//    更新的 realm-js（core 14+）会把文件升级到 v24，iCost 会打不开 —— 不要升级依赖。
//  - 同步：syncStatus 0=待上传 1=已同步；status 2=删除墓碑（上传后 App 自己硬删）；
//    冲突按 modifyTp 大者胜。外部写入后 iCost 会在几秒内发现并上传。
//  - 账户余额 ICAssetModel.price 是本地缓存，iCost 会自己重算，本工具不碰。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Realm = require('realm');

const LIVE = process.env.ICOST_DB || path.join(os.homedir(), 'Library/Containers/com.gostraight.smallAccountBook/Data/Library/Application Support/default.realm');
const BACKUP_DIR = path.join(__dirname, '..', 'backups');
const KEEP_BACKUPS = 30;
const FILE_FORMAT = 0x17; // v23

const TYPE = { 0: '支出', 1: '收入', 2: '调整', 3: '转账', 4: '报销', 5: '退款' };
const TYPE_ARG = { exp: 0, expense: 0, inc: 1, income: 1, adj: 2, adjust: 2, xfer: 3, transfer: 3, refund: 5 };

// ───────── args ─────────
function parseArgs(argv) {
  const pos = []; const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const n = argv[i + 1];
      if (n === undefined || n.startsWith('--')) opt[k] = true; else { opt[k] = n; i++; }
    } else pos.push(a);
  }
  return { pos, opt };
}
const die = (m) => { console.error('✗ ' + m); process.exit(1); };

// ───────── db ─────────
function checkFormat() {
  if (!fs.existsSync(LIVE)) die('找不到 iCost 数据库：' + LIVE);
  const fd = fs.openSync(LIVE, 'r'); const b = Buffer.alloc(24); fs.readSync(fd, b, 0, 24, 0); fs.closeSync(fd);
  if (b.toString('latin1', 16, 20) !== 'T-DB') die('数据库文件头不对，放弃');
  const v = b[20];
  if (v !== FILE_FORMAT || b[21] !== FILE_FORMAT) die(`数据库格式是 v${v}，本工具只支持 v23（iCost 可能升级了 Realm），放弃写入`);
}
function open() { checkFormat(); return new Realm({ path: LIVE }); }

function backup(r) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const p = path.join(BACKUP_DIR, `default-${ts}-${process.pid}.realm`);
  r.writeCopyTo({ path: p });
  const all = fs.readdirSync(BACKUP_DIR).filter(f => f.endsWith('.realm')).sort();
  for (const f of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
  return p;
}

// ───────── lookups ─────────
const alive = (r, cls) => r.objects(cls).filtered('status != 2');
function accounts(r) { return [...alive(r, 'ICAssetModel')]; }
function accountById(r) { const m = {}; for (const a of r.objects('ICAssetModel')) m[a.pKey] = a; return m; }
function findAccount(r, q) {
  if (!q) return null;
  const all = accounts(r);
  const norm = s => String(s || '').replace(/\s+/g, '').toLowerCase();
  let hit = all.filter(a => norm(a.accountName) === norm(q));
  if (!hit.length) hit = all.filter(a => norm(a.accountName).includes(norm(q)) || a.pKey.startsWith(String(q).toUpperCase()));
  if (hit.length !== 1) die(`账户「${q}」匹配到 ${hit.length} 个：${hit.map(a => a.accountName).join(', ') || '无'}。现有：${all.map(a => a.accountName).join(', ')}`);
  return hit[0];
}
function books(r) { return [{ pKey: null, title: 'Default' }, ...[...alive(r, 'ICMutipleBookModel')].map(b => ({ pKey: b.pKey, title: b.title }))]; }
function findBook(r, q) {
  if (!q) return undefined;
  const hit = books(r).filter(b => b.title === q || (b.pKey && b.pKey.startsWith(String(q).toUpperCase())));
  if (hit.length !== 1) die(`账本「${q}」不存在。现有：${books(r).map(b => b.title).join(', ')}`);
  return hit[0];
}
const bookName = (r, key) => !key ? 'Default' : (books(r).find(b => b.pKey === key) || { title: key.slice(0, 8) }).title;

function categories(r, type) {
  return [...r.objects('ICRecordTypeModelV2').filtered('isDeleted == false AND status != 2' + (type !== undefined ? ` AND type == ${type}` : ''))];
}
function findCategory(r, q, type, bookKey) {
  let cs = categories(r, type).filter(c => c.title === q);
  if (cs.length > 1 && bookKey !== undefined) {
    const inBook = cs.filter(c => (c.bookId || null) === (bookKey || null));
    if (inBook.length) cs = inBook;
  }
  if (cs.length > 1) { const act = cs.filter(c => !c.isArchived); if (act.length) cs = act; }
  if (cs.length !== 1) die(`${type === 1 ? '收入' : '支出'}分类「${q}」匹配到 ${cs.length} 个。可用：${[...new Set(categories(r, type).filter(c => !c.isArchived).map(c => c.title))].join(' ')}`);
  return cs[0];
}
function findRecord(r, id) {
  const q = String(id).toUpperCase();
  if (q.length < 6) die('记录 ID 至少给 6 位');
  const hit = [...r.objects('ICRecordModel').filtered('pKey BEGINSWITH $0', q)];
  if (hit.length !== 1) die(`记录 ${id} 匹配到 ${hit.length} 条`);
  return hit[0];
}

// ───────── money ─────────
function rateTable(r) {
  const cs = [...r.objects('ICCurrencyModel')].filter(c => c.identifier === 'CNY' && c.defaultRates).sort((a, b) => b.modifyTp - a.modifyTp);
  if (!cs.length) die('找不到汇率表');
  const t = JSON.parse(cs[0].defaultRates); const out = {};
  for (const [k, v] of Object.entries(t)) out[k.toUpperCase()] = Number(v);
  out.CNY = 1;
  if (cs[0].customRates) { try { for (const [k, v] of Object.entries(JSON.parse(cs[0].customRates))) out[k.toUpperCase()] = Number(v); } catch { } }
  return out; // 1 CNY = out[X] X
}
function buildRates(r, cur, accCurs) {
  const t = rateTable(r);
  const need = c => { if (!t[c]) die(`汇率表里没有 ${c}`); return t[c]; };
  const rates = { CNY: { [cur]: String(need(cur)) } };
  for (const ac of new Set(accCurs.filter(Boolean))) if (ac !== 'CNY') rates[ac] = { [cur]: String(need(cur) / need(ac)) };
  return JSON.stringify(rates);
}
function inAccountCur(rec, accCur) {
  const p = Number(rec.price);
  if (!accCur || rec.currency === accCur) return p;
  try { const v = JSON.parse(rec.rates)[accCur][rec.currency]; return v ? p / Number(v) : NaN; } catch { return NaN; }
}
function fmtAmount(n, cur) { return (Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '?') + (cur ? ' ' + cur : ''); }
function amountStr(v) {
  const n = v === true ? NaN : Number(v); // --amount 漏写值时 v 是 true，Number(true) 会变成 1
  if (!Number.isFinite(n) || n <= 0) die(`金额不对：${v}`);
  return String(Math.round(n * 100) / 100);
}

// ───────── time ─────────
function parseTime(s) {
  if (!s) return Date.now();
  const m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?$/);
  if (!m) die(`时间格式要 YYYY-MM-DD 或 "YYYY-MM-DD HH:mm"：${s}`);
  return new Date(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 12, m[5] ? +m[5] : 0).getTime();
}
const fmtTime = t => { const d = new Date(t); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };

// ───────── display ─────────
function describe(r, x, accs) {
  accs = accs || accountById(r);
  const an = id => id ? (accs[id] ? accs[id].accountName : id.slice(0, 8)) : '';
  let where = x.type === 3 ? `${an(x.fromAccountID)} → ${an(x.toAccountID)}` : an(x.accountID);
  return `${x.pKey.slice(0, 8)}  ${fmtTime(x.timestamp)}  ${String(TYPE[x.type] || x.type).padEnd(2, '　')}  ${String(x.typeIconTitle || '').padEnd(6, '　')}  ${fmtAmount(Number(x.price), x.currency).padStart(16)}  ${where}${x.mutipleBookPkey ? '  [' + bookName(r, x.mutipleBookPkey) + ']' : ''}  ${(x.remark || '').replace(/\s+/g, ' ').slice(0, 50)}`;
}
function plain(o, props) { const d = {}; for (const k of props) d[k] = o[k]; return d; }

// ───────── iCost App / sync wait ─────────
const { spawnSync } = require('child_process');
const output = (cmd, ...args) => (spawnSync(cmd, args, { encoding: 'utf8' }).stdout || '').trim();
const appPid = () => output('pgrep', '-x', 'iCost').split('\n')[0];
const READY = 20; // 秒。固定等待：实测 4 次启动后 4~17 秒拉完 iCloud；不够用再改成轮询
// 先确保 iCost 开着：没开时，手机上的新账拉不下来，写入的改动也传不上去。刚打开时等它拉完 iCloud，之后它靠推送保持最新。
// 要在本进程打开数据库之前调用：万一它启动时升级了文件格式，checkFormat 才拦得住。
async function ensureApp() {
  if (process.env.ICOST_DB) return;
  const pid = appPid(); let up = 0;
  if (pid) {
    const m = output('ps', '-o', 'etime=', '-p', pid).match(/^00:(\d\d)$/); // 不满一分钟才是 00:秒
    if (!m || +m[1] >= READY) return;
    up = +m[1];
  // open 会把环境变量传给 App，所以只给 PATH，不把 agent 的密钥带过去
  } else if (spawnSync('open', ['-g', '-b', 'com.gostraight.smallAccountBook'], { env: { PATH: process.env.PATH } }).status !== 0) {
    console.error('⚠ 打不开 iCost，账本可能不是最新的'); return;
  }
  console.error(`… iCost 刚在后台打开，等它拉取最新数据，约 ${READY - up} 秒`);
  await new Promise(res => setTimeout(res, (READY - up) * 1000));
}
async function waitSync(ids, { deleted = false } = {}) {
  if (!appPid()) { console.log('ℹ iCost 没在运行，打开 iCost 后会自动同步'); return; }
  for (let i = 0; i < 15; i++) {
    await new Promise(res => setTimeout(res, 3000));
    let pend;
    try {
      const r = new Realm({ path: LIVE });
      pend = ids.filter(id => { const o = r.objects('ICRecordModel').filtered('pKey == $0', id)[0]; return o && o.syncStatus === 0; });
      r.close();
    } catch (e) { continue; } // 与 iCost 并发读偶发失败，下一轮再看
    if (!pend.length) { console.log('✓ iCost 已同步'); return; }
  }
  console.log('⚠ 45 秒内 iCost 还没上传，可能离线；下次联网会补传（syncStatus 仍为 0）');
}

// ───────── commands ─────────
const cmds = {};

cmds.accounts = (r, { opt }) => {
  const rows = accounts(r).map(a => ({ id: a.pKey.slice(0, 8), name: a.accountName, bank: a.classifyName, kind: a.accountType === 1 ? "信用" : "资金", balance: Number(a.price), cur: a.currency, billDay: a.billDate, dueDay: a.repaymentDate }));
  if (opt.json) return console.log(JSON.stringify(rows, null, 2));
  for (const a of rows) console.log(`${a.id}  ${a.name.padEnd(14)} ${a.kind}  ${fmtAmount(a.balance, a.cur).padStart(18)}  ${a.bank || ''}${a.billDay ? `  账单日${a.billDay} 还款日${a.dueDay}` : ''}`);
};

cmds.books = (r) => { for (const b of books(r)) console.log(`${b.pKey ? b.pKey.slice(0, 8) : '(null)  '}  ${b.title}`); };

cmds.cats = (r, { opt }) => {
  const type = opt.type ? TYPE_ARG[opt.type] : undefined;
  const cs = categories(r, type).filter(c => opt.all || !c.isArchived);
  const byId = {}; for (const c of cs) byId[c.pKey] = c;
  for (const c of cs.sort((a, b) => a.type - b.type || a.index - b.index)) {
    const parent = c.releatedTypePkey && byId[c.releatedTypePkey] ? byId[c.releatedTypePkey].title + '/' : '';
    console.log(`${TYPE[c.type]}  ${parent}${c.title}${c.bookId ? '  [' + bookName(r, c.bookId) + ']' : ''}${c.isArchived ? '  (已归档)' : ''}`);
  }
};

cmds.list = (r, { opt }) => {
  let q = 'status != 2'; const args = [];
  const add = (cond, v) => { q += ` AND ${cond.replace('$', '$' + args.length)}`; args.push(v); };
  if (opt.account) { const a = findAccount(r, opt.account); q += ` AND (accountID == $${args.length} OR fromAccountID == $${args.length} OR toAccountID == $${args.length})`; args.push(a.pKey); }
  if (opt.from) add('timestamp >= $', parseTime(opt.from.length <= 10 ? opt.from + ' 00:00' : opt.from));
  if (opt.to) add('timestamp <= $', parseTime(opt.to.length <= 10 ? opt.to + ' 23:59' : opt.to) + 59999);
  if (opt.cat) add('typeIconTitle == $', opt.cat);
  if (opt.type) { if (TYPE_ARG[opt.type] === undefined) die('--type 只能是 exp/inc/xfer/adj/refund'); add('type == $', TYPE_ARG[opt.type]); }
  if (opt.q) add('remark CONTAINS[c] $', opt.q);
  if (opt.amount) add('price == $', String(opt.amount));
  if (opt.book) { const b = findBook(r, opt.book); if (b.pKey) add('mutipleBookPkey == $', b.pKey); else q += ' AND (mutipleBookPkey == nil OR mutipleBookPkey == "")'; }
  const limit = opt.limit === 'all' ? Infinity : Number(opt.limit || 50);
  let rs = [...r.objects('ICRecordModel').filtered(q, ...args).sorted('timestamp', true)];
  const total = rs.length; rs = rs.slice(0, limit);
  if (opt.json) { const props = Object.keys(r.schema.find(s => s.name === 'ICRecordModel').properties).filter(p => !['images', 'imageKeys'].includes(p)); return console.log(JSON.stringify(rs.map(x => plain(x, props)), null, 2)); }
  const accs = accountById(r);
  for (const x of rs.reverse()) console.log(describe(r, x, accs));
  console.log(`— ${rs.length}/${total} 条`);
};

cmds.show = (r, { pos }) => {
  const x = findRecord(r, pos[0]);
  const props = Object.keys(r.schema.find(s => s.name === 'ICRecordModel').properties).filter(p => !['images', 'imageKeys'].includes(p));
  const d = plain(x, props); d._time = fmtTime(x.timestamp); d._book = bookName(r, x.mutipleBookPkey);
  for (const k of Object.keys(d)) if (d[k] === null || d[k] === '' || d[k] === false || d[k] === 0) delete d[k];
  console.log(JSON.stringify(d, null, 2));
};

function guardComplex(x, opt) {
  const flags = [];
  if (x.installmentPKey || x.originalInstallmentPKey || x.totalInstallmentCount) flags.push('分期');
  if (x.combinationFlag || x.combinationRelatedPkey) flags.push('组合账单');
  if (x.refundRelatedPkey || x.feeRelatedPkey || x.discountRelatedPkey) flags.push('关联退款/手续费/优惠');
  if (x.claimId) flags.push('报销');
  if (flags.length && !opt.force) die(`记录 ${x.pKey.slice(0, 8)} 带有${flags.join('、')}关联，直接改可能破坏关联；确认要改加 --force`);
}
function touch(o) { o.syncStatus = 0; o.modifyTp = Date.now(); }
async function commit(r, opt, preview, fn, ids, waitOpts) {
  console.log(preview);
  if (!opt.yes) { console.log('（预览，未写入；加 --yes 执行）'); r.close(); return; }
  const bak = backup(r);
  let out; r.write(() => { out = fn(); });
  COMMITTED = true;
  console.log(`✓ 已写入（备份：${path.relative(process.cwd(), bak)}）`);
  const theIds = ids || out;
  r.close();
  if (theIds && theIds.length && !opt['no-wait']) await waitSync(theIds, waitOpts);
}

function recordDefaults(r) {
  const props = r.schema.find(s => s.name === 'ICRecordModel').properties; const d = {};
  for (const [k, p] of Object.entries(props)) {
    if (p.optional) continue;
    d[k] = p.type === 'bool' ? false : p.type === 'string' ? '' : (p.type === 'int' || p.type === 'double' || p.type === 'float') ? 0 : undefined;
    if (d[k] === undefined) delete d[k];
  }
  return d;
}

cmds.add = async (r, { pos, opt }) => {
  const kind = pos[0]; const amt = amountStr(pos[1]);
  if (!['expense', 'exp', 'income', 'inc', 'transfer', 'xfer'].includes(kind)) die('用法：icost add expense|income|transfer <金额> ...');
  const type = TYPE_ARG[kind]; const now = Date.now(); const id = crypto.randomUUID().toUpperCase();
  const ts = parseTime(opt.time);
  const rec = { ...recordDefaults(r), pKey: id, modifyTp: now, syncStatus: 0, status: 0, timestamp: ts, type, price: amt };
  if (opt.remark) rec.remark = opt.remark;
  let preview;
  if (type === 3) {
    const from = findAccount(r, opt.from), to = findAccount(r, opt.to);
    const cur = (opt.cur || to.currency).toUpperCase();
    Object.assign(rec, { typeIconName: '转账', typeIconTitle: '转账', fromAccountID: from.pKey, toAccountID: to.pKey, currency: cur, rates: buildRates(r, cur, [from.currency, to.currency]) });
    const book = findBook(r, opt.book); if (book && book.pKey) rec.mutipleBookPkey = book.pKey;
    preview = `+ 转账 ${fmtAmount(Number(amt), cur)}  ${from.accountName} → ${to.accountName}  ${fmtTime(ts)}  ${opt.remark || ''}`;
  } else {
    if (!opt.cat) die('需要 --cat 分类名（icost cats 查看）');
    const accName = opt.account || process.env.ICOST_DEFAULT_ACCOUNT;
    if (!accName) die('需要 --account 账户名（或设环境变量 ICOST_DEFAULT_ACCOUNT）');
    const acc = findAccount(r, accName);
    const book = findBook(r, opt.book);
    const cat = findCategory(r, opt.cat, type, book ? book.pKey : undefined);
    const cur = (opt.cur || acc.currency).toUpperCase();
    const bookKey = book ? book.pKey : (cat.bookId || null);
    Object.assign(rec, { typePkey: cat.pKey, typeIconName: cat.imageName, typeIconTitle: cat.title, accountID: acc.pKey, currency: cur, rates: buildRates(r, cur, [acc.currency]) });
    if (bookKey) rec.mutipleBookPkey = bookKey;
    if (opt['no-budget']) rec.isNoCountBudget = true;
    if (opt['no-count']) rec.isNotCountOutcome = true;
    preview = `+ ${TYPE[type]} ${cat.title} ${fmtAmount(Number(amt), cur)}  ${acc.accountName}  [${bookName(r, bookKey)}]  ${fmtTime(ts)}  ${opt.remark || ''}`;
  }
  await commit(r, opt, preview, () => { r.create('ICRecordModel', rec); return [id]; });
  if (opt.yes) console.log('id ' + id.slice(0, 8));
};

cmds.adjust = async (r, { pos, opt }) => {
  const acc = findAccount(r, pos[0]);
  if (pos[1] === undefined && opt.debt === undefined) die('用法：icost adjust <账户> <新余额>  （信用卡欠款写负数，或用 --debt 1234.56）');
  let target = opt.debt !== undefined ? -Math.abs(Number(opt.debt)) : Number(pos[1]);
  if (!Number.isFinite(target)) die('余额不对');
  target = Math.round(target * 100) / 100;
  const now = Date.now(); const id = crypto.randomUUID().toUpperCase(); const ts = parseTime(opt.time);
  const label = acc.accountType === 1 ? `欠款调整为 ${fmtAmount(-target, acc.currency)}` : `余额调整为 ${fmtAmount(target, acc.currency)}`;
  const rec = { ...recordDefaults(r), pKey: id, modifyTp: now, syncStatus: 0, status: 0, timestamp: ts, type: 2, typeIconName: '金额调整', typeIconTitle: '金额调整', price: String(target), currency: acc.currency, accountID: acc.pKey, remark: opt.remark || label };
  await commit(r, opt, `± ${acc.accountName}：${fmtAmount(Number(acc.price), acc.currency)} → ${fmtAmount(target, acc.currency)}  （${label}）`, () => { r.create('ICRecordModel', rec); return [id]; });
};

cmds.delete = async (r, { pos, opt }) => {
  if (!pos.length) die('用法：icost delete <id> [<id>...]');
  const xs = pos.map(id => findRecord(r, id));
  for (const x of xs) { if (x.status === 2) die(`${x.pKey.slice(0, 8)} 已是删除状态`); guardComplex(x, opt); }
  const accs = accountById(r);
  await commit(r, opt, xs.map(x => '- ' + describe(r, x, accs)).join('\n'), () => { for (const x of xs) { x.status = 2; touch(x); } return xs.map(x => x.pKey); }, null, { deleted: true });
};

cmds.edit = async (r, { pos, opt }) => {
  const x = findRecord(r, pos[0]); guardComplex(x, opt);
  if (x.status === 2) die('这条已删除');
  const accs = accountById(r); const before = describe(r, x, accs);
  const ch = {};
  if (opt.amount && x.type === 2) { // 余额调整：price 是新余额，只有信用卡欠款记负数
    const n = opt.amount === true ? NaN : Math.round(Number(opt.amount) * 100) / 100;
    if (!Number.isFinite(n)) die(`余额不对：${opt.amount}`);
    ch.price = String(accs[x.accountID]?.accountType === 1 ? -Math.abs(n) : n);
  } else if (opt.amount) ch.price = amountStr(opt.amount);
  if (opt.remark !== undefined) ch.remark = opt.remark === true ? '' : opt.remark;
  if (opt.time) ch.timestamp = parseTime(opt.time);
  let cur = x.currency; let accCurs = null;
  if (opt.cur) { cur = ch.currency = opt.cur.toUpperCase(); }
  if (opt.account) {
    if (x.type === 3) die('转账用 --from / --to 改账户');
    const a = findAccount(r, opt.account); ch.accountID = a.pKey; accCurs = [a.currency];
  }
  if (opt.from || opt.to) {
    if (x.type !== 3) die('--from/--to 只用于转账');
    const f = opt.from ? findAccount(r, opt.from) : accs[x.fromAccountID]; const t = opt.to ? findAccount(r, opt.to) : accs[x.toAccountID];
    ch.fromAccountID = f.pKey; ch.toAccountID = t.pKey; accCurs = [f.currency, t.currency];
  }
  if (opt.cat) {
    if (![0, 1].includes(x.type)) die('只有收支能改分类');
    const c = findCategory(r, opt.cat, x.type, x.mutipleBookPkey || null);
    Object.assign(ch, { typePkey: c.pKey, typeIconName: c.imageName, typeIconTitle: c.title });
  }
  if (opt.book) { const b = findBook(r, opt.book); ch.mutipleBookPkey = b.pKey; }
  if (ch.currency || accCurs) {
    if (!accCurs) accCurs = x.type === 3 ? [accs[x.fromAccountID]?.currency, accs[x.toAccountID]?.currency] : [accs[x.accountID]?.currency];
    ch.rates = buildRates(r, cur, accCurs);
  }
  if (!Object.keys(ch).length) die('没有要改的字段：--amount --cat --remark --time --account --from --to --cur --book');
  const after = describe(r, Object.assign(Object.create(null), plain(x, Object.keys(r.schema.find(s => s.name === 'ICRecordModel').properties)), ch), accs);
  await commit(r, opt, `  ${before}\n→ ${after}`, () => { Object.assign(x, ch); x.status = 1; touch(x); return [x.pKey]; });
};

cmds.help = () => console.log(`icost — 直接读写 Mac 版 iCost 数据库（写入默认只预览，加 --yes 执行）

查询
  icost accounts [--json]                    账户和余额
  icost books | icost cats [--type exp|inc] [--all]
  icost list [--account 名] [--from 2026-10-01] [--to 2026-10-31] [--cat 分类] [--type exp|inc|xfer|adj|refund]
             [--q 备注关键字] [--amount 26.58] [--book 账本] [--limit 50|all] [--json]
  icost show <id>                            记录全部字段（id 取 list 第一列，≥6 位）

写入（先预览，确认后同一命令加 --yes）
  icost add expense <金额> --cat 分类 --account 账户 [--cur USD] [--time "2026-11-03 21:00"] [--remark ..] [--book 账本]
  icost add income  <金额> --cat 分类 ...
  icost add transfer <金额> --from 储蓄卡 --to 信用卡 [--cur HKD] [--time ..] [--remark ..]
  icost adjust <账户> <新余额>               信用卡欠款写负数，或 --debt 1234.56
  icost edit <id> [--amount] [--cat] [--remark] [--time] [--account] [--from] [--to] [--cur] [--book]
  icost delete <id> [<id>...]
  通用：--yes 执行  --no-wait 不等同步  --force 允许改分期/退款/组合等关联记录

环境变量：ICOST_DEFAULT_ACCOUNT 默认记账账户；ICOST_DB 指定数据库路径
每次写入前自动备份到 ${BACKUP_DIR}（保留 ${KEEP_BACKUPS} 份）；iCost 没开时会先在后台打开它；账户余额由 iCost 自己重算。`);

// ───────── main ─────────
// 与 iCost 并发访问时 realm-core 偶发抛 "Primary key ... must be named '_id'"（schema 刷新竞态）。
// 只在确定尚未写入时整条命令重跑一次；写入后再出错绝不重跑（否则 add 会重复）。
let COMMITTED = false;
const TRANSIENT = /must be named '_id'/;
function retryOnce(e) {
  const n = Number(process.env.ICOST_RETRIED || 0);
  if (COMMITTED || !TRANSIENT.test(String(e && e.message)) || n >= 3) return false;
  console.error(`… 与 iCost 并发冲突，${2 + n * 2} 秒后重试（尚未写入任何数据）`);
  require('child_process').execSync(`sleep ${2 + n * 2}`);
  const res = require('child_process').spawnSync(process.execPath, ['--no-deprecation', __filename, ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, ICOST_RETRIED: String(n + 1) } });
  process.exit(res.status ?? 1);
}
(async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  const fn = cmds[cmd || 'help'] || cmds[{ ls: 'list', rm: 'delete', acc: 'accounts' }[cmd]];
  if (!fn) { cmds.help(); process.exit(1); }
  if (fn === cmds.help) { cmds.help(); process.exit(0); }
  await ensureApp();
  const r = open();
  try { await fn(r, parseArgs(rest)); }
  finally { if (!r.isClosed) r.close(); }
  process.stdout.write('', () => process.exit(0)); // 管道是异步写的，直接 exit 会截断大输出
})().catch(e => { retryOnce(e); if (COMMITTED) console.error('⚠ 数据已写入，后续步骤出错：'); console.error('✗ ' +(process.env.ICOST_DEBUG ? e.stack : (e && e.message || e))); process.exit(1); });
