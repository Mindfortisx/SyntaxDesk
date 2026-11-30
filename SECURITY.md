# Security Policy

## 本地优先与隐私承诺

**SyntaxDesk** 是一款纯本地优先（Local-First）的桌面与本地 Web 应用：

- 所有导入文档、个人笔记、复习记录与大模型 / TTS API Key 仅保存在用户本机 SQLite 数据库中。
- 后端 HTTP 服务默认仅监听 `127.0.0.1` 回环地址，不对外网或局域网暴露端口。
- 应用内置针对以下风险的防护边界：
  - **SSRF 防护**：URL 抓取拒绝回环地址、内网保留段、链路本地元数据地址，并在 DNS 解析及 HTTP 重定向时逐跳校验。
  - **XSS 防护**：Markdown 渲染器与富文本解析严格清洗危险标签（如 `<script>`、`<iframe>`）、内联事件处理器及 `javascript:`/`data:` 等协议。
  - **静态资源目录穿越防护**：生产静态托管会规范化并严格限制在 `dist/client` 目录内部，阻断 `../` 与空字节注入。
  - **Electron 隔离**：桌面主窗口与 `<webview>` 均启用 `contextIsolation: true`、`nodeIntegration: false`。

## 支持的版本

| 版本 | 支持安全更新 |
| :--- | :---: |
| `0.1.x` | ✅ |

## 如何报告安全漏洞

如果您发现了安全漏洞（例如 XSS 绕过、SSRF 绕过、路径穿越或依赖高危漏洞）：

- **请勿**直接在公开 Issue 中披露可直接利用的细节或真实敏感凭证。
- 请优先通过 GitHub 仓库的 **Security Advisories（私密漏洞报告）** 提交报告；若仓库尚未开启 Advisories，可先提交不含利用载荷的简短 Issue 请求私下联系。
- 我们会在收到反馈后尽快确认影响范围并发布修复版本。
