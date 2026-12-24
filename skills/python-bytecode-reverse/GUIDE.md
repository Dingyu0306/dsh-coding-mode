# 逆向 Python 源码完整指南

> 从「一个 PyInstaller 打包的 exe」到「字节码级一致、功能逐位一致的可维护工程」的全过程。
> 本文是通用方法论：不绑定任何具体程序、行业或函数名，适用于一切 Python 打包程序。
> 每条判据、每个坑都经过实测验证。

---

## 〇、先想清楚：这件事的目标不是"反编译"，是"证明反编译对了"

反编译工具的输出会撒谎。pycdc 崩溃时照样打印成功横幅，产物看起来能读、实际是残片。所以整个流程的重心从来不是"怎么把 pyc 变成 .py"，而是：

1. **怎么知道这份 .py 对不对**（字节码级比对）
2. **怎么知道跑起来一样**（功能级对拍）
3. **怎么知道哪里对不上、对不上的是否要紧**（差异分级）

没有这三层验证的"逆向"，只能叫"猜"。这份指南的价值在验证那部分。

---

## 一、判定目标能不能逆

拿到 exe 先别急着拆，先判类型。判断错了会白干几个小时。

### 1.1 三步判定

1. 看 exe 旁边 / `_internal\` 目录里有没有 `python3XX.dll`——有就是 Python 打包
2. 有 `PYZ-00.pyz` 或 `_MEIPASS` 字符串——确认是 PyInstaller
3. 读 exe 头部几 MB，找 `python3(\d+)\.dll`，提取内嵌大版本号

### 1.2 能不能逆的边界

| 打包方式 | 字节码在吗 | 能逆到哪 | 工具 |
|---|---|---|---|
| PyInstaller / py2exe / cx_Freeze | **在**（pyc 只是塞进归档） | 源码级（接近原始） | 本工具链 |
| Nuitka / Cython / mypyc | **不在**（真编译成机器码） | 伪代码（Ghidra/IDA） | 原生逆向，另一套 |
| PyArmor | 在但加密 | 需先脱壳 | 不在本范围 |

### 1.3 一个反直觉事实

`python314.dll` 的 FileVersion 是 3.14.5，**不代表业务 pyc 是 3.14.5 编译的**。pyc 的 magic 头只区分大版本（3.14），不区分补丁号；PyInstaller 打包时可能复用了构建机上更早 `__pycache__` 里的 pyc。所以：

- 判"目标用哪个 Python 版本"→ 看 `python3XX.dll` 文件名（大版本够用）
- 判"这份 pyc 是哪个补丁版编的"→ **无法可靠判断**，只能靠 code object 比对反推

---

## 二、工具链

工具清单（名字与用途，安装位置因环境而异，不写死）：

### 2.1 拆包：pyinstxtractor

- 单文件 Python 脚本，无依赖
- **必须用匹配版本的解释器跑**。版本不对时，CArchive 里的入口脚本还能切出来，但 PYZ 归档展不开（报 `Skipping pyz extraction`），第三方模块一个都拿不到
- 输出：`<exe>_extracted\`，里面是入口 pyc + `PYZ.pyz` + 展开的 `PYZ.pyz_extracted\`

### 2.2 反编译：pycdc

- 基于 zrax/pycdc 的一个 fork（自带 3.14 的 opcode 表）
- **上游 opcode 表停在 3.13**，处理 3.14 必须打补丁（见第四节）
- 已打的补丁在 `patch-3-14-fixes.diff`，共 7 处，**勿用原版覆盖**

### 2.3 反汇编：pycdas

- pycdc 解不动的函数，用它看原始指令。对 3.14 的 `BINARY_OP 26` 只显示 `UNKNOWN`，但其余正常——够用来理解逻辑

### 2.4 字节码转储：dump_dis.py（最可靠的兜底）

```powershell
<匹配版本解释器> dump_dis.py <目标.pyc> <输出目录> <前缀>
```

产出两份：
- `<前缀>_funcs.txt`：函数地图（限定名 / 首行号 / 参数 / co_names）——**先看这个建地图**
- `<前缀>_dis.txt`：全反汇编（段首 `######## 函数名 (line N)`）

