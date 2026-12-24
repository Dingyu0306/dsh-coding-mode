---
name: python-bytecode-reverse
description: 逆向 Python 源码——把 PyInstaller 打包的 exe 拆包、反编译 pyc、逐函数重建到字节码级一致（SAME CODE）、再用真实数据做功能 1:1 验证。覆盖 Python 3.10~3.14（含 3.14 的 7 处 pycdc 补丁、with 语句盲区、元数据差异判定）。触发：逆向 exe、反编译 pyc、拆 PyInstaller、还原 Python 源码、把 exe 变回可读代码、字节码逆向、Python 3.14 反编译、exe 里是什么、这个程序怎么实现的、重建到和原来一样。
---

# 逆向 Python 源码（PyInstaller → 可运行工程）

把一个 Python 打包的 exe 还原成「字节码级一致、功能逐位一致」的可维护源码。核心判据一句话：

> **SAME CODE 证明到字节码，真实数据对拍证明到数值，GUI 逐像素证明到渲染——三层都过才叫"拿回来了"；只过一层，那叫"看着像"。**

## 什么时候用

| 目标 | 能不能逆 | 路线 |
|---|---|---|
| PyInstaller / py2exe / cx_Freeze | **能**（字节码还在） | 拆包 → 反编译 → 重建 |
| Nuitka / Cython / mypyc | **几乎不能**（真编译成机器码） | 只能 Ghidra/IDA 原生逆向 |
| PyArmor 混淆 | 需先脱壳 | 不在本工具链范围 |

**判定口诀**：exe 同目录/`_internal` 里有 `python3XX.dll` → Python 打包；有 `PYZ-00.pyz` / `_MEIPASS` 字符串 → 确认 PyInstaller。`python3XX.dll` 的 FileVersion 只能说明打包环境，**不能证明业务 pyc 是哪个补丁版编的**（pyc magic 只区分大版本，PyInstaller 可能复用旧 `__pycache__`）。

## 核心流程（五步）

1. **拆包**：`pyinstxtractor`，用**匹配版本**的解释器跑（版本不对 PYZ 展不开）
2. **反编译**：`pycdc`（3.14 需补丁，见 GUIDE），`pycdas` 兜底
3. **数 code object**：`dump_dis.py` 建函数地图——这是"真实规模"的基准
4. **重建到 SAME CODE**：逐函数手工重建，`cmp_codeobj.py` 收敛
5. **功能 1:1**：`compare_outputs.py` 四项对比 + 真实数据数值对拍

## 工具清单

只列名字和用途，不写安装位置（换环境会变）：

| 工具 | 用途 |
|---|---|
| `unpack.ps1` | 一键拆包+反编译（自动探测版本、保留目录结构、三档判据） |
| `pyinstxtractor.py` | 拆 CArchive + PYZ |
| `pycdc.exe` | 反编译（**已打 7 处 3.14 补丁**，勿用原版覆盖） |
| `pycdas.exe` | 反汇编（pycdc 解不动时看指令） |
| `dump_dis.py` | 字节码转储：函数地图 + 全反汇编（最可靠） |
| `cmp_codeobj.py` | code object 递归比对，判 SAME CODE |
| `pyc_header.py` | pyc 头溯源（PyInstaller 拆出的头全清零，别用于版本判断） |
| `compare_outputs.py` | 功能四项对比（文件名/xlsx/PNG/控制台） |
| `run_console.py` | 字节级捕获控制台输出 + GB18030 解码 |
| 多版本解释器 | 3.10 / 3.14.0 / 3.14.1 / 3.14.2 / 3.14.5 / 3.14.7 |

`pycdc.exe` 的 7 处补丁源码与 diff 随工具链发布（`patch-3-14-fixes.diff`、`patch-3.14-fixes-说明.md`），重编时照此恢复。

## 最重要的三条判据（背下来）

1. **`# Source Generated with Decompyle++` 横幅不可信**——pycdc 崩栈时照样打印。真判据是产物正文**不出现** `TERRIBLE` / `BINARY_OP` / `Wrong block type` / `<INVALID>` / `Unexpected end of stream`，且产物规模与 pyc 量级匹配（30KB 的 pyc 只出百来行肯定是截断）。
2. **`cmp_codeobj` 报 REAL DIFF 时，九成是写法差异不是逻辑**——`x, y = a, b`、`4/3` vs `1.33333`、import 形式都能触发。但**剩下一成可能是真 bug**（曾有几处坐标轴同步逻辑的 bug 就是这么藏的），必须靠功能对拍区分。
3. **失败的反编译产物不能丢**——业务主文件往往正是被判 failed 的那个，`.failed.py` 残稿 + `dump_dis.py` 的完整反汇编仍然能读出结构。

## 详细指南

完整方法论（七处编译补丁、重建收敛技巧、功能对拍方法、元数据差异判定、踩坑清单、交付形态）见同目录 `GUIDE.md`。动手前先读它。
