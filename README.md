# icost-cli

**在命令行里查账、记账、改账：直接读写 Mac 版 iCost 记账 App 的本地数据库，改动由 iCost 自动同步到 iPhone。**

> Unofficial command-line tool for the iCost budgeting app on macOS. Query, add, edit and delete records, adjust balances, and reconcile credit-card statements from your terminal — changes sync back to your iPhone through iCost itself.

⚠️ 非官方项目，与 iCost 开发者无关。它直接修改 App 的数据库，使用前请读完下面的「原理与风险」。

网站：<https://anc95.github.io/icost-cli/>

## 能做什么

- 查询：账户余额、流水（按账户 / 时间 / 分类 / 类型 / 备注关键字 / 金额筛选）、分类、账本，支持 `--json` 输出
- 新增：支出、收入、转账/还款，多币种自动按 iCost 汇率表换算
- 修改：金额、分类、备注、时间、账户、币种、账本
- 删除：按记录 ID 删除（走 iCost 的删除墓碑，手机端同步删除）
- 余额调整：等同 App 里的「金额调整」，常用于信用卡对账后抹平汇率差
- 适合交给 AI 助手（Claude Code 等）批量对账：读银行账单 PDF → `icost list` 比对 → `icost add/edit/delete` 修正

## 安装

需要 macOS + Mac 版 iCost（App Store 同一个 App 的 Mac 版）+ Node.js 18+。

```sh
git clone https://github.com/anc95/icost-cli.git
cd icost-cli && npm install && npm link
icost accounts
```

给 Claude Code 或 Codex 用时，再把 skill 链接过去（统计收支要用到 `jq`）：

```sh
mkdir -p ~/.claude/skills && ln -s "$PWD/skills/icost" ~/.claude/skills/    # Claude Code
mkdir -p ~/.agents/skills && ln -s "$PWD/skills/icost" ~/.agents/skills/    # Codex
```

## 用法

```sh
icost accounts                                     # 账户和余额
icost list --account 招商 --from 2026-11-01         # 某账户某段时间的流水
icost list --q 星巴克 --type exp --limit all        # 按备注搜索
icost show A1B2C3D4                                # 一条记录的全部字段（ID 取 list 第一列）
icost cats --type exp                              # 支出分类

# 写入命令默认只预览，确认无误后加 --yes 执行
icost add expense 35 --cat 三餐 --account 招商信用卡 --remark 午饭 --yes
icost add expense 87.30 --cur USD --account "Visa 1234" --cat 机票 --time "2026-11-03 21:00" --yes
icost add income 20000 --cat 工资 --account 储蓄卡 --yes
icost add transfer 1500 --from 储蓄卡 --to 招商信用卡 --remark 还款 --yes
icost adjust "Visa 1234" --debt 1234.56 --yes       # 信用卡欠款调整为 1234.56
icost edit A1B2C3D4 --cat 零食 --amount 12.5 --yes
icost delete A1B2C3D4 --yes
```

通用参数：`--yes` 执行写入 · `--no-wait` 不等同步确认 · `--force` 允许修改分期/退款/组合账单等关联记录 · `--json` 机器可读输出

环境变量：`ICOST_DEFAULT_ACCOUNT` 默认记账账户 · `ICOST_DB` 指定数据库路径（指定后不会自动打开 iCost）

## 原理与风险

iCost 的数据存在 `~/Library/Containers/com.gostraight.smallAccountBook/Data/Library/Application Support/default.realm`（Realm 数据库）。

- **版本锁定**：iCost 内置 realm-core 13.x（文件格式 v23），本项目锁定同代的 `realm@12.5.1`。**不要升级 realm 依赖**——realm-js ≥ 12.6 使用 core 14，会把文件升级到 v24，iCost 将无法打开。工具每次写入前校验文件格式，不是 v23 就拒绝。
- **同步**：每条记录有 `syncStatus`（0 待上传 / 1 已同步）、`status`（0 新建 / 1 修改 / 2 删除墓碑）、`modifyTp`（毫秒时间戳，冲突时大者胜）。工具写入时按这套规则打标，运行中的 iCost 几秒内会发现改动并上传，手机端随后同步。iCost 没开时，查账和写入前都会先在后台打开它，等约 20 秒拉完 iCloud 上的改动；开着时它靠推送保持最新。
- **余额**：账户余额是 iCost 本地计算的缓存，工具不碰，由 App 自己重算。
- **备份**：每次写入前把整库备份到 `backups/`（保留 30 份）。恢复：退出 iCost，把备份拷回原路径（已上传到服务器的改动不会因此撤销）。
- **并发**：与 iCost 同时访问时 realm-core 偶发报 `Primary key ... must be named '_id'`；工具在确认尚未写入时自动重试（最多 3 次），写入后出错绝不重试，避免重复记账。

如果 iCost 升级了数据库格式或同步协议，本工具可能失效——它会拒绝写入，而不是冒险写坏。**数据无价，后果自负。**

## License

MIT