**关键**：3.14 自带的 `dis` 会把 `BINARY_OP 26` 解码成 `([])`、比较运算带语义（`COMPARE_OP x (>=)`），比 pycdc 的 `<INVALID>` 好读得多。**先建函数地图，再按函数读指令，最后用自己的话还原逻辑。**

### 2.5 比对：cmp_codeobj.py

```powershell
<解释器> cmp_codeobj.py A B [-v]
```

- A/B 可以是 `.py`（现场编译）或 `.pyc`（自动从 offset 16 读 marshal payload）
- 比：指令流（opname+归一化 argval）、co_names、co_varnames、freevars、cellvars、consts、参数计数、flags、exceptiontable
- 忽略 co_filename 与行号；类体 `__firstlineno__` 自动归为 `LINE-NUMBER-ONLY`
- 退出码：0=同代码，1=有真差异，2=输入/版本错误

**这是整个流程的裁判。**

### 2.6 功能对拍：compare_outputs.py + run_console.py

- `compare_outputs.py`：四项对比——文件名归一化 / xlsx 逐格（openpyxl）/ PNG 逐像素（PIL）/ 控制台归一化（去时间戳、去 traceback 帧、去用时）
- `run_console.py`：字节级捕获原程序输出 + GB18030 解码。**不要用 PowerShell 的 `2>&1 | Out-File`**，GBK 中文会解成乱码，两边口径不一致就没法比

### 2.7 多版本解释器

准备多个补丁版解释器（3.10、3.14.0/.1/.2/.5/.7）。用途：

- 拆包：匹配目标版本
- 编译基准：用目标 exe 的版本
- 版本矩阵测试：判断某个差异是不是"换版本能消掉"（见第八节）

---

## 三、拆包阶段

### 3.1 标准流程

```powershell
# 一键（自动探测版本 + 展开 PYZ + 批量反编译）
powershell -NoProfile -ExecutionPolicy Bypass -File unpack.ps1 -Exe "<目标.exe 的完整路径>"
```

