# DeepSeek Harness

[English](README.md) | 中文

DeepSeek Harness（`dsh`）是由 [DeepSeek AI](https://deepseek.com) 开发的开源 agent harness（智能体框架）。

它构建于**一切皆插件**的架构之上，由 [Cordis](https://github.com/cordiverse/cordis) 驱动，其设计参见论文 [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512)。

## ys工作台 —— 内网发行版

本仓库把 dsh 打包成内网用的 Windows 桌面版：模型网关和知识库 MCP 都已预置，打开即进入工作台，不需要登录。

**与上游的差异**

| 位置 | 改了什么 |
|---|---|
| 品牌 | `ys工作台` 产品名、图标、安装器素材、产物名 `ys-workbench-<版本>-win-x64-internal.exe` |
| `apps/desktop` | 产品名、独立的发行版本号、密钥注入、首启种子；打包带了网关密钥时跳过账号登录页 |
| `packages/llm/llm-gateway-catalog`（新增） | 模型清单来自网关 `/model/info` + `/model_group/info`；选择器打开期间每 5 秒条件轮询；只收网关声明了容量的模型；思考档位跟随网关声明 |
| `packages/llm/llm-pi-ai` | 只补了三个值导出，供同级适配器复用它的 profile 解析 |
| `ui-model-selection`、`settings-controller` | **未改动**，选择器就是上游原样 |

**构建（Windows）**

```sh
pnpm i
pnpm --filter @deepseek-ai/dsh-desktop run package:win:x64:unsigned
```

需要 Node.js 22+、.NET SDK 10（CUA 助手用 `LangVersion 14`）、PowerShell 7。产物在 `apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/`。安装器未签名，SmartScreen 会提示。

**配置**

- `$DSH_HOME/cordis.patch.yml` 每次启动重写标记段，标记之前的内容属于用户自己；
- `apps/desktop/seed-secrets.json`（未跟踪）提供 `QWEN_API_KEY` 和 `WEKNORA_MCP_TOKEN`，缺失时应用仍能启动，但没有模型路由；
- 网关未声明 `max_input_tokens` / `max_output_tokens` 的模型会被跳过——pi-ai 构造请求必须要有这两个值。

**同步上游**

```sh
git fetch upstream --tags
git rebase --onto dsh-v0.2.x ys-base ys-workbench
git tag -f ys-base dsh-v0.2.x
```

`ys-base` 标记上次同步到的上游提交。不要用 GitHub 的 “Sync fork” 按钮，它会生成 merge 提交、让历史分叉。

文档：[https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## 开发者预览

DeepSeek Harness 处于 _开发者预览_ 阶段，正在快速迭代。**未来将出现破坏兼容性的变更。**

运行本项目前，请阅读[安全说明](SAFETY.zh.md)。

<a id="run"></a>

## 运行

### 通过 `npm` 运行

安装 `Node.js`，然后运行：

```sh
npx @deepseek-ai/dsh web
```

该命令默认会在 `http://127.0.0.1:3080` 启动 Web UI，本机启动时还会用默认浏览器打开页面。通过 SSH 启动时只打印宿主机 URL，因为本地转发地址由 SSH 客户端或编辑器持有。传入 `--no-open` 可仅运行服务器而不打开浏览器。详见 [Web UI 指南](docs/user/guide/index.zh.md)。

<a id="run-from-source"></a>

### 从源码运行

如需从仓库源码运行：

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` 会准备仓库产物。`pnpm dsh web` 会直接使用这些已构建产物，不会重新构建。

## 社区与支持

- 通过 [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions) 提交反馈或 bug 报告。
- 为你的插件仓库添加 [`dsh-plugin`](https://github.com/topics/dsh-plugin) 话题，便于被发现。
- 欢迎加入 DeepSeek Harness 企微群！扫描下方二维码填写入群问卷，小助手会定期发送入群邀请。

<table>
  <thead>
    <tr>
      <th align="center">入群问卷</th>
      <th align="center">微信公众号</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><a href="https://trtgsjkv6r.feishu.cn/share/base/form/shrcnIt5twSVdLGD52KJBckGCgg"><img src="https://cdn.deepseek.com/harness/readme/community-wecom-survey.png" alt="DeepSeek Harness 入群问卷二维码" width="180" height="180"></a></td>
      <td align="center"><img src="https://cdn.deepseek.com/harness/readme/community-wechat-official-account.png" alt="DeepSeek Harness 团队微信公众号二维码" width="180" height="180"></td>
    </tr>
  </tbody>
</table>

## 参与贡献

参见 [CONTRIBUTING.md](CONTRIBUTING.zh.md)。

## 开发

请先阅读[开发指南](docs/development.zh.md)与[架构文档](docs/architecture.zh.md)。

`pnpm run dev:web` 会在一个终端里完成构建、启动，并在源码修改时重建 client bundle；`make help` 列出 Web 与 Desktop 对应的 Make target。完整表格见开发指南的「应用命令」一节。

面向 agent：请遵循 [AGENTS.md](AGENTS.md)。

## 引用

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## 许可证

[MIT](LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
