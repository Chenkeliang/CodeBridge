# CodeBridge · 码桥

[中文安装说明](../docs/zh-CN/quickstart.md#从源码体验工作台) · [Install from source](#run-codebridge) · [Release availability](../docs/release-status.md)

[![电脑留在桌上，Agent 随你走。桥仔在三颗键帽旁挥手。](assets/cover.jpg)](assets/codebridge.mp4)

**[播放中文宣传片](assets/codebridge.mp4)**　·　**[Watch the film in English](assets/codebridge-en.mp4)**

电脑留在桌上，Agent 随你走。下班路上，同事发现明天演示的链接打不开。你在飞书群里接手，用 Mac 上的 Agent 核实链接。回复内容和目的地都核对好，再把结论带回原话题。

## 打开演示

下载完整的 `site/` 后双击 [index.html](index.html)，或按下方说明在本机预览。右上角切换中英文。点击桥仔可以体验从群内接手到私聊审核的过程，也可以选择仅结案。进入工作台预览后可切换页面、放大实测画面，查看总览、会话、自动化任务和个人助手的深浅主题。

示例使用虚构项目及聊天记录。工作台画面来自隔离环境，Agent 回复使用演示数据。页面没有连接你的工作台，不读取本地文件或聊天，也不会发送消息。中文视频采用合成旁白，英文视频采用配乐和英文字幕。两版保留了真实工作台的中文界面。

## Preview or host the site

This folder is a self-contained static website with a fictional Feishu case and captures of the actual Workbench using sample data. No build, analytics, external font service or CodeBridge credentials are required.

From the repository root, preview on loopback with a static server.

```bash
python3 -m http.server 8000 --bind 127.0.0.1 --directory site
```

Visit [the Chinese page](http://127.0.0.1:8000/) or [the English page](http://127.0.0.1:8000/?lang=en). Press Ctrl+C in the terminal to stop the preview.

For static hosting, use **only** `index.html`, `site.css`, `site.js` and `assets/` from this folder. All URLs are relative to the entry page. Serve MP4 files as `video/mp4` with byte ranges for efficient seeking. On hosts without range support, a chapter click may buffer a whole film locally. The site loads the full film only on request. For sharing previews, set the Open Graph image to an absolute URL on your own public host once its domain is known.

Keep your Workbench, Bridge API, Runner, checkout and data directory private. The site needs no proxy to any of them.

## Run CodeBridge

The tour shows the **source build** with sample data. To use your own Mac, follow the [English quick start](../README.md#quick-start) or [中文快速开始](../README.zh-CN.md#快速开始). Skip the messaging channels to try the local Workbench first. [Feishu group access](../docs/zh-CN/feishu-collaboration.md) requires separate setup.

## Media and licenses

The keycaps, Qiao mascot, phone and connector sequences were modeled and rendered for CodeBridge. The demonstration uses synthetic messages, original animation, generated sound and a synthetic Mandarin voice. The English film has English motion titles and captions with a music track. Product names and marks identify compatible software and belong to their respective owners.

- [CodeBridge MIT license](../LICENSE)
- [Manrope font license](assets/Manrope-OFL.txt)
- [Commit Mono distribution license](assets/CommitMono-LICENSE.txt)