产物在同目录 `<名字>_src\`：
- `decompiled\`：反编译结果（`.py` 干净 / `.failed.py` 残片）
- `<exe名>_extracted\`：拆出的原始文件 + `PYZ.pyz_extracted\`

### 3.2 拆包阶段会踩的坑

1. **版本不匹配 PYZ 展不开**——用匹配解释器
2. **重跑会翻倍**——pyinstxtractor 对已存在的 `PYZ.pyz` 加 uuid 后缀再解一遍，pyc 数量翻倍。`unpack.ps1` 已加"每次先清空重来"
3. **PyInstaller 拆出的 pyc 头全被清零**——mtime/size 都是 0（entry 和 PYZ 内模块都一样）。**不能用头做版本溯源，只能用 code object 比对**

---

## 四、反编译：Python 3.14 的七处补丁

上游 pycdc 的 opcode 表停在 3.13。处理 3.14 的 pyc 会遇到这些障碍，全部已修（pycdc.exe），但换新环境重编时需要知道改了什么。

### 4.1 TYPE_SLICE（0x3A）

3.14 的 marshal 新增 `TYPE_SLICE`（`':'`），序列化 slice 对象时用。原版报 `CreateObject: Got unsupported type 0x3A` 直接退出。

修法：`pyc_object.h/.cpp` 加 `PycSlice` 类，按 `':'` + start/stop/step 三个对象解析。

### 4.2 BINARY_OP 26（NB_SUBSCR）——影响面最大

3.14 把**所有下标访问** `a[b]` 编译成 `BINARY_OP 26 ([])`（3.13 及以前只到 25，`BINARY_SUBSCR` 已删除）。pycdc 不认 26，返回 BIN_INVALID，整棵 AST 错乱。

破坏方式特别阴险：**先打印成功横幅，再静默截断**。30KB 的入口 pyc 只出百来行、末尾停在一个 `def` 中间。

修法：`ASTree.cpp` 的 `BINARY_OP_A` 分支加 `operand == 26 → ASTSubscr`（参照 `BINARY_SUBSCR` 的写法，**不要改 `from_binary_op` 的返回值**——它返回 BinOp 枚举，塞不进下标语义）。

### 4.3 RETURN_VALUE 越界——最隐蔽

`RETURN_VALUE` 分支在「return 位于 if 块内、且是函数最后一条指令」时会多调一次 `bc_next()`，越过 `co_code` 末尾 → `PycBuffer::getByte()` 直接 `std::exit(1)`，**整个文件从该函数起静默消失**。

修法（3 行）：`if (!source.atEof()) bc_next(...)`。

### 4.4 STORE_FAST_STORE_FAST + STORE_FAST_LOAD_FAST

3.13+ 把 `x, y = a, b`、`a, b = b, a`（交换）、多返回值解包、`a = b[c]` 都编译成这两条。pycdc 把它们列在"未实现 opcode"的合并 case 里，**当成条件跳转处理，栈全乱**。

修法：移出未实现列表，单独实现。`STORE_FAST_STORE_FAST` 还要处理 unpack 状态（`x, y, z = a` 里它配合 `UNPACK_SEQUENCE`：**不弹栈**，把两个名字 add 进栈顶的 tuple 占位符，`unpack -= 2`，`<= 0` 时收尾）。

### 4.5 TO_BOOL

也被列在未实现列表里当条件跳转。单个程序里能出现上百处，破坏面极大。修法：移出列表，做成空操作（布尔上下文由后续跳转自己处理）。

### 4.6 SET_FUNCTION_ATTRIBUTE

带默认参数的函数定义。修法：按 operand 0x01/0x02 把 defaults/kwdefaults 填回 ASTFunction（需给 ASTFunction 加 setDefArgs/setKwDefArgs）。

### 4.7 切片常量打印

`<TYPE: 58>` 是 slice 常量没接打印。修完后 `data[(<TYPE: 58>, 1)]` → `data[:, 1]`，满屏噪声清零。

### 4.8 仍未解决的（已知盲区）

- **`with` 语句**：3.14 没有 `SETUP_WITH`，改成 `LOAD_SPECIAL __enter__/__exit__ + CALL 3`，pycdc 还在走老的 WITH_CLEANUP。**所有 `with open(...)` 的函数都会坏**——读文件的函数必中，纯计算函数全好。
- **`END_FOR` 块区间**：`ASTree.cpp` 的特判写死 `minorVer() == 12`，3.14 走不进分支报 `Wrong block type`。改成 `>= 12` 能消一部分，但"for 体内 if 块未在 END_FOR 前关闭"这类仍会残留。

**这两个不修的后果**：重构时含 `with`/复杂 `for` 的函数必须按 dis 手工重建，不能抄反编译稿。但算法层（纯计算函数）恰好是完整的那批，所以最需要准确的部分反而有保障。

---

## 五、判据：怎么知道反编译结果对不对

### 5.1 成功横幅不可信

`# Source Generated with Decompyle++` 这行在崩溃时也打印。真判据是：

1. 产物正文**不出现** `TERRIBLE` / `BINARY_OP` / `Wrong block type` / `<INVALID>` / `Unexpected end of stream`
2. 产物规模与 pyc 量级匹配（30KB 的 pyc 只出百来行 = 截断）

### 5.2 三档分类（clean / warn / failed）

- **clean**：产物干净、stderr 也干净
- **warn**：产物干净但 stderr 有警告（`Something TERRIBLE` 等）——**内容可用**，文件头标 `# DECOMPILE-WARN`
- **failed**：产物有错误标记——**残片，不能当源码读**，但**不要丢**，配合 dis 仍能读结构

### 5.3 数 code object

`dump_dis.py` 给出的函数个数是"真实规模"。拿它对比 pycdc 输出的 def 数，差多少一目了然。例：30KB 的入口实际 21 个 code object，pycdc 只给 2.5 个 → 严重截断。

