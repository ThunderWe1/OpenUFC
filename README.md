# OpenUFC

OpenUFC 是面向 Windows 实验室的桌面测量软件。Photon 首页按实际仪器组织，支持多台并行采集，点开一张卡片就能查看该仪器的实时波形与分析结果。

![Photon 深色首页，四张仪器卡片](docs/screenshots/instruments.png)

## 选择版本

| Windows x64 便携版 | 仪器与数据 |
| --- | --- |
| `dist/OpenUFC.exe` | 首次打开时首页为空。手动添加已识别的仪器，设置和记录长期保存。 |
| `dist-demo/OpenUFC-Demo.exe` | 直接显示虚拟 53230A、34465A、771 和 PM100D，可并行采集。全程离线，每次启动使用全新的临时库。退出时删除演示记录和设置，需要保留的数据请提前导出 CSV 到其他目录。 |

上图来自模拟仪器。两个版本均包含运行时，正式版所需硬件驱动需单独安装。详见[驱动、测量与数据格式](docs/technical-notes.md)。

## 连接仪器

| 仪器 | 支持范围 | 连接 |
| --- | --- | --- |
| 频率计 | Keysight / Agilent 53220A、53230A | USB 或 LAN，VISA |
| 数字万用表 | 34410A、34411A、34460A、34461A、34465A、34470A | USB 或 LAN，VISA |
| 波长计 | Bristol 671、771 | USB 虚拟网卡或以太网，Telnet SCPI |
| 光功率计 | Thorlabs PM 系列，通道 1 | Thorlabs OPM / TLPMX 和兼容探头 |

1. 打开 **Devices** 查看扫描结果，选择 **Add to Instruments**。未发现时用 **Manual connection** 填写地址。程序先核验厂商和型号，无法识别的型号会显示诊断信息。
2. 在 **Manage** 中为同型号仪器设置别名。已添加的仪器离线后保留原位置。没有有效序列号的仪器需要确认临时使用，卡片随程序退出清除，记录保留未核验标记。
3. 在 **Instruments** 点开卡片，窄窗口通过滑杆图标进入参数页。采样率和 NPLC 可拖动滑钮或点选刻度，也可用方向键逐档调整。拖动时预览数值，松手后保存。点击 **Start recording** 开始采集，切回首页可查看全部仪器的测量趋势。
4. 鼠标悬停在 Allan 偏差或频率噪声图上，或用手指按住并滑动，可查看横轴最近数据点的坐标和单位。点击主读数可复制读数、单位、接收时间、文件名和样本数。点击 **Stop** 后自动保存并留在当前工作区，历史记录可在 **Library** 查看。
5. 已核验仪器断线时，程序最多用 5 分钟重试原连接。核对机身和适用的探头后在同一文件新开一段。可随时停止。退出时如有未完成任务，需要确认停止和保存。

点击右上角的四角图标或按 `F11` 切换无边框全屏。全屏时可按 `Esc` 退出。

## 记录和偏好

- **Library** 支持按名称、设备、日期和状态检索。历史波形用滚轮、双指或键盘 `+`、`-` 缩放，横拖平移。`Raw samples` 表示当前范围内显示的是原始点。
- **CSV** 可导出完整波形、当前可见区间或 Allan 偏差。波形按原始采样导出。写入中的记录只能预览。改名修改显示名称，删除将文件移至同目录的 `.trash`。
- **Settings** 提供浅色、深色和跟随 Windows 三种外观。更改目录后，新记录写入新位置，原文件留在原目录。可切回原目录浏览。恢复外观与重置单台仪器参数彼此独立。
- 桌面版在 Electron 用户数据目录中保存 `photon.json`，源码版使用项目目录。默认数据子目录为 `Photon recordings`。Photon 只读写新版 LMP2 文件。旧配置和实验数据不会自动导入、改写或删除。

## 源码运行和构建

在 Windows x64 上安装 Python 3.12+ 和 Node.js 20+，在项目根目录用 PowerShell 初始化一次。

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm ci
```

- `npm run dev` 或双击 `Start-OpenUFC.cmd` 启动正式版。`npm run demo` 启动演示版。
- `.\.venv\Scripts\python.exe -m pytest -q` 运行回归测试。`npm run smoke` 运行桌面离线自检，设置 `OPENUFC_MATRIX=1` 可增加窗口尺寸和系统缩放组合。
- `npm run build:win` 构建两个便携版，分别启动 EXE 做离线自检并打印 SHA-256。两者都通过后更新上表中的文件，构建中间文件自动清理。

## 许可

[MIT](LICENSE)
