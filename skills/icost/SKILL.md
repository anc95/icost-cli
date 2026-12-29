---
name: icost
description: 用 icost 命令查询和修改用户在 iCost 里的个人账本：查流水和账户余额、算某段时间的收支、记账、改账、删账、调整余额、核对信用卡账单。Use when the user mentions iCost、记账、记一笔、个人账单或流水、花了多少钱、消费统计、信用卡对账, or asks to add, edit or delete a personal expense, income or transfer record.
---

# iCost 记账

`icost` 直接读写这台 Mac 上 iCost 的真实账本，改动会同步到用户的手机。写入命令默认只预览，加 `--yes` 才真正写入。

iCost 没开时，`icost` 会先在后台打开它，等约 20 秒拉取最新数据再继续；写入后最多再等 45 秒同步。这都正常，命令的超时时间至少留 90 秒。如果提示「打不开 iCost」，查到的可能不是最新的，要告诉用户。

## 写入规则

1. **改账、删账、调余额**：先运行不带 `--yes` 的命令，把预览给用户看；用户同意后，再加 `--yes` 执行同一条命令。
2. **记账**：金额、分类、账户都明确，且预览无误，就直接加 `--yes` 写入，再告诉用户记了什么。缺账户或分类时，参考最近的同类流水给出建议，等用户确认，不要自己猜着写。
3. **不要重复写入**：看到「已写入」就是成功了，即使后面提示没同步、报错或退出码不是 0，也不要重跑。没看到结果时，先用 `icost list` 查有没有写进去。
4. 带分期、报销、退款或组合关联的记录会被拒绝修改。告诉用户到 App 里改，不要自己加 `--force`。
5. 不要绕过 `icost` 直接改数据库文件。

## 查账

```bash
icost accounts                 # 账户和余额
icost cats --type exp          # 支出分类，子分类显示为「餐饮/早餐」；收入用 --type inc
icost books                    # 账本，默认账本叫 Default
icost list --from 2026-11-01 --to 2026-11-30 --limit all
icost show A1B2C3D4            # 一条记录的全部字段，ID 是 list 的第一列
```

`list` 的筛选参数只有这些：`--account` `--from` `--to` `--cat` `--type exp|inc|xfer|adj|refund` `--q 备注关键字` `--amount` `--book` `--limit` `--json`。

- **默认只返回最近 50 条**，JSON 输出也不会提示。统计时必须加 `--limit all`。
- 写错的参数名会被忽略，不会报错。
- `--type exp` 不包含报销。查报销：`icost list --limit all --json | jq 'map(select(.type == 4))'`。
- `--cat` 按流水里存的分类名精确匹配，不包含子分类，要算整个大类得把子分类也查一遍。有些旧流水的分类名已经不在 `icost cats` 里。

## 算收支

```bash
icost list --from 2026-11-01 --to 2026-11-30 --limit all --json | jq '
  def rate: .currency as $c | if $c == "CNY" then 1
    else (.rates // "" | if . == "" then {} else fromjson end | .CNY[$c] // empty | tonumber) end;
  def total(f): map(select(f) | (.price | tonumber) / rate) | add // 0 | . * 100 | round / 100;
  { "支出": total(.type == 0 and (.isNotCountOutcome | not)),
    "收入": total(.type == 1 and (.isNotCountOutcome | not)),
    "报销": total(.type == 4), "退款": total(.type == 5),
    "不计收支": total((.type == 0 or .type == 1) and .isNotCountOutcome),
    "缺汇率未计入": map(select((.type | IN(0, 1, 4, 5)) and ([rate] == [])) | "\(.pKey[:8]) \(.price) \(.currency)") }'
```

- `type`：0 支出，1 收入，2 余额调整，3 转账，4 报销，5 退款。余额调整和转账不算收支。
- 结果已折成人民币。有些外币记录没存汇率，会列在「缺汇率未计入」里：把原币金额单独告诉用户，不要当成人民币加进去。
- 报销、退款、不计收支只要不是 0，就单独列给用户，不要自己加减进支出：App 怎么抵扣没有核实过。和 App 显示的数字不一致时，以 App 为准。

## 记账

```bash
icost add expense 35 --cat 早餐 --account 支付宝 --remark 豆浆油条 --time "2026-12-01 08:30"
icost add income 20000 --cat 工资 --account 招商储蓄卡
icost add transfer 1500 --from 招商储蓄卡 --to 招商信用卡 --remark 还款
```

- 不写 `--time` 就是现在。外币加 `--cur USD`。不计收支加 `--no-count`。
- 提示分类「匹配到 2 个」，是多个账本有同名分类：加 `--book 账本名`，默认账本写 `--book Default`。
- 一次记很多笔时逐条执行，前面的加 `--no-wait`，最后一条不加。

## 改账、删账

```bash
icost edit A1B2C3D4 --amount 36 --cat 交通    # 还能改 --remark --time --account --book --cur，转账用 --from --to
icost delete A1B2C3D4                         # 可以一次给多个 ID
icost adjust 支付宝 888.88                     # 把余额调整为 888.88；信用卡欠款用 --debt 1234.56
```

先用 `icost list` 找到记录。有几条相似的，就列出来让用户选。

## 备份

每次写入前会把整个账本备份到 icost-cli 目录的 `backups/` 里（路径显示在「已写入」后面），只保留最近 30 份。一次要写 20 条以上时，先写第一条，把它生成的备份复制到别处，再写其余的，否则批量操作之前的备份会被挤掉。恢复备份会覆盖当前账本，而且撤不回已经同步出去的改动，只在用户要求时做。