### 5.4 失败模块不能丢

业务主文件往往正是被判 failed 的那个（因为它用了 `with`、`for`）。`.failed.py` 残稿 + `dump_dis.py` 的完整反汇编，仍然能读出：函数清单、常量、字符串、调用关系。**重构时靠的是 dis，不是残稿**，残稿只是辅助。

---

## 六、重建到 SAME CODE（核心方法论）

这是整个流程里最硬、也最值钱的部分。目标：让重建源码通过 `cmp_codeobj` 的 SAME CODE 判定——**等价于拿回原始源码**（变量名、函数签名、常量、异常表全是原始的，只差注释和格式）。

### 6.1 基本循环

```
dis 逐函数重建 → cmp_codeobj 比对 → 看 diff → 改写法 → 再比 → ... → SAME CODE
```

收敛通常 5 轮以内。

### 6.2 不能动的（改了必 DIFF）

| 不能动 | 原因 |
|---|---|
| 变量名、函数名、类名 | 在 `co_varnames` / `co_names` |
| 字面量及其写法 | 在 `co_consts`（`3600` 提常量、`4/3` 改 `1.33333` 都算） |
| **docstring** | **是 `co_consts[0]`**，原文有的逐字保留，没有的不能加 |
| `def` 先后顺序 | 影响模块级指令序列 |
| import 形式与别名 | `import x as y` 不能改写 |
| `from __future__ import annotations` | 给函数置 `0x1000000` flag |
| `__main__` 尾巴 | 属模块级代码 |

### 6.3 不影响字节码的（放心做）

- `#` 行内注释（解释魔法索引、单位换算、为什么）
- 类型注解（**但不要加 future import**——3.14 用 PEP 649 惰性注解，注解本身进独立 `__annotate__`，被注解函数 flags 不变；future import 则给函数置标志）
- 拆文件（`config` / `data_io` / `analysis` / `plotting` / `output` / `main`）
- README、字段字典、数据流说明
- 空行、缩进、行号位移（cmp 忽略 linetable/firstlineno）

### 6.4 最反直觉的几条

1. **换行位置会改字节码**。3.14 的超级指令不跨源码行合并——两个变量写同一行被合成一条 `LOAD_FAST_BORROW_LOAD_FAST_BORROW`，分行是两条独立 LOAD。**按 dis 里相邻 LOAD 的条数反推原文有没有换行。**

2. **`return` 在 `try` 内还是外，字节码不同**。判据：异常表里 `with` 清理路径的 `JUMP_BACKWARD_NO_INTERRUPT` 落点若指向 return 那条指令，说明 return 在 try 内。

3. **表达式写法**：`float(x) or 1.0` ≠ `float(x or 1.0)`（CALL/COPY 顺序不同）；原文若用生成器表达式（有独立 genexpr code object），不能写成普通下标。

4. **docstring 判断不能靠 `co_consts[0]` 是不是字符串**。3.14 的常量顺序不保证 docstring 在首位（实测多个函数 `consts[0]` 是普通字符串常量，却都没 docstring）。可靠做法：加载模块读 `__doc__`，或看 dis 开头有无 `LOAD_CONST → STORE_NAME __doc__`。

5. **except 体里 `POP_EXCEPT; POP_TOP; JUMP_BACKWARD` 的 POP_TOP 是 `break` 在弹 for 迭代器**。配合异常表保护区间，能反推出 `except (...): ok = False; break` 这类结构。

### 6.5 REAL DIFF 的分级：写法差异 vs 真 bug

`cmp_codeobj` 报 REAL DIFF 时，**九成是写法差异**（先按 diff 改写法）。但**剩下一成可能是真逻辑错误**——实测有几处坐标轴同步逻辑的 bug 就这么藏的：

```python
# 原程序
if twin is not ax and twin in ax.get_shared_x_axes().get_siblings(ax):
    ...
# 错误的重构
if ax not in twin.get_shared_x_axes().get_siblings(ax):   # 参数仍是 ax，条件恒不成立
    continue
```

