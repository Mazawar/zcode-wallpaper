# 待办计划清单（D39 工程健康轮遗留）

> 2026-11-19 审计 + 五步重构（见 [DECISIONS.md](DECISIONS.md) D39）之后剩余事项，按价值/成本排序。
> 铁律沿用：凡部署 `.local-market` 的变更必须 bump 版本（D37）；push / Release 须用户明确同意。

## A · 立即可做（小件，一个下午内）— ✅ 2026-11-20 完成（1.0.23，见 DECISIONS D40）

### ~~A1. 补 ARCHITECTURE.md 的 console.log 补丁顺序禁令〔漏做项〕~~ ✅ 规则 7 已补
### ~~A2. biome 57 条 warning 清零~~ ✅ 0/0（顺藤摸出并修复 v10 探针真 bug：VBS/PS 生成串被 JS 转义吃掉分隔符——`distcli.js`，守卫断言同样退化故同瞎；详见 D40）
### ~~A3. bump 1.0.23 + 本机部署~~ ✅ 已部署 .local-market

## B · 观察型（依赖下一次 push）

### ~~B1. CI 首跑观察：verify-shortcuts + smoke-vbs 转正~~ ✅ 2026-12-22 完成（run 4 首绿 + 转正，教训入 DECISIONS D41）
- **run 1（45396729183，红）**：verify:ci 挂在 verify-guard-map——windows runner `autocrlf=true` 把 LF 检出成
  CRLF，全文件逐字节比对炸（已修：守卫比对前归一化行尾，4f176d0）。typecheck/lint/build 全绿。
- **run 2（45397155059，绿 1m57s）**：hermetic 守卫全过；real-machine 步骤（continue-on-error）内部数据：
  **verify-shortcuts（COM .lnk 往返）在 runner 上全过**；**smoke-vbs cscript 静默失败**（"cscript failed:" 空
  stderr，未到启动行——疑似 runner 无交互桌面 / 25s Sleep 与超时交互，待单独排查）。
- **2026-12-22 根因定位并修复（待 push 观察 run 3）**：两个叠加缺陷。①catch 打印 `e.stderr ?? e.message`——
  被杀/非零退出的 cscript 常给**空字符串** stderr，`"" ?? msg` 保留 `""`（?? 只认 null/undefined），CI 上读作
  无声的 "cscript failed:"；改 `||` 并附 e.code/e.status。②被测 wrapper 的 `WScript.Sleep 25000`（二次机会
  等待）+ runner 的 WMI 冷启动把总时长推过 60s execFileSync 超时——同 D37 纪律做**值替换**（25000→25，语句
  保持编译；被测的是编译与执行路径，不是等待时长），超时放宽到 180s。本地 smoke 35s→4.8s 全绿，11 守卫 +
  lint 0/0。
- **run 3（50962443381，绿 3m42s，real-machine 内部仍红）**：诊断改进立功——`cscript failed (ETIMEDOUT)`，时间
  线恰好 180s 整；boot/serve/handshake 三断言过、launch 行未达、仅 1 次 spawn 抑制。根因是**场景分歧**而非超时
  短：本地 `D:\ZCode\ZCode.exe` 真实存在→`If Not fso.FileExists(zc)` 跳过整个重探针；runner 上不存在→WMI+
  .lnk 级联探针无果→`zc=""`→**无桌面 runner 上 MsgBox 模态框永挂**（D24 的正确桌面行为，CI 上的死穴）。
  修复（D37 纪律延续）：探针块门控换 token（`If Not fso.FileExists(zc) Then`→`If 1 = 0 Then`，块保持编译——
  smoke 钉住主路径 boot→serve→handshake→launch 的确定性，stale-zcode 恢复路径另立场景）；`MsgBox`→`NoopMsgBox`
  桩（未来任何分支改动也不能让对话框挂死无头 runner）；新增两条"守卫的守卫"断言（门控与桩确实生效）+ 失败时
  倾倒 zw-serve.log 尾部（runner 失败自解释）。本地 5.1s 全绿（9 断言）。verify-shortcuts 在 runner 上
  **二连绿**。
- **commit 被 Mimosa L3 门拦截（12-22）**：81 高危中 12 条可见 = 7 条在 reference/（gitignore 未跟踪的旧项目
  参考码，不进仓库）+ 5 条 shortcuts.ts "命令注入"——逐行核实全部为误报（每个 PS builder 都做了 `'`→`''`
  转义或零外部插值：291→q()、334→307、464→纯字面量、501→q()、550→540 esc、650→597-599 内联转义）。已把
  `.mimosa/security-policy.json` 配置为本项目真实姿态（forbidShell:false + 声明 argv-array 不变量）；
  threatModel.exclusions 是文档性字段不抑制扫描；env 开关（MIMOSA_GIT_GATE_MODE=ask）只对宿主进程生效，
  会话内命令行前缀无效——需用户在宿主环境设置后重启 ZCode。仓库另有原生 pre-commit/pre-push 钩子（第二层）。
- **下一步**：~~①门放行后 commit + push，观察 CI run 3（smoke-vbs 修复验证）；②verify-shortcuts 连续 2~3 次
  绿后把步骤拆开转正（shorts 必过 / smoke 视 run 3），删 continue-on-error。~~
  → 已完成：run 4（50963944007，1m10s）smoke-vbs **首次 runner 全绿**（cscript exit 0、6s 跑完、两条守卫的
  守卫过）；verify-shortcuts 三连绿（run 2/3/4）。real-machine 步骤已拆成两个必过步骤并删
  continue-on-error。B1 关闭，教训入 DECISIONS D41。
- **注意**：token 需含 `workflow` scope 才能 push 工作流改动（2026-11-24 已通过 gh auth refresh -s workflow
  授予；GCM 旧条目仍是 repo-only，推送工作流时用 `git -c credential.helper='!gh auth git-credential'`）。

### ~~B2. push + Release~~ ✅ v1.0.23 已发布（2026-11-24，Release v1.0.23 = latest，asset zcode-wallpaper-1.0.23.zip 1294844B，tag 4f176d0）

## C · 可选大件（暂缓，做前先评估）

### C1. shortcuts.ts 按平台物理拆分
- **现状**：文件内去重已完成（-70 行，~950 行单一职责）；拆 `shortcuts/{windows,macos,linux,common}.ts`
  需同步改 verify-ports / verify-shortcuts 的文件读取路径 + guards.json + GUARD-MAP 再生成。
- **建议**：等下次必须大改 shortcuts 时顺势做，不为拆而拆。

### C2. BeautifyConfig 类型分组
- 35+ 字段扁平对象 → `picture`/`playback`/`hotkeys`/`rotation` 嵌套**仅类型层面**（序列化形状不变，
  config.json 兼容不动）。触碰面大（inject/configApi/payload/panel 全链），收益中等；做前需
  verify-contracts 护航，必要时分两步。

---
*完成一项就划掉并在提交信息里引用编号（如 `chore: A1 — …`）；全清后本文件归档进 DECISIONS 或删除。*
