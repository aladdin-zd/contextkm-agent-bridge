# ContextKM Agent Bridge

[English](../README.md) · **简体中文** · [한국어](README.ko.md) · [Türkçe](README.tr.md) · [Azərbaycanca](README.az.md)

![封面：给 AI 一个文件夹，而不是整台电脑](images/social.png)

**让浏览器里的 ChatGPT 和 Gemini 使用你电脑上由你指定的文件夹。**

选择一个文件夹，勾选 AI 可以做什么，然后输入配对码。无需端口转发，无需上传文件，无需 API 密钥。没有勾选的内容一律不开放。

> 测试版。目前仅支持 Windows。MIT 许可证。由 [Codreo Technologies](https://codreo.tech) 开发。

## 每个文件夹单独设置权限

| 级别 | AI 在该文件夹中可以做什么 |
| --- | --- |
| *（未设置）* | 文件夹不可见。这是默认状态。 |
| **View（查看）** | 列出、读取和搜索文件 |
| **Create（新建）** | 还可以新建 `.md` / `.txt` 文件，绝不改动已有文件 |
| **Edit（编辑）** | 还可以修改文件 |
| **Delete（删除）** | 允许 shell 命令和 Codex 任务删除文件 |
| **Shell（命令行）** | 还可以运行命令。**命令以你的完整 Windows 权限运行，可以访问该文件夹以外的内容。** |

Gemini 最多只能使用 *View* 和 *Create*。看起来像密钥的文件（`.env`、私钥等）会被文件工具拒绝。

![](images/panel-folders.png)

## 开始使用

1. **获取应用。** 从 [Releases](../../../releases) 下载 zip，解压后运行 `codexbridge.exe`。程序尚未进行代码签名，Windows SmartScreen 会发出警告；你也可以自行编译。
2. **选择文件夹。** 在控制面板中打开 **Folders → + Add folder**，选择文件夹并勾选权限。
3. **连接 AI。** 把下面的地址添加为自定义应用或连接器：

   ```text
   https://agent.contextkm.com/mcp
   ```

   - Gemini：<https://gemini.google.com/devmode>
   - ChatGPT：在应用/连接器设置中开启开发者模式，再添加自定义连接器（取决于你的套餐）
4. **配对。** 在 Overview 页面点击 **Create pairing code**，并在打开的网页中输入配对码。

使用期间请保持控制台窗口打开。

## 使用前请了解

- **中继服务器能看到经过它的内容。** AI 读取的文件会以可读形式经过中继，再发送给 OpenAI 或 Google。中继不保存文件内容，但你需要信任它的运营者。如果不能接受，请[搭建自己的中继](self-hosting.md)（英文）。
- **AI 可能被它读到的文字欺骗。** 请只共享小范围的文件夹，优先使用 *View* 或 *Create*，并做好备份。
- **不要把配对码告诉任何人**，也不要输入别人发给你的配对码。
- 公共中继是免费测试服务，不保证持续可用。

---

这是简短的中文版本。完整且最新的说明请看[英文版](../README.md)。发现翻译问题？欢迎提交 issue。