编译能过、读着也像，只有 GUI 的坐标范围快照才暴露。**写法差异和真 bug 在 diff 上长得一模一样，只有功能对拍能区分。**

---

## 七、功能 1:1 验证

字节码对上了还不够，要证明跑起来一样。

### 7.1 有 CLI 入口的程序

跑原程序 + 重构版，`compare_outputs.py` 四项对比：
1. 输出文件数量/文件名（时间戳归一）
2. xlsx 逐格（openpyxl）
3. PNG 逐像素（PIL）
4. 控制台归一化（去时间戳、traceback 帧、用时）

**允许的差异**（非功能）：文件时间戳、traceback 路径/行号/源码行、耗时秒数、xlsx 压缩元数据字节数。

### 7.2 纯 GUI 无入口的程序

**把 exe 里的原始 pyc 当模块加载执行**：
1. 复制 `_internal\` 依赖树
2. 把 PYZ 拆出的 pyc 按相对路径覆盖进去，得到可加载的 PYTHONPATH
3. 用匹配版本解释器 `SourcelessFileLoader` 加载原始 pyc
4. `QT_QPA_PLATFORM=offscreen` 无头运行，让原始窗口和重构窗口**在同一进程**接受相同操作序列
5. 比状态栏文本、统计文本、坐标轴、曲线数组、整图 PNG 逐像素

这样基准侧跑的是**原始字节码 + 原始打包的依赖**，与重构侧只差源码本身。

### 7.3 数值型程序

直接比返回值，用 `np.array_equal` 严格相等（不是 `allclose` 近似）。**逐位一致才说明运算顺序、中间精度、库调用都还原对了**。

### 7.4 异常路径也要比

短列、空文件、空标度、非法输入、无法识别的数据列——两边异常类型与消息要完全一致。异常是行为的一部分。

### 7.5 原程序的缺陷要原样保留

如果发现原程序有 bug（比如某个快捷键会抛异常），先确认原始 exe 是否同样触发。**原始也触发 → 保持原样**，报告里注明"原程序自带缺陷"。**想修应作为单独需求，不能混在重构里**——否则分不清"改对了"还是"改错了"。

---

## 八、元数据差异：有些差异源码表达不出来

### 8.1 现象

某些 code object 的指令流、名字表、常量值全一致，只有 `co_consts` 顺序或异常表一条 entry 的结束偏移不同，而且"换任何写法都复现不出"。

### 8.2 版本矩阵验证法

用多个 Python 补丁版编译同一份源码，看能不能产出目标形态：

```
3.14.0 -> ['a', 'b', None, 'c']
3.14.1 -> ['a', 'b', None, 'c']
3.14.2 -> ['a', 'b', None, 'c']
3.14.5 -> ['a', 'b', None, 'c']
3.14.7 -> ['a', 'b', None, 'c']
目标   -> ['a', 'b', 'c', None]   ← 五个版本没有一个能产出
```

如果全部一致且不等于目标，说明**目标的形态不是任何标准 CPython 编译同一源码能产出的**——来自 PyInstaller 打包期对 marshal 数据的处理。

### 8.3 判定标准

遇到这种，**直接归为元数据差异、记录证据、继续走，别耗时间**。某个模块 26/28 就是这类情况的理论上限——2 个"非源码可复现差异"。

### 8.4 两种"没做到"要分开写

- **元数据差异**：做不到（非源码可复现，有版本矩阵证据）
- **未完成**：没做完（可以继续）

混在一起会让读者误判整体可信度。

---

## 九、踩坑清单（Windows + PowerShell 特供）

1. **PowerShell 5.1 按 GBK 读无 BOM 的 UTF-8**——`.ps1` 里写中文注释会吞引号破坏语法；`Get-Content -Raw` + `WriteAllText` 改中文文档会把文件写坏。**脚本保持纯 ASCII，改中文文档走编辑工具。**

2. **中文路径写进 ASCII 脚本会变 `?`**——路径一律用 argv 传。

3. **并行跑会串产物**——`$env:TEMP` 的临时文件是全局共享的，`2> $errTmp` 打不开时整条 pipeline 中止、`$text` 保留上一个 pyc 的内容。修法：临时文件名带 `$PID` + 随机串。**判据**：用产物里 `# File: xxx.pyc` 行去对文件名，别只看计数。

4. **按 basename 平铺会互相覆盖**——几百个 pyc 里 `__init__.py` 有几十个。修法：保留相对路径输出。

5. **控制台输出抓取用 `2>&1 | Out-File` 会乱码**——用字节级捕获 + GB18030 解码。

6. **多个 agent 同时改 pycdc 源码会打架**——共享 build 目录，一个人跑 `nmake` 会锁 `pycdc.exe` 导致别人 LNK1104。**改源码只允许一个人，其他人用快照副本验证。**

7. **pyc 头 mtime/size 被清零**——不能用于版本溯源。

8. **不要用会把代码外发的工具**——某反编译包强制依赖 `g4f`（gpt4free），会把待反编译代码发到外部 LLM。凡依赖链里有 g4f/requests 且用途不明的，先查再装。

---

## 十、交付形态与重构规范

### 10.1 目录结构

```
_逆向结果\
├── 报告.md             完整逆向报告（含可信度分层）
├── 业务模块清单.txt
├── decompiled\         反编译产物（.py 干净 / .failed.py 残片）
├── project\            重构的可运行工程（交付主体）
│   ├── config.py / data_io.py / analysis.py / plotting.py / output.py / main.py
│   └── README.md
└── evidence\           dis、函数地图、验证脚本与结果、差异表
```

### 10.2 报告里的可信度必须分层

每个目标写明三档：
- **SAME CODE**：可当原始源码
- **语义等价但未验证**：如实标注 ⚠
- **未完成**：写明原因 + 接手线索

"没做完"和"做不到"是两件事，分开写。

### 10.3 授权/无关模块的处理

若程序带授权校验模块（纯本地哈希、到期检查之类的），用户要求去除时：删 `import` 和调用两处，删文件。**注意这会破坏 main 的 code object 的 SAME CODE**，是预期代价，在 README 里注明"主动偏离 1:1 的已知点"。

---

## 十一、评价源码架构的视角（逆向副产物）

逆向过程天然会读透对方的代码，顺手做架构评价时看这几个点：

1. **单文件 vs 多模块**：单文件自包含对交付环境是合理选择（零依赖、双击即跑），但算法与 GUI 混写导致无法脱离 GUI 测试
2. **文档写在源码里**：模块 docstring 写设计原则、算法公式、用法——这是工程素养的体现
3. **常量提取**：具名常量 vs 到处硬编码
4. **错误处理的分寸**：读数据 `except ValueError: continue` 跳过坏行（不中断整批），但真没数据 `raise`（不无脑吞）
5. **有无自动化测试**：靠功能对拍抓出的那些"编译能过、读着也像"的 bug，有单元测试就出不了厂
6. **可操作性设计**：`--inspect`（探测）、`--dry-run`（预演）、`--yes`（跳过确认）这类运维思维

---

## 十二、一个完整的参照流程

以一个 9MB、PyInstaller onedir、Python 3.14.5 的程序为例（21 个 code object）：

1. 拆包：700+ 个 pyc（6 顶层 + 700 个 PYZ）
2. 反编译（补丁前）：入口只出百来行/3 个 def（真实 21 个）——截断
3. 打 7 处补丁后：600+ 行/18 def
4. `dump_dis.py` 数出真实 21 个 code object
5. 逐函数重建 → `cmp_codeobj` 21/21 SAME CODE
6. 功能对拍（真实数据，2 组几秒）：文件 4v4 同名、xlsx 0 差异、PNG 逐像素一致、控制台行行一致、失败路径一致

**这套流程可以原样套到任何 PyInstaller 目标。**

---

## 附：一句话总纲

> **SAME CODE 证明到字节码，真实数据对拍证明到数值，GUI 逐像素证明到渲染——三层都过才叫"拿回来了"；只过一层，那叫"看着像"。**
